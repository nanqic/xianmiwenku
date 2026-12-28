#!/usr/bin/env python3
"""Resumable YouTube-to-Google-Drive archiver for xianmiwenku.

Features:
- Builds a normalized inventory (scripts/youtube_inventory.json) from src/content/pages/*.md
- Downloads videos via yt-dlp preferring browser-native H.264+AAC MP4 or VP9+Opus WebM
- Probes codecs with ffprobe; leaves browser-compatible files untouched (no transcoding)
- Transcodes only incompatible files to H.264 (yuv420p) + AAC MP4 with +faststart
- Uploads via rclone to Google Drive, captures exact Drive file/folder IDs into state.json
- Deduplicates globally by YouTube video ID and by existing [{video_id}] files in target folders
- Deletes local temp files immediately after each video finishes
- Tracks daily uploaded bytes against --daily-gb-limit (default 650 GB, under Drive's 750 GB cap)
- Supports clean interruption and resumption with atomic state.json writes

Requires Python 3.10+ (stdlib only) plus external CLIs: yt-dlp, ffmpeg, ffprobe, rclone.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PAGES_DIR = REPO_ROOT / "src" / "content" / "pages"
DEFAULT_INVENTORY = REPO_ROOT / "scripts" / "youtube_inventory.json"
DEFAULT_WORK_DIR = REPO_ROOT / "yt-archive-work"

FORMAT_SELECTOR = (
    "bv*[vcodec^=avc1][ext=mp4]+ba[ext=m4a]/"
    "bv*[vcodec^=avc1]+ba[acodec^=mp4a]/"
    "b[vcodec^=avc1][ext=mp4]/"
    "bv*[vcodec^=vp9][ext=webm]+ba[acodec^=opus][ext=webm]/"
    "bv*[vcodec^=vp9]+ba[acodec^=opus]/"
    "bv*+ba/b"
)

GENERIC_LABELS = {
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
VIDEO_ID_IN_NAME_RE = re.compile(r"\[([A-Za-z0-9_-]{6,20})\]")

PERMANENT_ERROR_PATTERNS = (
    "video unavailable",
    "private video",
    "this video has been removed",
    "this video is no longer available",
    "members-only",
    "join this channel",
    "copyright",
    "terminated",
    "account associated with this video",
    "has been deleted",
    "premiere will begin",
    "this live event will begin",
)

BOT_CHECK_PATTERNS = (
    "confirm you're not a bot",
    "confirm you’re not a bot",
    "sign in to confirm",
    "captcha",
)

RATE_LIMIT_PATTERNS = (
    "http error 429",
    "too many requests",
    "rate limit",
)

SAFE_MP4_EXTS = {".mp4", ".m4v"}
SAFE_MP4_ACODECS = {"aac", "mp3", None}
SAFE_WEBM_VCODECS = {"vp8", "vp9", "av1"}
SAFE_WEBM_ACODECS = {"opus", "vorbis", None}


class BotCheckError(RuntimeError):
    """Raised when YouTube responds with a bot-check / sign-in / CAPTCHA gate."""


class PermanentVideoError(RuntimeError):
    """Raised when a YouTube video is permanently unavailable."""


class RateLimitError(RuntimeError):
    """Raised when YouTube returns HTTP 429 or throttling errors."""


class TranscodeError(RuntimeError):
    """Raised when ffprobe/ffmpeg inspection or transcoding fails."""


def sanitize_name(raw: str, max_len: int = 80, fallback: str = "untitled") -> str:
    cleaned = INVALID_NAME_RE.sub(" ", str(raw or ""))
    cleaned = re.sub(r"\s+", " ", cleaned).strip().strip(".")
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" .-_")
    return cleaned or fallback


def is_generic_label(label: str) -> bool:
    norm = re.sub(r"\s+", " ", str(label or "")).strip().lower()
    return norm in GENERIC_LABELS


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


def load_exclusions(inventory_path: Path | None) -> tuple[dict[str, Any], dict[str, Any]]:
    empty_raw: dict[str, Any] = {
        "sources": [],
        "exclude_sections": [],
        "excluded_playlists": {},
        "excluded_videos": {},
        "kept_borderline_notes": [],
    }
    if not inventory_path or not inventory_path.is_file():
        return (
            {"exclude_sections": set(), "excluded_playlists": {}, "excluded_videos": {}},
            empty_raw,
        )
    data = json.loads(inventory_path.read_text(encoding="utf-8"))
    raw = data.get("exclusions") if isinstance(data, dict) else None
    if not isinstance(raw, dict):
        return (
            {"exclude_sections": set(), "excluded_playlists": {}, "excluded_videos": {}},
            empty_raw,
        )
    normalized_raw = {
        "sources": list(raw.get("sources") or []),
        "exclude_sections": list(raw.get("exclude_sections") or []),
        "excluded_playlists": dict(raw.get("excluded_playlists") or {}),
        "excluded_videos": dict(raw.get("excluded_videos") or {}),
        "kept_borderline_notes": list(raw.get("kept_borderline_notes") or []),
    }
    return (
        {
            "exclude_sections": set(normalized_raw["exclude_sections"]),
            "excluded_playlists": normalized_raw["excluded_playlists"],
            "excluded_videos": normalized_raw["excluded_videos"],
        },
        normalized_raw,
    )


def _is_audiobook_match(exclude_sections: set[str], section: str, route: str, label: str) -> bool:
    if section in exclude_sections:
        return True
    if "有声书" in exclude_sections and ("有声书" in route or "有声书" in label):
        return True
    return False


def build_inventory(
    pages_dir: Path = DEFAULT_PAGES_DIR,
    output_path: Path = DEFAULT_INVENTORY,
) -> dict[str, Any]:
    if not pages_dir.is_dir():
        raise FileNotFoundError(f"Pages directory not found: {pages_dir}")

    exclusions, raw_exclusions = load_exclusions(output_path)
    exclude_sections: set[str] = exclusions["exclude_sections"]
    excluded_playlists_cfg: dict[str, Any] = exclusions["excluded_playlists"]
    excluded_videos_cfg: dict[str, Any] = exclusions["excluded_videos"]

    playlists: dict[str, dict[str, Any]] = {}
    videos: dict[str, dict[str, Any]] = {}
    excluded_pl_reasons: dict[str, str] = {}
    excluded_vid_ids: set[str] = set()

    md_files = sorted(p for p in pages_dir.iterdir() if p.is_file() and p.suffix == ".md")
    for md_path in md_files:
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
            page_ref = {
                "file": md_path.name,
                "route": route,
                "title": page_title,
                "label": label,
            }

            if list_id:
                if list_id in excluded_playlists_cfg:
                    excluded_pl_reasons[list_id] = str(
                        (excluded_playlists_cfg[list_id] or {}).get("reason") or "already_mirrored"
                    )
                    continue
                if _is_audiobook_match(exclude_sections, section, route, label):
                    excluded_pl_reasons.setdefault(
                        list_id,
                        "audiobook" if ("有声书" in (section + route + label)) else "section_excluded",
                    )
                    continue

                if list_id not in playlists:
                    base_segs = base_route_segments(route, section)
                    use_playlist_title = False
                    if not is_generic_label(label):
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
                        "url": f"https://www.youtube.com/playlist?list={list_id}",
                        "section": section,
                        "route": route,
                        "page_title": page_title,
                        "label": label,
                        "drive_subpath": "/".join(subpath_segs),
                        "use_playlist_title": use_playlist_title,
                        "pages": [page_ref],
                    }
                else:
                    existing = playlists[list_id]
                    if page_ref not in existing["pages"]:
                        existing["pages"].append(page_ref)
                    if existing.get("use_playlist_title") and not is_generic_label(label):
                        clean_lbl = sanitize_name(label, max_len=70, fallback="")
                        base_segs = base_route_segments(existing["route"], existing["section"])
                        if clean_lbl and clean_lbl != base_segs[-1]:
                            existing["drive_subpath"] = "/".join([*base_segs, clean_lbl])
                        existing["label"] = label
                        existing["use_playlist_title"] = False
            elif video_id:
                if video_id in excluded_videos_cfg or _is_audiobook_match(exclude_sections, section, route, label):
                    excluded_vid_ids.add(video_id)
                    continue

                if video_id not in videos:
                    base_segs = base_route_segments(route, section)
                    videos[video_id] = {
                        "video_id": video_id,
                        "url": f"https://www.youtube.com/watch?v={video_id}",
                        "section": section,
                        "route": route,
                        "page_title": page_title,
                        "label": label,
                        "drive_subpath": "/".join(base_segs),
                        "pages": [page_ref],
                    }
                else:
                    existing = videos[video_id]
                    if page_ref not in existing["pages"]:
                        existing["pages"].append(page_ref)

    # Disambiguate colliding static playlist subpaths (excluding ones waiting for runtime titles)
    seen_pl_paths: dict[str, list[str]] = {}
    for lid, item in playlists.items():
        if not item.get("use_playlist_title"):
            seen_pl_paths.setdefault(item["drive_subpath"], []).append(lid)
    for subpath, lids in seen_pl_paths.items():
        if len(lids) > 1:
            for lid in sorted(lids):
                playlists[lid]["drive_subpath"] = f"{subpath} [{lid[:8]}]"

    by_section_playlists: dict[str, int] = {}
    for item in playlists.values():
        sec = item["section"] or "未分类"
        by_section_playlists[sec] = by_section_playlists.get(sec, 0) + 1

    by_section_videos: dict[str, int] = {}
    for item in videos.values():
        sec = item["section"] or "未分类"
        by_section_videos[sec] = by_section_videos.get(sec, 0) + 1

    excluded_pl_by_reason: dict[str, int] = {}
    for reason in excluded_pl_reasons.values():
        excluded_pl_by_reason[reason] = excluded_pl_by_reason.get(reason, 0) + 1

    all_excluded_video_ids = sorted(set(excluded_videos_cfg.keys()) | excluded_vid_ids)

    inventory = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "source_pages_count": len(md_files),
        "summary": {
            "unique_playlists": len(playlists),
            "unique_standalone_videos": len(videos),
            "playlists_by_section": dict(sorted(by_section_playlists.items())),
            "standalone_videos_by_section": dict(sorted(by_section_videos.items())),
        },
        "excluded_summary": {
            "excluded_playlists_total": len(excluded_pl_reasons),
            "excluded_playlists_by_reason": dict(sorted(excluded_pl_by_reason.items())),
            "excluded_standalone_videos_total": len(excluded_vid_ids),
        },
        "excluded_video_ids": all_excluded_video_ids,
        "exclusions": raw_exclusions,
        "playlists": dict(sorted(playlists.items())),
        "videos": dict(sorted(videos.items())),
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, output_path)
    return inventory


def load_state(state_path: Path) -> dict[str, Any]:
    if state_path.is_file():
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("videos", {})
            data.setdefault("folders", {})
            data.setdefault("playlist_subpaths", {})
            data.setdefault("failed", {})
            data.setdefault("daily_bytes", {})
            return data
    return {
        "videos": {},
        "folders": {},
        "playlist_subpaths": {},
        "failed": {},
        "daily_bytes": {},
    }


def save_state(state_path: Path, state: dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = state_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, state_path)


def probe_media(file_path: Path) -> dict[str, Any]:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration,size:stream=codec_type,codec_name,pix_fmt,width,height",
        "-of",
        "json",
        str(file_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TranscodeError(f"ffprobe failed on {file_path}: {proc.stderr.strip()}")
    data = json.loads(proc.stdout or "{}")
    streams = data.get("streams") or []
    fmt = data.get("format") or {}

    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    astream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    duration_raw = fmt.get("duration")
    size_raw = fmt.get("size")
    return {
        "ext": file_path.suffix.lower(),
        "format_name": str(fmt.get("format_name") or ""),
        "duration": float(duration_raw) if duration_raw not in (None, "N/A", "") else None,
        "size_bytes": int(size_raw) if size_raw not in (None, "N/A", "") else file_path.stat().st_size,
        "vcodec": (vstream.get("codec_name") or "").lower() if vstream else None,
        "pix_fmt": (vstream.get("pix_fmt") or "").lower() if vstream else None,
        "width": int(vstream.get("width") or 0) if vstream else 0,
        "height": int(vstream.get("height") or 0) if vstream else 0,
        "acodec": (astream.get("codec_name") or "").lower() if astream else None,
    }


def is_browser_compatible(
    ext: str,
    vcodec: str | None,
    pix_fmt: str | None,
    acodec: str | None,
) -> bool:
    """Return True only when mainstream browsers natively decode the container + codecs."""
    norm_ext = ext.lower()
    if not norm_ext.startswith("."):
        norm_ext = f".{norm_ext}"
    norm_v = (vcodec or "").lower() or None
    norm_p = (pix_fmt or "").lower() or None
    norm_a = (acodec or "").lower() or None

    if norm_v is None:
        return False
    if norm_ext in SAFE_MP4_EXTS:
        return norm_v == "h264" and norm_p == "yuv420p" and norm_a in SAFE_MP4_ACODECS
    if norm_ext == ".webm":
        return norm_v in SAFE_WEBM_VCODECS and norm_a in SAFE_WEBM_ACODECS
    return False


def transcode_to_h264_mp4(src_path: Path, dst_path: Path) -> dict[str, Any]:
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src_path),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "23",
        "-preset",
        "medium",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        str(dst_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TranscodeError(f"ffmpeg transcode failed for {src_path}: {proc.stderr.strip()}")
    if not dst_path.is_file() or dst_path.stat().st_size == 0:
        raise TranscodeError(f"ffmpeg produced empty output: {dst_path}")
    info = probe_media(dst_path)
    if info["width"] <= 0 or info["height"] <= 0 or info["vcodec"] != "h264":
        raise TranscodeError(f"Transcoded file failed verification: {info}")
    return info


def ensure_browser_playable(file_path: Path) -> tuple[Path, dict[str, Any], bool]:
    """Leave browser-compatible files untouched; transcode only incompatible ones."""
    info = probe_media(file_path)
    if is_browser_compatible(info["ext"], info["vcodec"], info["pix_fmt"], info["acodec"]):
        return file_path, info, False
    if not info["vcodec"]:
        raise TranscodeError(f"File has no video stream: {file_path} ({info})")

    dst_path = file_path.with_name(f"{file_path.stem}.h264.mp4")
    if dst_path.resolve() == file_path.resolve():
        dst_path = file_path.with_name(f"{file_path.stem}.transcoded.mp4")
    new_info = transcode_to_h264_mp4(file_path, dst_path)
    file_path.unlink(missing_ok=True)
    return dst_path, new_info, True


def detect_js_runtime() -> str | None:
    for candidate in ("node", "deno"):
        if shutil.which(candidate):
            return candidate
    return None


def classify_ytdlp_error(stderr_text: str) -> str:
    low = (stderr_text or "").lower()
    if any(pat in low for pat in BOT_CHECK_PATTERNS):
        return "bot_check"
    if any(pat in low for pat in RATE_LIMIT_PATTERNS):
        return "rate_limit"
    if any(pat in low for pat in PERMANENT_ERROR_PATTERNS):
        return "permanent"
    return "transient"


def parse_last_json_object(stdout_text: str) -> dict[str, Any] | None:
    for line in reversed((stdout_text or "").splitlines()):
        stripped = line.strip()
        if not stripped.startswith("{"):
            continue
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            continue
    return None


def resolve_ytdlp_bin(explicit: str | None) -> str:
    if explicit:
        return explicit
    found = shutil.which("yt-dlp")
    if found:
        return found
    raise FileNotFoundError("yt-dlp not found on PATH; pass --yt-dlp-bin or install yt-dlp")


def resolve_rclone_bin(explicit: str | None) -> str:
    if explicit:
        return explicit
    found = shutil.which("rclone")
    if found:
        return found
    raise FileNotFoundError("rclone not found on PATH; pass --rclone-bin or install rclone")


def build_ytdlp_common_args(
    yt_dlp_bin: str,
    js_runtime: str | None,
    cookies: str | None,
    cookies_from_browser: str | None,
) -> list[str]:
    args = [yt_dlp_bin]
    if js_runtime:
        args.extend(["--js-runtimes", js_runtime])
    if cookies:
        args.extend(["--cookies", cookies])
    elif cookies_from_browser:
        args.extend(["--cookies-from-browser", cookies_from_browser])
    return args


def fetch_playlist_metadata(
    playlist_url: str,
    common_args: list[str],
) -> tuple[str, list[dict[str, Any]]]:
    cmd = [*common_args, "--flat-playlist", "--dump-single-json", playlist_url]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        err_kind = classify_ytdlp_error(proc.stderr)
        msg = (proc.stderr or proc.stdout or "").strip()[-800:]
        if err_kind == "bot_check":
            raise BotCheckError(msg)
        if err_kind == "rate_limit":
            raise RateLimitError(msg)
        if err_kind == "permanent":
            raise PermanentVideoError(msg)
        raise RuntimeError(f"Failed to fetch playlist {playlist_url}: {msg}")

    data = json.loads(proc.stdout or "{}")
    title = str(data.get("title") or "").strip()
    entries = []
    for entry in data.get("entries") or []:
        if not isinstance(entry, dict):
            continue
        vid = entry.get("id")
        if not vid or not isinstance(vid, str):
            continue
        entries.append(
            {
                "video_id": vid,
                "title": str(entry.get("title") or vid),
                "duration": entry.get("duration"),
            }
        )
    return title, entries


def download_video(
    video_url: str,
    video_id: str,
    tmp_dir: Path,
    common_args: list[str],
) -> tuple[Path, dict[str, Any]]:
    tmp_dir.mkdir(parents=True, exist_ok=True)
    output_tmpl = str(tmp_dir / "%(id)s.%(ext)s")
    cmd = [
        *common_args,
        "--no-playlist",
        "--no-part",
        "--retries",
        "3",
        "--fragment-retries",
        "3",
        "--sleep-requests",
        "1",
        "-f",
        FORMAT_SELECTOR,
        "--print-json",
        "-o",
        output_tmpl,
        video_url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        combined = f"{proc.stderr}\n{proc.stdout}"
        err_kind = classify_ytdlp_error(combined)
        msg = (proc.stderr or proc.stdout or "").strip()[-1000:]
        if err_kind == "bot_check":
            raise BotCheckError(msg)
        if err_kind == "rate_limit":
            raise RateLimitError(msg)
        if err_kind == "permanent":
            raise PermanentVideoError(msg)
        raise RuntimeError(f"yt-dlp failed for {video_id}: {msg}")

    meta = parse_last_json_object(proc.stdout) or {}
    candidates = [
        p
        for p in sorted(tmp_dir.iterdir())
        if p.is_file() and p.stem == video_id and p.suffix.lower() not in {".part", ".ytdl", ".json"}
    ]
    if not candidates:
        candidates = [
            p
            for p in sorted(tmp_dir.iterdir())
            if p.is_file() and p.suffix.lower() not in {".part", ".ytdl", ".json"}
        ]
    if not candidates:
        raise RuntimeError(f"yt-dlp exited 0 but no output file found in {tmp_dir}")
    # Prefer merged mp4/webm if multiple artifacts exist
    candidates.sort(key=lambda p: (0 if p.suffix.lower() in {".mp4", ".webm", ".m4v", ".mkv"} else 1, -p.stat().st_size))
    return candidates[0], meta


def format_target_filename(
    title: str,
    video_id: str,
    ext: str,
    playlist_index: int | None = None,
    playlist_total: int | None = None,
) -> str:
    clean_title = sanitize_name(title, max_len=80, fallback=video_id)
    norm_ext = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
    if playlist_index is not None:
        width = 3 if (playlist_total or 0) >= 100 else 2
        return f"{playlist_index:0{width}d}_{clean_title} [{video_id}]{norm_ext}"
    return f"{clean_title} [{video_id}]{norm_ext}"


def rclone_list_dir(rclone_bin: str, remote_dir: str) -> list[dict[str, Any]]:
    cmd = [rclone_bin, "lsjson", "--files-only", "--no-modtime", "--no-mimetype", remote_dir]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        low = (proc.stderr or "").lower()
        if "directory not found" in low or "not found" in low or "doesn't exist" in low:
            return []
        raise RuntimeError(f"rclone lsjson failed for {remote_dir}: {proc.stderr.strip()}")
    data = json.loads(proc.stdout or "[]")
    return data if isinstance(data, list) else []


def rclone_stat(rclone_bin: str, remote_path: str) -> dict[str, Any] | None:
    cmd = [rclone_bin, "lsjson", "--stat", remote_path]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        return None
    try:
        data = json.loads(proc.stdout or "{}")
        return data if isinstance(data, dict) else None
    except json.JSONDecodeError:
        return None


def rclone_upload_file(rclone_bin: str, local_path: Path, remote_file_path: str) -> None:
    cmd = [
        rclone_bin,
        "copyto",
        str(local_path),
        remote_file_path,
        "--retries",
        "5",
        "--low-level-retries",
        "10",
        "--retries-sleep",
        "10s",
        "--drive-chunk-size",
        "64M",
        "--tpslimit",
        "4",
        "--stats-one-line",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"rclone copyto failed for {remote_file_path}: {(proc.stderr or proc.stdout).strip()}"
        )


def resolve_remote_file_and_folder_ids(
    rclone_bin: str,
    remote_dir: str,
    filename: str,
    folder_cache: dict[str, str],
    drive_subpath: str,
) -> tuple[str | None, int | None, str | None]:
    remote_file = f"{remote_dir}/{filename}"
    file_id: str | None = None
    size_bytes: int | None = None

    stat = rclone_stat(rclone_bin, remote_file)
    if stat and stat.get("ID"):
        file_id = str(stat["ID"])
        if isinstance(stat.get("Size"), int):
            size_bytes = stat["Size"]
    else:
        for entry in rclone_list_dir(rclone_bin, remote_dir):
            if entry.get("Name") == filename and entry.get("ID"):
                file_id = str(entry["ID"])
                if isinstance(entry.get("Size"), int):
                    size_bytes = entry["Size"]
                break

    folder_id = folder_cache.get(drive_subpath)
    if not folder_id:
        fstat = rclone_stat(rclone_bin, remote_dir)
        if fstat and fstat.get("ID"):
            folder_id = str(fstat["ID"])
            folder_cache[drive_subpath] = folder_id

    return file_id, size_bytes, folder_id


def append_ref(entry: dict[str, Any], ref: dict[str, Any]) -> None:
    refs = entry.setdefault("refs", [])
    if ref not in refs:
        refs.append(ref)


def today_utc() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")


def print_status(inventory: dict[str, Any], state: dict[str, Any], work_dir: Path) -> None:
    inv_sum = inventory.get("summary") or {}
    uploaded = sum(1 for v in state.get("videos", {}).values() if v.get("status") == "uploaded")
    transcoded = sum(
        1
        for v in state.get("videos", {}).values()
        if v.get("status") == "uploaded" and v.get("transcoded")
    )
    failed_perm = sum(1 for v in state.get("failed", {}).values() if v.get("permanent"))
    failed_tmp = sum(1 for v in state.get("failed", {}).values() if not v.get("permanent"))
    today = today_utc()
    today_gb = state.get("daily_bytes", {}).get(today, 0) / (1024**3)
    total_gb = sum(state.get("daily_bytes", {}).values()) / (1024**3)

    exc_sum = inventory.get("excluded_summary") or {}
    print(f"Work dir: {work_dir}")
    print(
        f"Inventory: {inv_sum.get('unique_playlists', 0)} playlists, "
        f"{inv_sum.get('unique_standalone_videos', 0)} standalone videos"
    )
    if exc_sum:
        print(
            f"Excluded: {exc_sum.get('excluded_playlists_total', 0)} playlists "
            f"({exc_sum.get('excluded_playlists_by_reason', {})}), "
            f"{exc_sum.get('excluded_standalone_videos_total', 0)} standalone videos"
        )
    print(f"Uploaded videos: {uploaded} (transcoded: {transcoded})")
    print(f"Failed: {failed_perm} permanent, {failed_tmp} retryable")
    print(f"Uploaded bytes today ({today} UTC): {today_gb:.2f} GB | Total tracked: {total_gb:.2f} GB")


def resolve_playlist_subpath(
    pl: dict[str, Any],
    pl_title: str,
    state: dict[str, Any],
) -> str:
    list_id = pl["list_id"]
    cached = state.get("playlist_subpaths", {}).get(list_id)
    if cached:
        return cached

    subpath = pl["drive_subpath"]
    if pl.get("use_playlist_title") and pl_title:
        clean_title = sanitize_name(pl_title, max_len=70, fallback=list_id[:8])
        base_segs = base_route_segments(pl.get("route", ""), pl.get("section", ""))
        if clean_title != base_segs[-1]:
            subpath = "/".join([*base_segs, clean_title])

    # Avoid colliding with a different playlist already mapped to the same subpath
    used = {v: k for k, v in state.get("playlist_subpaths", {}).items()}
    if subpath in used and used[subpath] != list_id:
        subpath = f"{subpath} [{list_id[:8]}]"

    state.setdefault("playlist_subpaths", {})[list_id] = subpath
    return subpath


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Resumable YouTube-to-Google-Drive archiver with conditional H.264/AAC transcoding.",
    )
    p.add_argument("--build-inventory", action="store_true", help="Rebuild scripts/youtube_inventory.json from src/content/pages/*.md")
    p.add_argument("--status", action="store_true", help="Show current archive progress from state.json")
    p.add_argument("--inventory", type=Path, default=DEFAULT_INVENTORY, help="Path to youtube_inventory.json")
    p.add_argument("--work-dir", type=Path, default=DEFAULT_WORK_DIR, help="Working directory for state.json and temp downloads")
    p.add_argument("--rclone-remote", default="gdrive", help="rclone remote name (default: gdrive)")
    p.add_argument("--drive-root", default="显密文库-YouTube视频归档", help="Root folder name in Google Drive")
    p.add_argument("--playlist", action="append", default=[], help="Archive specific playlist ID (repeatable)")
    p.add_argument("--video", action="append", default=[], help="Archive specific standalone video ID (repeatable)")
    p.add_argument("--section", action="append", default=[], help="Filter by section name, e.g. 传承源流 (repeatable)")
    p.add_argument("--playlists-only", action="store_true", help="Archive playlists only")
    p.add_argument("--videos-only", action="store_true", help="Archive standalone videos only")
    p.add_argument("--all", action="store_true", help="Archive all playlists and standalone videos")
    p.add_argument("--limit", type=int, default=0, help="Max new videos to process in this run (0 = unlimited)")
    p.add_argument("--daily-gb-limit", type=float, default=650.0, help="Daily upload cap in GiB (default: 650)")
    p.add_argument("--sleep", type=float, default=3.0, help="Base sleep seconds between downloads (default: 3.0)")
    p.add_argument("--max-consecutive-errors", type=int, default=5, help="Abort after N consecutive transient/rate-limit errors")
    p.add_argument("--yt-dlp-bin", default=None, help="Explicit path to yt-dlp binary")
    p.add_argument("--rclone-bin", default=None, help="Explicit path to rclone binary")
    p.add_argument("--cookies", default=None, help="Optional Netscape cookies.txt path for yt-dlp")
    p.add_argument("--cookies-from-browser", default=None, help="Optional browser spec for yt-dlp --cookies-from-browser")
    p.add_argument("--retry-failed", action="store_true", help="Retry previously failed (non-permanent) video IDs")
    p.add_argument("--dry-run", action="store_true", help="Resolve tasks and print target paths without downloading or uploading")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    has_run_mode = any(
        [
            args.all,
            args.playlists_only,
            args.videos_only,
            args.playlist,
            args.video,
            args.section,
        ]
    )

    if not args.build_inventory and not args.status and not has_run_mode:
        parse_args(["--help"])
        return 0

    if args.build_inventory:
        inv = build_inventory(DEFAULT_PAGES_DIR, args.inventory)
        s = inv["summary"]
        es = inv.get("excluded_summary") or {}
        print(
            f"[inventory] Built {args.inventory}: "
            f"{s['unique_playlists']} playlists, {s['unique_standalone_videos']} standalone videos "
            f"(from {inv['source_pages_count']} pages; excluded {es.get('excluded_playlists_total', 0)} playlists, "
            f"{es.get('excluded_standalone_videos_total', 0)} standalone videos)"
        )
        if not args.status and not has_run_mode:
            return 0

    if not args.inventory.is_file():
        print(f"ERROR: Inventory file not found: {args.inventory}. Run with --build-inventory first.", file=sys.stderr)
        return 1

    inventory = json.loads(args.inventory.read_text(encoding="utf-8"))
    state_path = args.work_dir / "state.json"
    state = load_state(state_path)

    if args.status and not has_run_mode:
        print_status(inventory, state, args.work_dir)
        return 0

    yt_dlp_bin = resolve_ytdlp_bin(args.yt_dlp_bin)
    js_runtime = detect_js_runtime()
    common_args = build_ytdlp_common_args(
        yt_dlp_bin,
        js_runtime,
        args.cookies,
        args.cookies_from_browser,
    )

    rclone_bin: str | None = None
    if not args.dry_run:
        rclone_bin = resolve_rclone_bin(args.rclone_bin)
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            print("ERROR: ffmpeg and ffprobe must be installed on PATH.", file=sys.stderr)
            return 1

    inv_playlists: dict[str, dict[str, Any]] = inventory.get("playlists") or {}
    inv_videos: dict[str, dict[str, Any]] = inventory.get("videos") or {}
    section_filter = set(args.section or [])

    selected_playlists: list[dict[str, Any]] = []
    selected_videos: list[dict[str, Any]] = []

    if args.playlist:
        for lid in args.playlist:
            if lid in inv_playlists:
                selected_playlists.append(inv_playlists[lid])
            else:
                selected_playlists.append(
                    {
                        "list_id": lid,
                        "url": f"https://www.youtube.com/playlist?list={lid}",
                        "section": "手动指定",
                        "route": "",
                        "label": "",
                        "drive_subpath": "手动指定",
                        "use_playlist_title": True,
                    }
                )
    elif (args.all or args.playlists_only or section_filter) and not args.videos_only and not args.video:
        for pl in inv_playlists.values():
            if not section_filter or pl.get("section") in section_filter:
                selected_playlists.append(pl)

    if args.video:
        for vid in args.video:
            if vid in inv_videos:
                selected_videos.append(inv_videos[vid])
            else:
                selected_videos.append(
                    {
                        "video_id": vid,
                        "url": f"https://www.youtube.com/watch?v={vid}",
                        "section": "手动指定",
                        "route": "",
                        "label": vid,
                        "drive_subpath": "手动指定",
                    }
                )
    elif (args.all or args.videos_only or section_filter) and not args.playlists_only and not args.playlist:
        for v in inv_videos.values():
            if not section_filter or v.get("section") in section_filter:
                selected_videos.append(v)

    tasks: list[dict[str, Any]] = []
    consecutive_errors = 0

    for pl in selected_playlists:
        lid = pl["list_id"]
        print(f"[playlist] Expanding {lid} ({pl.get('label') or pl.get('drive_subpath')})...")
        try:
            pl_title, entries = fetch_playlist_metadata(pl["url"], common_args)
            consecutive_errors = 0
        except BotCheckError as exc:
            print(f"[ABORT] YouTube bot check / sign-in gate triggered: {exc}", file=sys.stderr)
            save_state(state_path, state)
            return 2
        except PermanentVideoError as exc:
            print(f"[skip] Playlist {lid} unavailable: {exc}", file=sys.stderr)
            continue
        except (RateLimitError, RuntimeError) as exc:
            consecutive_errors += 1
            print(f"[error] Playlist {lid} failed: {exc}", file=sys.stderr)
            if consecutive_errors >= args.max_consecutive_errors:
                print("[ABORT] Too many consecutive errors.", file=sys.stderr)
                save_state(state_path, state)
                return 3
            continue

        subpath = resolve_playlist_subpath(pl, pl_title, state)
        if not args.dry_run:
            save_state(state_path, state)
        total = len(entries)
        print(f"  -> {pl_title or lid}: {total} items -> {args.drive_root}/{subpath}")
        for idx, entry in enumerate(entries, start=1):
            tasks.append(
                {
                    "video_id": entry["video_id"],
                    "title": entry["title"],
                    "url": f"https://www.youtube.com/watch?v={entry['video_id']}",
                    "drive_subpath": subpath,
                    "playlist_id": lid,
                    "playlist_index": idx,
                    "playlist_total": total,
                    "route": pl.get("route", ""),
                    "section": pl.get("section", ""),
                }
            )

    for v in selected_videos:
        tasks.append(
            {
                "video_id": v["video_id"],
                "title": v.get("label") or v["video_id"],
                "url": v["url"],
                "drive_subpath": v["drive_subpath"],
                "playlist_id": None,
                "playlist_index": None,
                "playlist_total": None,
                "route": v.get("route", ""),
                "section": v.get("section", ""),
            }
        )

    print(
        f"[plan] Total candidate items: {len(tasks)} "
        f"(js_runtime={js_runtime or 'none'}, limit={args.limit or 'unlimited'}, dry_run={args.dry_run})"
    )

    excluded_video_ids = set(inventory.get("excluded_video_ids") or [])
    remote_folder_listings: dict[str, dict[str, dict[str, Any]]] = {}
    processed = 0
    uploaded_count = 0
    skipped_count = 0
    failed_count = 0
    daily_limit_bytes = int(args.daily_gb_limit * (1024**3))
    tmp_root = args.work_dir / "tmp"

    for task in tasks:
        if args.limit and processed >= args.limit:
            print(f"[limit] Reached --limit {args.limit}; stopping cleanly.")
            break

        vid = task["video_id"]
        subpath = task["drive_subpath"]
        ref = {
            "playlist_id": task["playlist_id"],
            "route": task["route"],
            "section": task["section"],
        }

        if vid in excluded_video_ids:
            skipped_count += 1
            print(f"[skip] Excluded (already available on mirror): {vid} | {task['title']}")
            continue

        existing = state["videos"].get(vid)
        if existing and existing.get("status") == "uploaded":
            append_ref(existing, ref)
            skipped_count += 1
            print(f"[skip] Already uploaded: {vid} -> {existing.get('drive_path')}")
            continue

        prev_fail = state["failed"].get(vid)
        if prev_fail:
            if prev_fail.get("permanent"):
                skipped_count += 1
                print(f"[skip] Previously permanent failure: {vid}")
                continue
            if not args.retry_failed:
                skipped_count += 1
                print(f"[skip] Previously failed (use --retry-failed to retry): {vid}")
                continue

        if args.dry_run:
            preview_name = format_target_filename(
                task["title"],
                vid,
                ".mp4",
                task["playlist_index"],
                task["playlist_total"],
            )
            print(f"[dry-run] {vid} -> {args.rclone_remote}:{args.drive_root}/{subpath}/{preview_name}")
            processed += 1
            continue

        assert rclone_bin is not None
        today = today_utc()
        if state["daily_bytes"].get(today, 0) >= daily_limit_bytes:
            print(
                f"[limit] Reached daily upload limit ({args.daily_gb_limit:.1f} GiB for {today} UTC). "
                "Re-run tomorrow to resume."
            )
            break

        remote_dir = f"{args.rclone_remote}:{args.drive_root}/{subpath}"
        if subpath not in remote_folder_listings:
            by_vid: dict[str, dict[str, Any]] = {}
            for entry in rclone_list_dir(rclone_bin, remote_dir):
                name = str(entry.get("Name") or "")
                m = VIDEO_ID_IN_NAME_RE.search(name)
                if m:
                    by_vid[m.group(1)] = entry
            remote_folder_listings[subpath] = by_vid

        if vid in remote_folder_listings[subpath]:
            hit = remote_folder_listings[subpath][vid]
            folder_id = state["folders"].get(subpath)
            if not folder_id:
                fstat = rclone_stat(rclone_bin, remote_dir)
                if fstat and fstat.get("ID"):
                    folder_id = str(fstat["ID"])
                    state["folders"][subpath] = folder_id
            state["videos"][vid] = {
                "status": "uploaded",
                "video_id": vid,
                "youtube_url": task["url"],
                "title": task["title"],
                "filename": hit.get("Name"),
                "drive_subpath": subpath,
                "drive_path": f"{args.drive_root}/{subpath}/{hit.get('Name')}",
                "gdrive_file_id": hit.get("ID"),
                "drive_folder_id": folder_id,
                "size_bytes": hit.get("Size"),
                "backfilled_from_drive": True,
                "refs": [ref],
                "uploaded_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            save_state(state_path, state)
            skipped_count += 1
            print(f"[skip] Found existing file on Drive for {vid}: {hit.get('Name')}")
            continue

        item_tmp = tmp_root / vid
        try:
            print(f"[download] ({processed + 1}) {vid} | {task['title']}")
            raw_path, meta = download_video(task["url"], vid, item_tmp, common_args)
            real_title = str(meta.get("title") or task["title"] or vid)

            final_local, info, transcoded = ensure_browser_playable(raw_path)
            target_filename = format_target_filename(
                real_title,
                vid,
                final_local.suffix,
                task["playlist_index"],
                task["playlist_total"],
            )
            upload_path = item_tmp / target_filename
            if upload_path.resolve() != final_local.resolve():
                final_local.rename(upload_path)

            remote_file_path = f"{remote_dir}/{target_filename}"
            action_tag = "transcoded->h264/aac" if transcoded else f"native:{info['vcodec']}/{info['acodec']}"
            size_mb = info["size_bytes"] / (1024**2)
            print(f"[upload] {target_filename} ({size_mb:.1f} MiB, {action_tag})")
            rclone_upload_file(rclone_bin, upload_path, remote_file_path)

            file_id, remote_size, folder_id = resolve_remote_file_and_folder_ids(
                rclone_bin,
                remote_dir,
                target_filename,
                state["folders"],
                subpath,
            )
            final_size = remote_size if remote_size is not None else info["size_bytes"]
            state["videos"][vid] = {
                "status": "uploaded",
                "video_id": vid,
                "youtube_url": task["url"],
                "title": real_title,
                "filename": target_filename,
                "drive_subpath": subpath,
                "drive_path": f"{args.drive_root}/{subpath}/{target_filename}",
                "gdrive_file_id": file_id,
                "drive_folder_id": folder_id,
                "size_bytes": final_size,
                "duration": info["duration"],
                "width": info["width"],
                "height": info["height"],
                "vcodec": info["vcodec"],
                "pix_fmt": info["pix_fmt"],
                "acodec": info["acodec"],
                "ext": final_local.suffix.lower(),
                "transcoded": transcoded,
                "refs": [ref],
                "uploaded_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            state["failed"].pop(vid, None)
            state["daily_bytes"][today] = state["daily_bytes"].get(today, 0) + int(final_size)
            remote_folder_listings[subpath][vid] = {
                "ID": file_id,
                "Name": target_filename,
                "Size": final_size,
            }
            save_state(state_path, state)
            uploaded_count += 1
            processed += 1
            consecutive_errors = 0
            print(f"[done] {vid} -> file_id={file_id} folder_id={folder_id}")

        except BotCheckError as exc:
            print(f"[ABORT] YouTube bot check / sign-in gate triggered on {vid}: {exc}", file=sys.stderr)
            state["failed"][vid] = {
                "video_id": vid,
                "url": task["url"],
                "permanent": False,
                "reason": f"bot_check: {str(exc)[:300]}",
                "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            save_state(state_path, state)
            return 2
        except PermanentVideoError as exc:
            print(f"[permanent-fail] {vid}: {exc}", file=sys.stderr)
            state["failed"][vid] = {
                "video_id": vid,
                "url": task["url"],
                "permanent": True,
                "reason": str(exc)[:400],
                "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            save_state(state_path, state)
            failed_count += 1
        except (RateLimitError, TranscodeError, RuntimeError) as exc:
            consecutive_errors += 1
            failed_count += 1
            print(f"[error] ({consecutive_errors}/{args.max_consecutive_errors}) {vid}: {exc}", file=sys.stderr)
            state["failed"][vid] = {
                "video_id": vid,
                "url": task["url"],
                "permanent": False,
                "reason": str(exc)[:400],
                "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            }
            save_state(state_path, state)
            if consecutive_errors >= args.max_consecutive_errors:
                print("[ABORT] Too many consecutive errors; stopping cleanly.", file=sys.stderr)
                return 3
        finally:
            shutil.rmtree(item_tmp, ignore_errors=True)

        if args.sleep > 0 and (not args.limit or processed < args.limit):
            delay = random.uniform(args.sleep, args.sleep * 1.5)
            time.sleep(delay)

    if tmp_root.is_dir() and not any(tmp_root.iterdir()):
        tmp_root.rmdir()

    if not args.dry_run:
        save_state(state_path, state)
    print(f"[summary] uploaded={uploaded_count} skipped={skipped_count} failed={failed_count}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
