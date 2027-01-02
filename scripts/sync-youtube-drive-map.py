#!/usr/bin/env python3
"""Generate src/data/youtube-drive-map.json by matching YouTube links in pages
against video files archived in Google Drive (显密文库-YouTube视频归档).

Uses Python 3.10+ stdlib only. Default mode traverses Google Drive via
`gdrive readonly ls <folder_id> --json` (BFS from --root-id). Optional
`--rclone-remote` mode lists recursively via `rclone lsjson -R`.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
from collections import deque
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ROOT_ID = "1knraGpqJikrcWkf8ZFskloc8u07gaQw_"
DEFAULT_DRIVE_ROOT = "显密文库-YouTube视频归档"
DEFAULT_PAGES_DIR = REPO_ROOT / "src" / "content" / "pages"
DEFAULT_INVENTORY = REPO_ROOT / "scripts" / "youtube_inventory.json"
DEFAULT_OUTPUT = REPO_ROOT / "src" / "data" / "youtube-drive-map.json"

VIDEO_EXTS = {".mp4", ".webm", ".m4v", ".mov"}
DRIVE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,120}$")
VIDEO_ID_IN_NAME_RE = re.compile(r"\[([A-Za-z0-9_-]{6,20})\]")
LEADING_EP_RE = re.compile(r"^\d{2,3}_")
TRAILING_VID_EXT_RE = re.compile(r"\s*\[([A-Za-z0-9_-]{6,20})\]\.[A-Za-z0-9]+$")
FOLDER_MIME = "application/vnd.google-apps.folder"

GENERIC_LABELS = {
    "",
    "前往 youtube 观看视频",
    "观看视频",
    "视频",
    "youtube",
    "youtube播放列表",
    "youtube 播放列表",
    "youtube 视频",
    "youtube 视频播放列表",
    "youtube 视频资源",
    "link",
}

ARCHIVE_GENERIC_LABELS = {
    "",
    "前往 youtube 观看视频",
    "观看视频",
    "视频",
    "youtube",
    "link",
}

MD_LINK_RE = re.compile(
    r'\[([^\]]*)\]\((https?://(?:www\.|m\.)?(?:youtube\.com|youtu\.be)/[^\s)"\'<>]+)\)',
    re.IGNORECASE,
)
FRONTMATTER_ROUTE_RE = re.compile(r'^route:\s*"([^"]*)"', re.MULTILINE)
FRONTMATTER_SECTION_RE = re.compile(r'^section:\s*"([^"]*)"', re.MULTILINE)
FRONTMATTER_TITLE_RE = re.compile(r'^title:\s*"([^"]*)"', re.MULTILINE)
INVALID_NAME_RE = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]+')


def sanitize_name(raw: str, max_len: int = 80, fallback: str = "untitled") -> str:
    cleaned = INVALID_NAME_RE.sub(" ", str(raw or ""))
    cleaned = re.sub(r"\s+", " ", cleaned).strip().strip(".")
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" .-_")
    return cleaned or fallback


def is_generic_label(label: str, *, for_archive_path: bool = False) -> bool:
    norm = re.sub(r"\s+", " ", str(label or "")).strip().lower()
    table = ARCHIVE_GENERIC_LABELS if for_archive_path else GENERIC_LABELS
    return norm in table


def clean_display_title(filename: str, *, strip_ep_prefix: bool = False) -> str:
    name = TRAILING_VID_EXT_RE.sub("", filename)
    if name == filename:
        name = posixpath.splitext(filename)[0]
    if strip_ep_prefix:
        name = LEADING_EP_RE.sub("", name)
    return re.sub(r"\s+", " ", name).strip() or filename


def natural_sort_key(text: str) -> list[int | str]:
    parts = re.split(r"(\d+)", text)
    return [int(p) if p.isdigit() else p.lower() for p in parts]


def normalize_youtube_link(raw_url: str) -> tuple[str | None, str | None]:
    """Return (list_id, video_id) for a YouTube URL."""
    try:
        parsed = urllib.parse.urlparse(raw_url)
    except ValueError:
        return None, None
    host = (parsed.hostname or "").lower()
    qs = urllib.parse.parse_qs(parsed.query)
    list_id = (qs.get("list") or [None])[0]
    video_id: str | None = None
    if "youtu.be" in host:
        seg = parsed.path.lstrip("/").split("/", 1)[0]
        if seg:
            video_id = seg
    else:
        video_id = (qs.get("v") or [None])[0]
        if not video_id:
            m = re.search(r"/(?:embed|shorts|live)/([^/?#]+)", parsed.path)
            if m:
                video_id = m.group(1)
    if list_id:
        list_id = list_id.strip()
    if video_id:
        video_id = video_id.strip()
    return list_id or None, video_id or None


def base_route_segments(route: str, section: str) -> list[str]:
    segs = [sanitize_name(s, max_len=60, fallback="") for s in str(route or "").split("/")]
    segs = [s for s in segs if s]
    if segs:
        return segs[:3]
    sec = sanitize_name(section, max_len=60, fallback="")
    return [sec] if sec else ["未分类"]


def run_gdrive_ls(folder_id: str, max_retries: int = 5) -> list[dict[str, Any]]:
    """Run `gdrive readonly ls <folder_id> --json` with exponential backoff."""
    cmd = ["gdrive", "readonly", "ls", folder_id, "--json"]
    delay = 2.0
    for attempt in range(max_retries + 1):
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode == 0:
            raw = (proc.stdout or "").strip()
            if not raw:
                return []
            data = json.loads(raw)
            return data if isinstance(data, list) else []

        combined = f"{proc.stderr}\n{proc.stdout}"
        retryable = any(
            tok in combined
            for tok in ("RATE_LIMIT_EXCEEDED", "rateLimitExceeded", "Error 403", "Error 429", "500", "503")
        )
        if retryable and attempt < max_retries:
            print(
                f"[retry] gdrive ls {folder_id} attempt {attempt + 1}/{max_retries} failed; sleeping {delay:.0f}s",
                file=sys.stderr,
            )
            time.sleep(delay)
            delay = min(delay * 2, 32.0)
            continue

        raise RuntimeError(f"gdrive readonly ls {folder_id} failed: {combined.strip()[-600:]}")
    return []


def crawl_drive_with_gdrive(
    root_id: str,
    delay: float = 0.05,
) -> tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], int]:
    """BFS crawl Drive starting from root_id using `gdrive readonly ls <id> --json`."""
    folders: dict[str, dict[str, Any]] = {
        "": {"id": root_id, "name": "", "children_folders": [], "files": []}
    }
    files_by_vid: dict[str, list[dict[str, Any]]] = {}
    unique_file_ids: set[str] = set()

    queue: deque[tuple[str, str]] = deque([(root_id, "")])
    visited_folders: set[str] = set()
    listed = 0

    while queue:
        fid, subpath = queue.popleft()
        if fid in visited_folders:
            continue
        visited_folders.add(fid)

        if listed > 0 and delay > 0:
            time.sleep(delay)
        entries = run_gdrive_ls(fid)
        listed += 1
        if listed % 25 == 0:
            print(f"[drive] Listed {listed} folders (queue={len(queue)}, files={len(unique_file_ids)})")

        folder_rec = folders.setdefault(
            subpath, {"id": fid, "name": posixpath.basename(subpath), "children_folders": [], "files": []}
        )

        for entry in entries:
            if not isinstance(entry, dict):
                continue
            eid = str(entry.get("id") or "")
            name = str(entry.get("name") or "")
            mime = str(entry.get("mimeType") or "")
            if not eid or not name or not DRIVE_ID_RE.match(eid):
                continue

            child_path = f"{subpath}/{name}" if subpath else name
            if mime == FOLDER_MIME:
                folder_rec["children_folders"].append(child_path)
                if child_path not in folders:
                    folders[child_path] = {
                        "id": eid,
                        "name": name,
                        "children_folders": [],
                        "files": [],
                    }
                queue.append((eid, child_path))
            else:
                ext = posixpath.splitext(name)[1].lower()
                if ext not in VIDEO_EXTS:
                    continue
                m = VIDEO_ID_IN_NAME_RE.search(name)
                vid = m.group(1) if m else None
                file_rec = {
                    "id": eid,
                    "name": name,
                    "subpath": subpath,
                    "vid": vid,
                }
                folder_rec["files"].append(file_rec)
                unique_file_ids.add(eid)
                if vid:
                    files_by_vid.setdefault(vid, []).append(file_rec)

    print(f"[drive] Finished BFS: {listed} folders, {len(unique_file_ids)} unique video files")
    return folders, files_by_vid, len(unique_file_ids)


def crawl_drive_with_rclone(
    rclone_remote: str,
    drive_root: str,
) -> tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], int]:
    """Recursively list Drive via `rclone lsjson -R`."""
    remote_path = f"{rclone_remote}:{drive_root}"
    cmd = ["rclone", "lsjson", "-R", "--no-modtime", "--no-mimetype", remote_path]
    env = os.environ.copy()
    temp_conf: str | None = None
    try:
        if "RCLONE_CONFIG" not in env and env.get("RCLONE_CONF_B64"):
            decoded = base64.b64decode(env["RCLONE_CONF_B64"])
            fd, temp_conf = tempfile.mkstemp(prefix="rclone-", suffix=".conf")
            os.close(fd)
            Path(temp_conf).write_bytes(decoded)
            env["RCLONE_CONFIG"] = temp_conf

        proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
        if proc.returncode != 0:
            raise RuntimeError(f"rclone lsjson failed: {(proc.stderr or proc.stdout).strip()[-600:]}")
        entries = json.loads(proc.stdout or "[]")
    finally:
        if temp_conf:
            Path(temp_conf).unlink(missing_ok=True)

    folders: dict[str, dict[str, Any]] = {
        "": {"id": "", "name": "", "children_folders": [], "files": []}
    }
    files_by_vid: dict[str, list[dict[str, Any]]] = {}
    unique_file_ids: set[str] = set()

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        rel = str(entry.get("Path") or "").strip("/")
        eid = str(entry.get("ID") or "")
        name = str(entry.get("Name") or posixpath.basename(rel))
        if not rel or not eid or not DRIVE_ID_RE.match(eid):
            continue
        if entry.get("IsDir"):
            parent = posixpath.dirname(rel)
            if parent == ".":
                parent = ""
            folders.setdefault(rel, {"id": eid, "name": name, "children_folders": [], "files": []})
            folders[rel]["id"] = eid
            folders[rel]["name"] = name
            p_rec = folders.setdefault(
                parent, {"id": "", "name": posixpath.basename(parent), "children_folders": [], "files": []}
            )
            if rel not in p_rec["children_folders"]:
                p_rec["children_folders"].append(rel)

    for entry in entries:
        if not isinstance(entry, dict) or entry.get("IsDir"):
            continue
        rel = str(entry.get("Path") or "").strip("/")
        eid = str(entry.get("ID") or "")
        name = str(entry.get("Name") or posixpath.basename(rel))
        if not rel or not eid or not DRIVE_ID_RE.match(eid):
            continue
        ext = posixpath.splitext(name)[1].lower()
        if ext not in VIDEO_EXTS:
            continue
        subpath = posixpath.dirname(rel)
        if subpath == ".":
            subpath = ""
        m = VIDEO_ID_IN_NAME_RE.search(name)
        vid = m.group(1) if m else None
        file_rec = {"id": eid, "name": name, "subpath": subpath, "vid": vid}
        folders.setdefault(
            subpath, {"id": "", "name": posixpath.basename(subpath), "children_folders": [], "files": []}
        )["files"].append(file_rec)
        unique_file_ids.add(eid)
        if vid:
            files_by_vid.setdefault(vid, []).append(file_rec)

    print(f"[rclone] Listed {len(folders) - 1} folders, {len(unique_file_ids)} unique video files")
    return folders, files_by_vid, len(unique_file_ids)


def discover_page_youtube_links(
    pages_dir: Path,
    inventory_path: Path | None,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Scan ALL pages (including excluded sections/items) for YouTube links."""
    inv_playlists: dict[str, dict[str, Any]] = {}
    inv_videos: dict[str, dict[str, Any]] = {}
    if inventory_path and inventory_path.is_file():
        inv = json.loads(inventory_path.read_text(encoding="utf-8"))
        inv_playlists = inv.get("playlists") or {}
        inv_videos = inv.get("videos") or {}

    playlists: dict[str, dict[str, Any]] = {}
    videos: dict[str, dict[str, Any]] = {}

    for md_path in sorted(p for p in pages_dir.iterdir() if p.is_file() and p.suffix == ".md"):
        text = md_path.read_text(encoding="utf-8")
        route_m = FRONTMATTER_ROUTE_RE.search(text)
        section_m = FRONTMATTER_SECTION_RE.search(text)
        title_m = FRONTMATTER_TITLE_RE.search(text)
        route = route_m.group(1) if route_m else ""
        section = section_m.group(1) if section_m else (route.split("/", 1)[0] if route else "未分类")
        page_title = title_m.group(1) if title_m else md_path.stem

        for m in MD_LINK_RE.finditer(text):
            label = re.sub(r"\s+", " ", m.group(1)).strip()
            raw_url = m.group(2).strip()
            list_id, video_id = normalize_youtube_link(raw_url)
            base_segs = base_route_segments(route, section)
            if list_id:
                if list_id not in playlists:
                    use_playlist_title = False
                    if not is_generic_label(label, for_archive_path=True):
                        clean_lbl = sanitize_name(label, max_len=70, fallback="")
                        if clean_lbl and clean_lbl != base_segs[-1]:
                            subpath_segs = [*base_segs, clean_lbl]
                        else:
                            subpath_segs = list(base_segs)
                    else:
                        subpath_segs = list(base_segs)
                        use_playlist_title = True

                    playlists[list_id] = {
                        "list_id": list_id,
                        "section": section,
                        "route": route,
                        "page_title": page_title,
                        "label": label,
                        "drive_subpath": "/".join(subpath_segs),
                        "use_playlist_title": use_playlist_title,
                    }
                else:
                    existing = playlists[list_id]
                    if existing.get("use_playlist_title") and not is_generic_label(label, for_archive_path=True):
                        clean_lbl = sanitize_name(label, max_len=70, fallback="")
                        prev_base = base_route_segments(existing["route"], existing["section"])
                        if clean_lbl and clean_lbl != prev_base[-1]:
                            existing["drive_subpath"] = "/".join([*prev_base, clean_lbl])
                        existing["label"] = label
                        existing["use_playlist_title"] = False
            elif video_id:
                if video_id not in videos:
                    videos[video_id] = {
                        "video_id": video_id,
                        "section": section,
                        "route": route,
                        "page_title": page_title,
                        "label": label,
                        "drive_subpath": "/".join(base_segs),
                    }

    # Prefer inventory drive_subpath/use_playlist_title when present (consistent with archiver)
    for lid, pl in playlists.items():
        inv_pl = inv_playlists.get(lid)
        if inv_pl:
            if inv_pl.get("drive_subpath"):
                pl["drive_subpath"] = inv_pl["drive_subpath"]
            if "use_playlist_title" in inv_pl:
                pl["use_playlist_title"] = bool(inv_pl["use_playlist_title"])
            if inv_pl.get("label") and is_generic_label(pl["label"]):
                pl["label"] = inv_pl["label"]

    for vid, v in videos.items():
        inv_v = inv_videos.get(vid)
        if inv_v and inv_v.get("drive_subpath"):
            v["drive_subpath"] = inv_v["drive_subpath"]

    # Disambiguate colliding static playlist subpaths (not already taken from inventory)
    seen_pl_paths: dict[str, list[str]] = {}
    for lid, item in playlists.items():
        if lid not in inv_playlists and not item.get("use_playlist_title"):
            seen_pl_paths.setdefault(item["drive_subpath"], []).append(lid)
    for subpath, lids in seen_pl_paths.items():
        if len(lids) > 1:
            for lid in sorted(lids):
                playlists[lid]["drive_subpath"] = f"{subpath} [{lid[:8]}]"

    return playlists, videos


def build_mapping(
    folders: dict[str, dict[str, Any]],
    files_by_vid: dict[str, list[dict[str, Any]]],
    page_playlists: dict[str, dict[str, Any]],
    page_videos: dict[str, dict[str, Any]],
    root_id: str,
    drive_root_name: str,
    unique_drive_files: int,
) -> dict[str, Any]:
    # 1. Match standalone videos by [video_id]
    mapped_videos: dict[str, dict[str, Any]] = {}
    standalone_vid_set = set(page_videos.keys())
    for vid in sorted(page_videos.keys()):
        candidates = files_by_vid.get(vid)
        if not candidates:
            continue
        preferred_subpath = page_videos[vid]["drive_subpath"]
        chosen = next((c for c in candidates if c["subpath"] == preferred_subpath), candidates[0])
        mapped_videos[vid] = {
            "fileId": chosen["id"],
            "filename": chosen["name"],
            "title": clean_display_title(chosen["name"]),
            "subpath": chosen["subpath"],
        }

    # 2. Match playlists in two passes so exact/child-folder claims prevent parent fallback collisions
    resolved_pl_paths: dict[str, str] = {}
    claimed_paths: set[str] = set()
    pending_parent_fallback: list[tuple[str, dict[str, Any]]] = []

    for lid in sorted(page_playlists.keys()):
        pl = page_playlists[lid]
        sp = pl["drive_subpath"]
        folder = folders.get(sp)

        if pl.get("use_playlist_title") and folder:
            video_children = [
                child
                for child in folder["children_folders"]
                if folders.get(child) and folders[child]["files"]
            ]
            if len(video_children) == 1:
                resolved_pl_paths[lid] = video_children[0]
                claimed_paths.add(video_children[0])
                continue

        if folder and folder["files"]:
            resolved_pl_paths[lid] = sp
            claimed_paths.add(sp)
            continue

        if not folder:
            pending_parent_fallback.append((lid, pl))

    for lid, pl in pending_parent_fallback:
        parent = posixpath.dirname(pl["drive_subpath"])
        if parent == ".":
            parent = ""
        parent_folder = folders.get(parent)
        if parent and parent_folder and parent_folder["files"] and parent not in claimed_paths:
            resolved_pl_paths[lid] = parent
            claimed_paths.add(parent)

    mapped_playlists: dict[str, dict[str, Any]] = {}
    total_playlist_items = 0

    for lid in sorted(resolved_pl_paths.keys()):
        pl = page_playlists[lid]
        resolved_sp = resolved_pl_paths[lid]
        folder = folders[resolved_sp]
        files = list(folder["files"])

        # Mixed-folder filter: keep only numbered playlist episodes when mixed with unnumbered standalone videos
        numbered = [f for f in files if LEADING_EP_RE.match(f["name"])]
        unnumbered_standalone = [
            f
            for f in files
            if not LEADING_EP_RE.match(f["name"]) and f.get("vid") in standalone_vid_set
        ]
        if numbered and unnumbered_standalone:
            files = numbered

        files.sort(key=lambda f: natural_sort_key(f["name"]))
        if not files:
            continue

        raw_label = re.sub(r"^(?:YouTube\s+(?:Playlist|Video),?\s*|YouTube[：:]\s*)", "", pl.get("label", ""), flags=re.I).strip()
        if is_generic_label(raw_label):
            pl_title = posixpath.basename(resolved_sp) or pl.get("page_title") or lid
        else:
            pl_title = raw_label

        items = [
            {
                "fileId": f["id"],
                "videoId": f.get("vid") or "",
                "filename": f["name"],
                "title": clean_display_title(f["name"], strip_ep_prefix=True),
            }
            for f in files
        ]
        total_playlist_items += len(items)
        mapped_playlists[lid] = {
            "folderId": folder["id"],
            "title": pl_title,
            "subpath": resolved_sp,
            "items": items,
        }

    return {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "driveRootId": root_id,
        "driveRootName": drive_root_name,
        "summary": {
            "videos": len(mapped_videos),
            "playlists": len(mapped_playlists),
            "playlistItems": total_playlist_items,
            "uniqueDriveFiles": unique_drive_files,
        },
        "videos": mapped_videos,
        "playlists": mapped_playlists,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Build src/data/youtube-drive-map.json from Google Drive archive.")
    p.add_argument("--root-id", default=DEFAULT_ROOT_ID, help="Google Drive root folder ID")
    p.add_argument("--drive-root", default=DEFAULT_DRIVE_ROOT, help="Drive root folder name (for rclone mode)")
    p.add_argument("--rclone-remote", default=None, help="Optional rclone remote name instead of gdrive CLI")
    p.add_argument("--pages-dir", type=Path, default=DEFAULT_PAGES_DIR, help="Path to src/content/pages")
    p.add_argument("--inventory", type=Path, default=DEFAULT_INVENTORY, help="Path to scripts/youtube_inventory.json")
    p.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Output JSON path")
    p.add_argument("--delay", type=float, default=0.05, help="Delay in seconds between gdrive ls calls")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.pages_dir.is_dir():
        print(f"ERROR: pages dir not found: {args.pages_dir}", file=sys.stderr)
        return 1

    page_playlists, page_videos = discover_page_youtube_links(args.pages_dir, args.inventory)
    print(f"[pages] Found {len(page_playlists)} playlists and {len(page_videos)} standalone videos in {args.pages_dir}")

    if args.rclone_remote:
        folders, files_by_vid, unique_count = crawl_drive_with_rclone(args.rclone_remote, args.drive_root)
    else:
        folders, files_by_vid, unique_count = crawl_drive_with_gdrive(args.root_id, delay=args.delay)

    mapping = build_mapping(
        folders=folders,
        files_by_vid=files_by_vid,
        page_playlists=page_playlists,
        page_videos=page_videos,
        root_id=args.root_id,
        drive_root_name=args.drive_root,
        unique_drive_files=unique_count,
    )

    args.output.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = args.output.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(mapping, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, args.output)

    s = mapping["summary"]
    print(
        f"[done] Wrote {args.output}: videos={s['videos']} playlists={s['playlists']} "
        f"playlistItems={s['playlistItems']} uniqueDriveFiles={s['uniqueDriveFiles']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
