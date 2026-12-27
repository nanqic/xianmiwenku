#!/usr/bin/env python3
"""
Semantic-path mirror/sync for xianmixuezi.com and famen.xianmixuezi.com
into this repository's Astro Content Layer format:
  - src/content/pages/<pageId>.md   (frontmatter carries exact original route)
  - src/data/nav.json               (extracted from original site navigation)
  - src/data/sync.json              (sync metadata)
  - public/images/<file>            (shared across pages, deduplicated by URL hash)
  - scripts/.sync_manifest.json     (incremental hash manifest)

Dependencies:
  pip install httpx beautifulsoup4 markdownify pillow
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import io
import ipaddress
import json
import mimetypes
import os
import random
import re
import shutil
import socket
import threading
import time
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple
from urllib.parse import parse_qs, quote, unquote, urldefrag, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup, NavigableString, Tag
from markdownify import markdownify as html_to_md

try:
    from PIL import Image

    HAS_PILLOW = True
    Image.MAX_IMAGE_PIXELS = 50_000_000
except ImportError:
    HAS_PILLOW = False

try:
    from pypdf import PdfReader

    HAS_PYPDF = True
except ImportError:
    HAS_PYPDF = False

# ---------------------------------------------------------------------------
# Paths & Constants
# ---------------------------------------------------------------------------
REPO_ROOT = Path(__file__).resolve().parent.parent
PAGES_DIR = REPO_ROOT / "src" / "content" / "pages"
LEGACY_BOOKS_DIR = REPO_ROOT / "src" / "content" / "books"
LEGACY_CHAPTERS_DIR = REPO_ROOT / "src" / "content" / "chapters"
PUBLIC_BOOKS_DIR = REPO_ROOT / "public" / "books"
PUBLIC_IMAGES_DIR = REPO_ROOT / "public" / "images"
DATA_DIR = REPO_ROOT / "src" / "data"
MANIFEST_PATH = Path(__file__).resolve().parent / ".sync_manifest.json"

MAIN_HOST = "www.xianmixuezi.com"
FAMEN_HOST = "famen.xianmixuezi.com"

DEFAULT_START_URLS = [f"https://{MAIN_HOST}/"]
FAMEN_START_URL = f"https://{FAMEN_HOST}/%E6%B3%95%E9%97%A8%E7%B1%BB"

ALLOWED_HOSTS_BASE = {MAIN_HOST, "xianmixuezi.com"}
FAMEN_HOSTS = {FAMEN_HOST}

# Google Sites original preview URLs map directly to custom domains
SITES_ALIASES: List[Tuple[str, str]] = [
    ("/view/xianmixuezi-fm", FAMEN_HOST),
    ("/view/xianmixuezi", MAIN_HOST),
]

BOILERPLATE_LINES = {
    "Search this site",
    "Embedded Files",
    "Skip to main content",
    "Skip to navigation",
    "Google Sites",
    "Report abuse",
    "Page updated",
    "More",
    "folderview",
}

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MAX_IMAGE_BYTES = 15 * 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
ALLOWED_IMAGE_DOMAINS = (
    "googleusercontent.com",
    "gstatic.com",
    "google.com",
    "xianmixuezi.com",
)
CONTROL_WS_RE = re.compile(r"[\x00-\x20\x7f]+")
DRIVE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,80}$")
MAX_PDF_EXTRACT_BYTES = 5 * 1024 * 1024
MAX_EXTRACTED_TEXT_CHARS = 120_000


def is_safe_http_url(url: str) -> bool:
    """Allow only explicit http/https URLs after stripping ASCII control chars."""
    if not url:
        return False
    cleaned = CONTROL_WS_RE.sub("", url.strip())
    parsed = urlparse(cleaned)
    return parsed.scheme.lower() in ("http", "https") and bool(parsed.netloc)


def is_allowed_image_url(url: str, has_proxy: bool = False) -> bool:
    """Prevent SSRF: enforce trusted image domain allowlist and public IP check."""
    if not is_safe_http_url(url):
        return False
    parsed = urlparse(url)
    if parsed.username or parsed.password:
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return False
    if not any(host == d or host.endswith("." + d) for d in ALLOWED_IMAGE_DOMAINS):
        return False
    # If an explicit IP literal is used, reject non-global addresses immediately
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_global
    except ValueError:
        pass
    # Verify DNS resolution does not point to loopback / private / link-local IPs
    if not has_proxy:
        try:
            infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
            if not infos:
                return False
            for info in infos:
                ip = ipaddress.ip_address(info[4][0])
                if not ip.is_global:
                    return False
        except OSError:
            return False
    return True

SKIP_EXTENSIONS = (
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
    ".zip", ".rar", ".7z", ".mp3", ".mp4", ".m4a", ".wav", ".epub", ".mobi",
)

RESTRICTED_RE = re.compile(r"未得灌顶|禁止翻阅|严禁翻阅|不得翻阅|不能听受")

# Top-level sections that should be crawled first when running a limited sample
PRIORITY_PREFIXES = (
    "/传承源流",
    "/八大宝库",
    "/修持法门",
    "/有声书",
    "/法门类",
    "/金刚乘",
    "/念修法要",
)


def short_hash(text: str, length: int = 10) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:length]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def unwrap_google_redirect(url: str) -> str:
    """Unwrap https://www.google.com/url?q=<target>&... links used by Google Sites."""
    parsed = urlparse(url)
    if parsed.netloc in ("www.google.com", "google.com") and parsed.path == "/url":
        qs = parse_qs(parsed.query)
        target = qs.get("q", [""])[0] or qs.get("url", [""])[0]
        if target:
            return target
    return url


def canonicalize_host_and_path(host: str, path: str) -> Tuple[str, str]:
    """Map Google Sites aliases & root aliases to canonical host + decoded path."""
    host = host.lower()
    decoded = unquote(path or "/")

    if host == "sites.google.com":
        for prefix, target_host in SITES_ALIASES:
            if decoded == prefix or decoded.startswith(prefix + "/"):
                rest = decoded[len(prefix):] or "/"
                host = target_host
                decoded = rest
                break

    if host == "xianmixuezi.com":
        host = MAIN_HOST

    decoded = re.sub(r"/{2,}", "/", decoded)
    if len(decoded) > 1 and decoded.endswith("/"):
        decoded = decoded[:-1]

    # Root aliases on Google Sites
    if host == MAIN_HOST and decoded in ("", "/", "/显密学子首页"):
        decoded = "/"
    elif host == FAMEN_HOST and decoded in ("", "/", "/法门类"):
        decoded = "/法门类"

    return host, decoded


def normalize_url(url: str) -> str:
    url = unwrap_google_redirect(url.strip())
    url, _ = urldefrag(url)
    parsed = urlparse(url)
    scheme = "https" if parsed.scheme in ("http", "https") else parsed.scheme
    host, decoded_path = canonicalize_host_and_path(parsed.netloc, parsed.path or "/")
    encoded_path = quote(decoded_path, safe="/-_.~!*'():@&=+$,;")
    drop = {
        "authuser", "sa", "source", "ust", "usg", "sntz",
        "utm_source", "utm_medium", "utm_campaign", "usp",
    }
    qs = sorted(
        (k, v)
        for k, vals in parse_qs(parsed.query).items()
        if k not in drop
        for v in vals
    )
    # Internal mirror pages do not use query parameters
    if host in ALLOWED_HOSTS_BASE | FAMEN_HOSTS:
        qs = []
    query = "&".join(f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in qs)
    return f"{scheme}://{host}{encoded_path}" + (f"?{query}" if query else "")


def sanitize_segment(seg: str) -> str:
    """Keep Chinese/alphanumeric URL segments safe across Windows & POSIX."""
    seg = seg.strip()
    seg = re.sub(r'[<>:"\\|?*]', "-", seg)
    seg = seg.strip(" .")
    return seg or "page"


def url_to_route(url: str, collision_hosts: Optional[Set[str]] = None) -> Tuple[str, str]:
    """
    Convert a canonical internal URL to (site_tag, semantic_route_without_leading_slash).
    Examples:
      https://www.xianmixuezi.com/                      -> ("xianmi", "")
      https://www.xianmixuezi.com/八大宝库/道次第文库     -> ("xianmi", "八大宝库/道次第文库")
      https://famen.xianmixuezi.com/法门类               -> ("famen", "法门类")
      https://famen.xianmixuezi.com/法门类/一莲师法门     -> ("famen", "法门类/一莲师法门")
      https://famen.xianmixuezi.com/金刚乘               -> ("famen", "金刚乘")
    """
    parsed = urlparse(url)
    host, decoded = canonicalize_host_and_path(parsed.netloc, parsed.path)
    site = "famen" if host == FAMEN_HOST else "xianmi"
    parts = [sanitize_segment(p) for p in decoded.split("/") if p.strip()]
    route = "/".join(parts)
    if collision_hosts and site == "famen" and route in collision_hosts:
        route = f"famen/{route}" if route else "famen"
    return site, route


def route_to_href(route: str) -> str:
    if not route:
        return "/"
    return "/" + "/".join(quote(seg, safe="") for seg in route.split("/")) + "/"


def clean_external_resource_url(url: str) -> Tuple[str, str, str]:
    """
    Normalize embedded external resources (YouTube, Google Drive, Google Docs)
    into clean user-clickable links. Returns (kind, clean_url, default_label).
    """
    url = unwrap_google_redirect(url)
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    qs = parse_qs(parsed.query)

    if "youtube.com" in host or "youtu.be" in host:
        list_id = qs.get("list", [""])[0]
        if "/embed/videoseries" in parsed.path and list_id:
            return "video", f"https://www.youtube.com/playlist?list={list_id}", "YouTube 视频播放列表"
        m = re.match(r"^/embed/([A-Za-z0-9_-]{6,})", parsed.path)
        if m:
            vid = m.group(1)
            clean = f"https://www.youtube.com/watch?v={vid}"
            if list_id:
                clean += f"&list={list_id}"
            return "video", clean, "YouTube 视频"
        return "video", url, "YouTube 视频资源"

    if "drive.google.com" in host or "docs.google.com" in host:
        fid = qs.get("id", [""])[0]
        if ("embeddedfolderview" in parsed.path or "folderview" in parsed.path) and fid:
            return "drive", f"https://drive.google.com/drive/folders/{fid}", "Google Drive 资料文件夹"
        if "/forms/" in parsed.path:
            return "doc", url, "Google 在线表单"
        if "drive.google.com" in host:
            return "drive", url, "Google Drive 网盘资料"
        return "doc", url, "Google 在线文档"

    return "link", url, host or "外部资源"


def format_embed_markdown(
    kind: str,
    clean_url: str,
    label: str,
    folder_items: Optional[List[Tuple[str, str]]] = None,
) -> str:
    titles = {
        "video": "视频资源",
        "drive": "网盘资料",
        "doc": "在线文档",
        "link": "外部资源",
    }
    badge = titles.get(kind, "外部资源")
    # Clean raw label prefixes like "YouTube Playlist, "
    clean_label = re.sub(r"^(YouTube\s+(?:Playlist|Video),?\s*)", "", label or "", flags=re.I).strip()
    if not clean_label or clean_label.lower() in ("drive folder", "folderview", "embeddedfolderview"):
        clean_label = {
            "video": "前往 YouTube 观看视频",
            "drive": "前往 Google Drive 查看全部资料",
            "doc": "查看在线文档",
            "link": clean_url,
        }.get(kind, clean_url)
    block = f"\n\n> **{badge}**：[{clean_label}]({clean_url})"
    if folder_items:
        block += "\n>"
        for item_name, item_url in folder_items:
            safe_name = item_name.replace("[", "［").replace("]", "］")
            block += f"\n> - [{safe_name}]({item_url})"
    return block + "\n\n"


def extract_drive_folder_id(url: str) -> Optional[str]:
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    if "drive.google.com" not in host and "docs.google.com" not in host:
        return None
    m = re.search(r"/drive/folders/([A-Za-z0-9_-]{10,80})", parsed.path)
    if m:
        return m.group(1)
    qs = parse_qs(parsed.query)
    fid = qs.get("id", [""])[0]
    if ("folderview" in parsed.path or "embeddedfolderview" in parsed.path) and DRIVE_ID_RE.match(fid):
        return fid
    return None


def extract_google_doc_id(url: str) -> Optional[str]:
    parsed = urlparse(url)
    if "docs.google.com" not in parsed.netloc.lower():
        return None
    m = re.search(r"/document/d/([A-Za-z0-9_-]{10,80})", parsed.path)
    return m.group(1) if m else None


def fetch_drive_folder_items(
    client: httpx.Client,
    folder_id: str,
    state: "SyncState",
    refresh: bool = False,
) -> List[Tuple[str, str]]:
    """Fetch public Google Drive folder file listing without downloading binaries."""
    if not DRIVE_ID_RE.match(folder_id):
        return []
    with state.lock:
        if not refresh and folder_id in state.drive_folders:
            return [tuple(x) for x in state.drive_folders[folder_id]]

    url = f"https://drive.google.com/embeddedfolderview?id={folder_id}#list"
    items: List[Tuple[str, str]] = []
    seen: Set[str] = set()
    try:
        with state.img_sem:
            resp = client.get(url, follow_redirects=False, timeout=12.0)
        if resp.status_code == 200 and "text/html" in resp.headers.get("content-type", ""):
            soup = BeautifulSoup(resp.text, "html.parser")
            for a in soup.find_all("a", href=True):
                name = a.get_text(" ", strip=True)
                href = a["href"].strip()
                if not name or not is_safe_http_url(href):
                    continue
                # Normalize Drive file / subfolder links
                m_file = re.search(r"/file/d/([A-Za-z0-9_-]{10,80})", href)
                m_dir = re.search(r"/drive/folders/([A-Za-z0-9_-]{10,80})", href)
                if m_file:
                    clean_href = f"https://drive.google.com/file/d/{m_file.group(1)}/view"
                elif m_dir:
                    clean_href = f"https://drive.google.com/drive/folders/{m_dir.group(1)}"
                else:
                    clean_href = href.split("?")[0]
                if clean_href in seen:
                    continue
                seen.add(clean_href)
                items.append((name, clean_href))
                if len(items) >= 60:
                    break
    except Exception as exc:
        print(f"  [WARN] drive folder list failed {folder_id}: {exc}")

    with state.lock:
        state.drive_folders[folder_id] = [list(x) for x in items]
    return items


def extract_fallback_doc_text(
    client: httpx.Client,
    embed_meta: List[Tuple[str, str, List[Tuple[str, str]]]],
    state: "SyncState",
) -> Optional[str]:
    """
    Only for pages that have almost no webpage prose of their own:
    extract plain text from an embedded public Google Doc or a small PDF (<=5MB)
    so readers still get readable text without storing binary PDFs in Git.
    """
    has_proxy = bool(os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy"))

    # 1) Try public Google Doc plain text export
    for kind, clean_u, _ in embed_meta:
        doc_id = extract_google_doc_id(clean_u)
        if not doc_id:
            continue
        export_url = f"https://docs.google.com/document/d/{doc_id}/export?format=txt"
        try:
            with state.img_sem:
                resp = client.get(export_url, follow_redirects=True, timeout=15.0)
            if resp.status_code == 200 and "text/plain" in resp.headers.get("content-type", ""):
                txt = resp.text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
                if len(txt) >= 30:
                    return txt[:MAX_EXTRACTED_TEXT_CHARS]
        except Exception:
            pass

    # 2) Try small PDF inside embedded Drive folder (if pypdf is installed)
    if not HAS_PYPDF:
        return None
    for _, _, items in embed_meta:
        for name, item_url in items:
            if not name.lower().endswith(".pdf"):
                continue
            m = re.search(r"/file/d/([A-Za-z0-9_-]{10,80})", item_url)
            if not m:
                continue
            dl_url = f"https://drive.google.com/uc?export=download&id={m.group(1)}"
            try:
                cur_url = dl_url
                pdf_bytes: Optional[bytes] = None
                with state.img_sem:
                    for _hop in range(4):
                        if not is_allowed_image_url(cur_url, has_proxy=has_proxy):
                            break
                        with client.stream("GET", cur_url, follow_redirects=False, timeout=20.0) as resp:
                            if resp.status_code in (301, 302, 303, 307, 308):
                                loc = resp.headers.get("location", "").strip()
                                if not loc:
                                    break
                                cur_url = urljoin(cur_url, loc)
                                continue
                            if resp.status_code != 200:
                                break
                            ct = resp.headers.get("content-type", "").lower()
                            if "pdf" not in ct and "octet-stream" not in ct:
                                break
                            chunks, total = [], 0
                            too_big = False
                            for chunk in resp.iter_bytes():
                                total += len(chunk)
                                if total > MAX_PDF_EXTRACT_BYTES:
                                    too_big = True
                                    break
                                chunks.append(chunk)
                            if not too_big:
                                pdf_bytes = b"".join(chunks)
                            break
                if pdf_bytes:
                    reader = PdfReader(io.BytesIO(pdf_bytes))
                    parts = []
                    for page in reader.pages[:120]:
                        t = (page.extract_text() or "").strip()
                        if t:
                            parts.append(t)
                    joined = "\n\n".join(parts).replace("\r\n", "\n").replace("\r", "\n").strip()
                    if len(joined) >= 40:
                        return joined[:MAX_EXTRACTED_TEXT_CHARS]
            except Exception as exc:
                print(f"  [WARN] pdf text extract failed {name}: {exc}")
    return None


def safe_extension(raw_url: str, content_type: str = "") -> str:
    ext = ""
    if content_type:
        ct = content_type.split(";")[0].strip().lower()
        ext = mimetypes.guess_extension(ct) or ""
        if ext == ".jpe":
            ext = ".jpg"
    if not ext:
        path_ext = Path(urlparse(raw_url).path).suffix.lower()
        if path_ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"):
            ext = path_ext
    return ext or ".png"


def optimize_to_webp(data: bytes, ext: str) -> Tuple[bytes, str]:
    if not HAS_PILLOW or ext not in (".png", ".jpg", ".jpeg", ".webp"):
        return data, ext
    try:
        with Image.open(io.BytesIO(data)) as img:
            # Keep animated WebP untouched
            if getattr(img, "is_animated", False):
                return data, ext
            needs_resize = max(img.size) > 1400
            if ext == ".webp" and not needs_resize and len(data) <= 220 * 1024:
                return data, ext
            if needs_resize:
                img.thumbnail((1400, 1400))
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA" if "transparency" in img.info else "RGB")
            buf = io.BytesIO()
            img.save(buf, format="WEBP", quality=76, method=4)
            webp_bytes = buf.getvalue()
            if len(webp_bytes) < len(data) or needs_resize:
                return webp_bytes, ".webp"
    except Exception:
        pass
    return data, ext


def extract_nav_tree(soup: BeautifulSoup, base_url: str, allowed_hosts: Set[str]) -> List[dict]:
    """Extract the real hierarchical navigation menu from Google Sites <nav>."""
    nav = soup.find("nav")
    if not nav:
        return []

    def parse_ul(ul: Tag) -> List[dict]:
        items: List[dict] = []
        for li in ul.find_all("li", recursive=False):
            a = li.find("a", href=True)
            if not a:
                continue
            label = a.get_text(" ", strip=True)
            if not label:
                continue
            raw_href = unwrap_google_redirect(a["href"].strip())
            if raw_href.startswith(("#", "javascript:", "mailto:")):
                continue
            full = normalize_url(urljoin(base_url, raw_href))
            fp = urlparse(full)
            if fp.netloc.lower() not in allowed_hosts:
                continue
            _, route = url_to_route(full)
            node: dict = {"label": label, "href": route_to_href(route), "route": route}
            sub_ul = li.find("ul")
            if sub_ul:
                children = parse_ul(sub_ul)
                if children:
                    node["children"] = children
            items.append(node)
        return items

    root_ul = nav.find("ul")
    if not root_ul:
        return []
    tree = parse_ul(root_ul)
    # Deduplicate by route preserving first occurrence
    seen: Set[str] = set()

    def dedup(nodes: List[dict]) -> List[dict]:
        out = []
        for n in nodes:
            key = f"{n['route']}|{n['label']}"
            if key in seen:
                continue
            seen.add(key)
            if "children" in n:
                n["children"] = dedup(n["children"])
                if not n["children"]:
                    del n["children"]
            out.append(n)
        return out

    return dedup(tree)


def extract_google_sites_content(soup: BeautifulSoup) -> Tag:
    """
    Collect all main body <section class="yaqOZd"> blocks while excluding
    Google Sites <header>, <nav>, and <footer> blocks (so site-wide footer
    banners do not pollute every article).
    """
    wrapper = soup.new_tag("div")
    sections = soup.select("section.yaqOZd")
    if sections:
        for sec in sections:
            if sec.find_parent(["footer", "header", "nav"]):
                continue
            if not sec.get_text(strip=True) and not sec.find(["img", "iframe"]):
                continue
            wrapper.append(copy.deepcopy(sec))
        if wrapper.contents:
            return wrapper

    main = soup.find("div", attrs={"role": "main"}) or soup.find("main") or soup.body
    return copy.deepcopy(main) if main else soup


def clean_container(
    container: Tag,
    base_url: str,
    allowed_hosts: Set[str],
    embeds_out: Dict[str, Tuple[str, str, str]],
) -> List[str]:
    """
    Strip boilerplate, unwrap Google redirects, collect external embeds via
    sentinel tokens (avoiding markdownify escaping bugs), and return ordered
    internal URLs referenced inside this page's body.
    """
    for bad in container.select("nav, header, footer, script, style, noscript, svg, button"):
        bad.decompose()

    seen_embed_urls: Set[str] = set()
    body_internal_links: List[str] = []

    def add_embed_token(raw_url: str, label: str = "") -> Optional[str]:
        if not is_safe_http_url(raw_url):
            return None
        kind, clean_u, default_lbl = clean_external_resource_url(raw_url)
        if not is_safe_http_url(clean_u) or clean_u in seen_embed_urls:
            return None
        seen_embed_urls.add(clean_u)
        token = f"XMWKEMBEDTOKEN{len(embeds_out)}END"
        embeds_out[token] = (kind, clean_u, label or default_lbl)
        return token

    # 1) Replace iframes (YouTube playlists, Drive previews, Docs embeds)
    for iframe in list(container.find_all("iframe")):
        src = (iframe.get("src") or iframe.get("data-src") or "").strip()
        label = (iframe.get("aria-label") or iframe.get("title") or "").strip()
        if src:
            tok = add_embed_token(urljoin(base_url, src), label)
            if tok:
                iframe.replace_with(NavigableString(f"\n\n{tok}\n\n"))
            else:
                iframe.decompose()
        else:
            iframe.decompose()

    # 2) Handle Google Sites [data-url] embed wrappers (only external embeds)
    for el in list(container.find_all(attrs={"data-url": True})):
        du = (el.get("data-url") or "").strip()
        if du and any(d in du for d in ("youtube.com", "youtu.be", "docs.google.com", "drive.google.com")):
            tok = add_embed_token(du, el.get_text(" ", strip=True)[:80])
            if tok:
                el.replace_with(NavigableString(f"\n\n{tok}\n\n"))
            else:
                el.decompose()

    # 3) Clean links: strict protocol whitelist (blocks javascript:/data:/vbscript: in any casing)
    for a in list(container.find_all("a", href=True)):
        raw_href = unwrap_google_redirect(a["href"].strip())
        cleaned_raw = CONTROL_WS_RE.sub("", raw_href)
        if not cleaned_raw or cleaned_raw.startswith("#"):
            a.unwrap()
            continue
        raw_scheme = urlparse(cleaned_raw).scheme.lower()
        if raw_scheme and raw_scheme not in ("http", "https"):
            a.unwrap()
            continue

        full = urljoin(base_url, raw_href)
        if not is_safe_http_url(full):
            a.unwrap()
            continue
        parsed = urlparse(full)

        # Drop Google Sites "folderview" helper link that duplicates the Drive iframe
        if "folderview" in parsed.path and ("docs.google.com" in parsed.netloc or "drive.google.com" in parsed.netloc):
            tok = add_embed_token(full, a.get("title") or a.get_text(" ", strip=True))
            if tok:
                a.replace_with(NavigableString(f"\n\n{tok}\n\n"))
            else:
                a.decompose()
            continue

        norm = normalize_url(full)
        np = urlparse(norm)
        if np.netloc.lower() in allowed_hosts:
            a["href"] = norm
            if norm not in body_internal_links:
                body_internal_links.append(norm)
        else:
            kind, clean_u, _ = clean_external_resource_url(full)
            a["href"] = clean_u

        # Strip raw URL text nodes inside card links
        for node in list(a.find_all(string=True)):
            if node.strip().startswith(("http://", "https://")):
                node.extract()
        if not a.get_text(strip=True) and not a.find("img"):
            parts = [unquote(x) for x in urlparse(a["href"]).path.split("/") if x]
            a.append(NavigableString(parts[-1] if parts else a["href"]))

    return body_internal_links


def extract_page_title(soup: BeautifulSoup, fallback_url: str) -> str:
    # Prefer <title> on Google Sites as it is consistently clean even when <h1> is absent
    if soup.title and soup.title.string:
        t = soup.title.string.strip()
        # Strip Google Sites "SiteName - PageTitle" prefix if present
        if " - " in t:
            left, right = t.split(" - ", 1)
            if left.strip() in ("显密学子", "显密学子首页", "修持法门", "法门类") and right.strip():
                t = right.strip()
        if t and t not in ("显密学子",):
            return t
    h1 = soup.find("h1")
    if h1 and h1.get_text(strip=True):
        return h1.get_text(" ", strip=True)
    h2 = soup.find("h2")
    if h2 and h2.get_text(strip=True):
        return h2.get_text(" ", strip=True)
    parts = [unquote(p) for p in urlparse(fallback_url).path.split("/") if p]
    return parts[-1] if parts else "显密学子首页"


def clean_markdown(md: str, page_title: str, embeds_out: Dict[str, str]) -> str:
    """Normalize whitespace, inject clean embed blocks, strip boilerplate & duplicate title."""
    lines = []
    for raw in md.splitlines():
        line = raw.rstrip()
        if line.strip() in BOILERPLATE_LINES:
            continue
        lines.append(line)
    text = "\n".join(lines)

    # Strip Google Sites anchor link noise on headings: ## <https://...#h.xxx> Title -> ## Title
    text = re.sub(r"^(#{1,6})\s*<https?://[^>]+>\s*", r"\1 ", text, flags=re.M)
    # Strip raw-url leak inside card links
    text = re.sub(r"(\[!\[[^\]]*\]\([^)]+\))\s+https?://[^\]\s]+\]", r"\1]", text)
    # Replace embed tokens with unescaped Markdown
    for token, replacement in embeds_out.items():
        text = text.replace(token, replacement)

    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    # Drop leading heading if it duplicates page_title
    norm_title = re.sub(r"[\s·•・\-_、，。]+", "", page_title)
    m = re.match(r"^(#{1,2})\s+(.+?)(?:\n+|$)", text)
    if m:
        heading_plain = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", m.group(2))
        norm_heading = re.sub(r"[\s·•・\-_、，。]+", "", heading_plain)
        if norm_heading and norm_heading == norm_title:
            text = text[m.end():].lstrip()

    return text


def extract_summary(md_body: str, max_len: int = 90) -> Optional[str]:
    for line in md_body.splitlines():
        s = line.strip()
        if not s or s.startswith(("#", ">", "!", "-", "*", "[!")):
            continue
        plain = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
        plain = re.sub(r"[*_`~]", "", plain)
        plain = re.sub(r"\s+", " ", plain).strip()
        if "http://" in plain or "https://" in plain or "](" in plain:
            continue
        if len(plain) >= 14:
            return f"{plain[:max_len].strip()}…" if len(plain) > max_len else plain
    return None


@dataclass
class PageRecord:
    url: str
    site: str
    route: str
    title: str
    markdown: str
    content_hash: str
    structure_hash: str = ""
    slot_images: List[Optional[str]] = field(default_factory=list)
    body_links: List[str] = field(default_factory=list)
    images: List[str] = field(default_factory=list)
    cover: Optional[str] = None
    order: int = 0
    nav_order: int = 99999


@dataclass
class SyncState:
    manifest: Dict[str, dict] = field(default_factory=dict)
    downloaded_images: Dict[str, str] = field(default_factory=dict)
    drive_folders: Dict[str, List[List[str]]] = field(default_factory=dict)
    img_sem: threading.Semaphore = field(default_factory=lambda: threading.Semaphore(2))
    lock: threading.Lock = field(default_factory=threading.Lock)
    changed: bool = False


def load_manifest() -> Dict[str, dict]:
    if MANIFEST_PATH.exists():
        try:
            data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {"pages": {}}


def save_manifest(manifest: Dict[str, dict]) -> bool:
    MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    new_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    if MANIFEST_PATH.exists() and MANIFEST_PATH.read_text(encoding="utf-8") == new_text:
        return False
    MANIFEST_PATH.write_text(new_text, encoding="utf-8")
    return True


def download_image(
    client: httpx.Client,
    img_url: str,
    state: SyncState,
    dry_run: bool,
) -> Optional[str]:
    """
    Download and content-address an image by SHA-256 of its raw bytes:
      public/images/img-<sha256[:12]>.<ext>
    Because Google Sites rotates signed image URLs (`sitesv-images-rt/...`) on
    every fetch, content-addressing guarantees identical images always keep the
    exact same filename and never churn git history.
    """
    with state.lock:
        cached = state.downloaded_images.get(img_url)
    if cached:
        local = REPO_ROOT / "public" / unquote(cached).lstrip("/")
        if dry_run or local.exists():
            return cached

    has_proxy = bool(os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy"))
    if not is_allowed_image_url(img_url, has_proxy=has_proxy):
        print(f"  [SKIP] blocked untrusted image URL {img_url[:70]}")
        return None

    img_headers = {
        "Referer": "https://www.xianmixuezi.com/",
        "Accept": "image/avif,image/webp,image/*,*/*;q=0.8",
    }

    content: Optional[bytes] = None
    ct = ""
    last_err: Optional[Exception] = None

    # Polite throttle + retry + manual redirect validation (no SSRF via 30x redirects)
    for attempt in range(3):
        try:
            with state.img_sem:
                if attempt > 0:
                    time.sleep(0.6 * attempt)
                cur_url = img_url
                for _hop in range(4):
                    if not is_allowed_image_url(cur_url, has_proxy=has_proxy):
                        return None
                    with client.stream(
                        "GET", cur_url, headers=img_headers, follow_redirects=False, timeout=20.0
                    ) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("location", "").strip()
                            if not loc:
                                return None
                            cur_url = urljoin(cur_url, loc)
                            continue
                        if resp.status_code in (403, 429, 500, 502, 503, 504) and attempt < 2:
                            last_err = RuntimeError(f"HTTP {resp.status_code}")
                            break
                        resp.raise_for_status()
                        ct = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                        if ct not in ALLOWED_IMAGE_TYPES:
                            return None
                        chunks, total = [], 0
                        for chunk in resp.iter_bytes():
                            total += len(chunk)
                            if total > MAX_IMAGE_BYTES:
                                return None
                            chunks.append(chunk)
                        content = b"".join(chunks)
                        break
                if content is not None:
                    break
        except Exception as exc:
            last_err = exc

    if content is None:
        print(f"  [WARN] image download failed {img_url[:70]}: {last_err}")
        return None

    content_id = sha256_bytes(content)[:12]
    ext = safe_extension(img_url, ct)
    opt_bytes, opt_ext = optimize_to_webp(content, ext)
    final_name = f"img-{content_id}{opt_ext}"
    web_path = f"/images/{quote(final_name)}"

    if not dry_run:
        PUBLIC_IMAGES_DIR.mkdir(parents=True, exist_ok=True)
        out_file = PUBLIC_IMAGES_DIR / final_name
        with state.lock:
            if not out_file.exists():
                out_file.write_bytes(opt_bytes)
                state.changed = True

    with state.lock:
        state.downloaded_images[img_url] = web_path
    return web_path


def make_client(headers: dict) -> httpx.Client:
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or None
    verify = os.environ.get("SSL_CERT_FILE") or True
    limits = httpx.Limits(max_connections=12, max_keepalive_connections=8)
    return httpx.Client(
        headers=headers,
        follow_redirects=True,
        timeout=25.0,
        trust_env=False,
        proxy=proxy,
        verify=verify,
        limits=limits,
    )


def build_frontmatter(rec: PageRecord, parent_route: str, section: str, summary: Optional[str]) -> str:
    restricted = bool(RESTRICTED_RE.search(rec.title + " " + rec.route))
    lines = [
        "---",
        f"title: {json.dumps(rec.title, ensure_ascii=False)}",
        f"route: {json.dumps(rec.route, ensure_ascii=False)}",
        f"section: {json.dumps(section, ensure_ascii=False)}",
        f"parent: {json.dumps(parent_route, ensure_ascii=False)}",
        f"site: {json.dumps(rec.site, ensure_ascii=False)}",
        f"order: {rec.order}",
    ]
    if summary:
        lines.append(f"description: {json.dumps(summary, ensure_ascii=False)}")
    if rec.cover:
        lines.append(f"cover: {json.dumps(rec.cover, ensure_ascii=False)}")
    if restricted:
        lines.append("restricted: true")
    lines += ["---", ""]
    return "\n".join(lines)


def crawl_and_sync(args: argparse.Namespace) -> int:
    allowed_hosts = set(ALLOWED_HOSTS_BASE)
    start_urls = list(DEFAULT_START_URLS)
    if args.include_famen:
        allowed_hosts |= FAMEN_HOSTS
        start_urls.append(FAMEN_START_URL)
    start_urls = [normalize_url(u) for u in start_urls]

    if args.max_pages > 0 and not args.dry_run and not args.allow_partial:
        print("ERROR: --max-pages would truncate the crawl; refusing to write a partial mirror. "
              "Use --dry-run, or --allow-partial for seeding.")
        return 2

    manifest = load_manifest()
    prev_pages: Dict[str, dict] = manifest.get("pages", {})
    prev_drive_folders: Dict[str, List[List[str]]] = manifest.get("driveFolders", {})
    state = SyncState(
        manifest=manifest,
        drive_folders={k: list(v) for k, v in prev_drive_folders.items() if isinstance(v, list)},
    )

    visited: Set[str] = set()
    queued: Set[str] = set(start_urls)
    # Two queues: priority queue (top-level sections & nav items) + normal BFS queue
    hi_queue: deque[str] = deque(start_urls)
    lo_queue: deque[str] = deque()
    records_by_url: Dict[str, PageRecord] = {}
    nav_tree: List[dict] = []
    famen_nav_tree: List[dict] = []
    errors: List[str] = []
    ok_pages = 0
    reused_img_pages = 0
    downloaded_img_count = 0

    headers = {"User-Agent": USER_AGENT, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.5"}

    def enqueue(target_url: str, high: bool = False) -> None:
        if target_url in visited or target_url in queued:
            return
        fp = urlparse(target_url)
        if fp.scheme not in ("http", "https") or fp.netloc.lower() not in allowed_hosts:
            return
        if fp.path.lower().endswith(SKIP_EXTENSIONS):
            return
        queued.add(target_url)
        if high:
            hi_queue.append(target_url)
        else:
            lo_queue.append(target_url)

    def fetch_one(client: httpx.Client, url: str) -> Tuple[str, Optional[str], Optional[str]]:
        if args.delay_max > 0:
            time.sleep(random.uniform(args.delay_min, args.delay_max))
        try:
            resp = client.get(url)
            if resp.status_code != 200:
                return url, None, f"HTTP {resp.status_code}"
            if "text/html" not in resp.headers.get("content-type", ""):
                return url, None, "non-html"
            return url, resp.text, None
        except Exception as exc:
            return url, None, str(exc)

    def pop_next() -> Optional[str]:
        while hi_queue:
            u = hi_queue.popleft()
            if u not in visited:
                return u
        while lo_queue:
            u = lo_queue.popleft()
            if u not in visited:
                return u
        return None

    workers = max(1, min(args.workers, 8))

    with make_client(headers) as client, ThreadPoolExecutor(max_workers=workers) as pool:
        in_flight = set()
        limit = args.max_pages

        while True:
            while len(in_flight) < workers and (limit <= 0 or len(visited) < limit):
                nxt = pop_next()
                if not nxt:
                    break
                visited.add(nxt)
                in_flight.add(pool.submit(fetch_one, client, nxt))

            if not in_flight:
                break

            done, in_flight = wait(in_flight, return_when=FIRST_COMPLETED)
            for fut in done:
                url, html, err = fut.result()
                print(f"[{len(records_by_url) + len(errors) + 1}/{len(visited)}] {url}" + (f" [SKIP: {err}]" if err else ""))
                if err:
                    if err != "non-html":
                        errors.append(url)
                    continue
                ok_pages += 1
                soup = BeautifulSoup(html, "html.parser")

                # Extract navigation trees from start pages
                if url == start_urls[0] and not nav_tree:
                    nav_tree = extract_nav_tree(soup, url, allowed_hosts)
                elif args.include_famen and len(start_urls) > 1 and url == start_urls[1] and not famen_nav_tree:
                    famen_nav_tree = extract_nav_tree(soup, url, allowed_hosts)

                # Discover links from nav first (high priority) then body
                nav_el = soup.find("nav")
                if nav_el:
                    for a in nav_el.find_all("a", href=True):
                        raw = unwrap_google_redirect(a["href"].strip())
                        if raw and not raw.startswith(("#", "javascript:", "mailto:")):
                            enqueue(normalize_url(urljoin(url, raw)), high=True)

                for a in soup.find_all("a", href=True):
                    raw = unwrap_google_redirect(a["href"].strip())
                    if not raw or raw.startswith(("#", "javascript:", "mailto:")):
                        continue
                    norm = normalize_url(urljoin(url, raw))
                    decoded_p = unquote(urlparse(norm).path)
                    depth = len([s for s in decoded_p.split("/") if s])
                    is_hi = depth <= 2 and any(decoded_p.startswith(pfx) for pfx in PRIORITY_PREFIXES)
                    enqueue(norm, high=is_hi)

                content_node = extract_google_sites_content(soup)
                embeds_raw: Dict[str, Tuple[str, str, str]] = {}
                body_links = clean_container(content_node, url, allowed_hosts, embeds_raw)
                site, route = url_to_route(url)

                page_title = extract_page_title(soup, url)
                if route == "法门类" and page_title in ("修持法门", "显密学子"):
                    page_title = "法门总览"

                # Collect valid <img> slots & compute URL-independent structure hash
                valid_imgs: List[Tuple[Tag, str]] = []
                for img in list(content_node.find_all("img")):
                    src = (img.get("src") or img.get("data-src") or "").strip()
                    if not src or src.startswith("data:") or args.no_images:
                        img.decompose()
                        continue
                    slot_idx = len(valid_imgs)
                    valid_imgs.append((img, urljoin(url, src)))
                    img["src"] = f"XMWK_IMG_SLOT_{slot_idx}"

                base_embeds_md = {
                    tok: format_embed_markdown(kind, clean_u, lbl)
                    for tok, (kind, clean_u, lbl) in embeds_raw.items()
                }
                skeleton_md = clean_markdown(
                    html_to_md(str(content_node), heading_style="ATX", bullets="-"),
                    page_title,
                    base_embeds_md,
                )
                structure_hash = sha256_text(f"{page_title}\n{len(valid_imgs)}\n{skeleton_md}")

                # Incremental image skip: if page structure is unchanged and all cached
                # local images exist on disk, reuse them with 0 image CDN requests.
                prev_entry = prev_pages.get(url)
                prev_slots = prev_entry.get("slotImages") if isinstance(prev_entry, dict) else None
                page_unchanged = (
                    prev_entry is not None
                    and prev_entry.get("structureHash") == structure_hash
                )
                can_reuse_images = (
                    not args.refresh_images
                    and not args.no_images
                    and page_unchanged
                    and isinstance(prev_slots, list)
                    and len(prev_slots) == len(valid_imgs)
                    and all(
                        (pth is None) or (REPO_ROOT / "public" / unquote(pth).lstrip("/")).exists()
                        for pth in prev_slots
                    )
                )

                # Expand embedded Google Drive folders into readable file lists
                embeds_out: Dict[str, str] = {}
                embed_meta: List[Tuple[str, str, List[Tuple[str, str]]]] = []
                for tok, (kind, clean_u, lbl) in embeds_raw.items():
                    folder_items: List[Tuple[str, str]] = []
                    if kind == "drive":
                        fid = extract_drive_folder_id(clean_u)
                        if fid:
                            folder_items = fetch_drive_folder_items(
                                client, fid, state, refresh=(not page_unchanged or args.refresh_images)
                            )
                    embeds_out[tok] = format_embed_markdown(kind, clean_u, lbl, folder_items or None)
                    embed_meta.append((kind, clean_u, folder_items))

                page_images: List[str] = []
                slot_images: List[Optional[str]] = []
                if can_reuse_images:
                    if valid_imgs:
                        reused_img_pages += 1
                    for (img, _), local_path in zip(valid_imgs, prev_slots):
                        slot_images.append(local_path)
                        if local_path:
                            img["src"] = local_path
                            page_images.append(local_path)
                        else:
                            img.decompose()
                else:
                    for img, full_src in valid_imgs:
                        local_path = download_image(client, full_src, state, args.dry_run)
                        downloaded_img_count += 1
                        slot_images.append(local_path)
                        if local_path:
                            img["src"] = local_path
                            page_images.append(local_path)
                        else:
                            img.decompose()

                body_md = clean_markdown(
                    html_to_md(str(content_node), heading_style="ATX", bullets="-"),
                    page_title,
                    embeds_out,
                )

                # If this page has almost no webpage prose and only embedded Drive/Docs,
                # extract plain text from the Doc or small PDF so it's readable in-mirror.
                if embed_meta:
                    prose_only = "\n".join(
                        ln for ln in body_md.splitlines()
                        if ln.strip() and not ln.strip().startswith((">", "!", "#"))
                    )
                    if len(prose_only.strip()) < 40:
                        extracted = extract_fallback_doc_text(client, embed_meta, state)
                        if extracted:
                            body_md = f"{body_md}\n\n### 文档正文\n\n{extracted}".strip()

                depth = len([s for s in route.split("/") if s])
                if len(body_md) < 8 and not page_images and depth > 2:
                    print("  [SKIP] empty page")
                    continue

                records_by_url[url] = PageRecord(
                    url=url,
                    site=site,
                    route=route,
                    title=page_title,
                    markdown=body_md,
                    content_hash="",
                    structure_hash=structure_hash,
                    slot_images=slot_images,
                    body_links=body_links,
                    images=page_images,
                )

    remaining = len(hi_queue) + len(lo_queue)
    truncated = remaining > 0 and args.max_pages > 0 and len(visited) >= args.max_pages
    complete = not truncated and remaining == 0
    print(f"\nCrawl: visited={len(visited)} ok={ok_pages} saved={len(records_by_url)} "
          f"errors={len(errors)} queued_left={remaining} complete={complete} "
          f"img_reused_pages={reused_img_pages} img_downloaded={downloaded_img_count}")

    # --- Safety guards ---
    if any(u in errors for u in start_urls) or ok_pages == 0:
        print("ERROR: a start page failed; refusing to write anything.")
        return 1
    if truncated and not args.dry_run and not args.allow_partial:
        print("ERROR: --max-pages truncated the crawl; refusing to write partial mirror.")
        return 2
    if complete and prev_pages and not args.allow_partial:
        kept = sum(1 for u in prev_pages if u in visited)
        if kept < 0.9 * len(prev_pages):
            print(f"ERROR: only {kept}/{len(prev_pages)} previously synced pages reached; refusing to write.")
            return 1

    # --- Resolve any rare cross-domain route collisions ---
    xianmi_routes = {r.route for r in records_by_url.values() if r.site == "xianmi"}
    for rec in records_by_url.values():
        if rec.site == "famen" and rec.route in xianmi_routes:
            rec.route = f"famen/{rec.route}" if rec.route else "famen"

    # --- Detect & strip site-wide decorative footer images (e.g. motto strip appearing on >=35% pages) ---
    img_freq = Counter(img for rec in records_by_url.values() for img in set(rec.images))
    decorative_imgs: Set[str] = set()
    if len(records_by_url) >= 8:
        threshold = max(4, int(0.35 * len(records_by_url)))
        decorative_imgs = {img for img, cnt in img_freq.items() if cnt >= threshold}
        if decorative_imgs:
            print(f"Detected decorative repeated images (stripped as footer/banner): {decorative_imgs}")
            for rec in records_by_url.values():
                for d_img in decorative_imgs:
                    # Remove standalone trailing decorative image lines
                    rec.markdown = re.sub(
                        rf"\n*!\[[^\]]*\]\({re.escape(d_img)}\)\n*",
                        "\n\n",
                        rec.markdown,
                    ).strip()
                rec.images = [i for i in rec.images if i not in decorative_imgs]
                rec.slot_images = [None if p in decorative_imgs else p for p in rec.slot_images]

    # Assign real covers (skipping images reused across >=3 pages)
    real_img_freq = Counter(img for rec in records_by_url.values() for img in set(rec.images))
    for rec in records_by_url.values():
        rec.cover = next((i for i in rec.images if real_img_freq[i] < 3), None)

    # --- Determine editorial ordering from nav tree + parent page link order ---
    order_rank: Dict[str, int] = {}
    rank_counter = 0

    def walk_nav(nodes: List[dict]) -> None:
        nonlocal rank_counter
        for n in nodes:
            if n["route"] not in order_rank:
                order_rank[n["route"]] = rank_counter
                rank_counter += 1
            if "children" in n:
                walk_nav(n["children"])

    walk_nav(nav_tree)
    walk_nav(famen_nav_tree)

    # Also record child link ordering from parent pages (e.g., chapters listed on a book page)
    child_rank_by_parent: Dict[str, Dict[str, int]] = {}
    url_to_rec = records_by_url
    for rec in records_by_url.values():
        sub_map: Dict[str, int] = {}
        for idx, target_u in enumerate(rec.body_links):
            target_rec = url_to_rec.get(target_u)
            if target_rec and target_rec.route not in sub_map:
                sub_map[target_rec.route] = idx
        child_rank_by_parent[rec.route] = sub_map

    # Group by parent route to assign clean sibling order
    by_parent: Dict[str, List[PageRecord]] = {}
    for rec in records_by_url.values():
        parent_route = "/".join(rec.route.split("/")[:-1]) if "/" in rec.route else ""
        if rec.route == "":
            parent_route = ""
        by_parent.setdefault(parent_route, []).append(rec)

    cn_num = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}

    def sort_key(parent_route: str, r: PageRecord) -> Tuple[int, int, int, str]:
        p_rank = child_rank_by_parent.get(parent_route, {}).get(r.route, 99999)
        n_rank = order_rank.get(r.route, 99999)
        # Fallback numeric prefix from title/slug (e.g. 01-, 一、, 甲一)
        m_num = re.match(r"^(\d+)", r.route.split("/")[-1])
        m_cn = re.match(r"^([一二三四五六七八九十])", r.title)
        num_hint = int(m_num.group(1)) if m_num else (cn_num.get(m_cn.group(1), 999) if m_cn else 999)
        return (min(n_rank, p_rank), n_rank, num_hint, r.route)

    for parent_route, siblings in by_parent.items():
        siblings.sort(key=lambda r: sort_key(parent_route, r))
        for idx, rec in enumerate(siblings, start=1):
            rec.order = idx

    # --- Rewrite internal links to semantic mirror routes ---
    url_to_local_href: Dict[str, str] = {
        rec.url: route_to_href(rec.route) for rec in records_by_url.values()
    }
    for rec in records_by_url.values():
        md = rec.markdown
        for src_u, local_href in url_to_local_href.items():
            md = md.replace(f"]({src_u})", f"]({local_href})")
            md = md.replace(f"]({src_u} ", f"]({local_href} ")
        rec.markdown = md
        rec.content_hash = sha256_text(f"{rec.route}\n{rec.title}\n{rec.order}\n{md}")

    # --- Write pages ---
    pages_manifest: Dict[str, dict] = {}
    written_pages = 0
    live_files: Set[str] = set()

    if not args.dry_run:
        PAGES_DIR.mkdir(parents=True, exist_ok=True)

    for rec in sorted(records_by_url.values(), key=lambda r: (r.route.count("/"), r.order, r.route)):
        page_id = f"{rec.site}-{short_hash(rec.route or 'index', 10)}"
        filename = f"{page_id}.md"
        live_files.add(filename)

        parts = rec.route.split("/") if rec.route else []
        section = parts[0] if parts else "首页"
        parent_route = "/".join(parts[:-1]) if len(parts) > 1 else ""
        summary = extract_summary(rec.markdown)
        md_content = build_frontmatter(rec, parent_route, section, summary) + "\n" + rec.markdown + "\n"

        out = PAGES_DIR / filename
        if args.dry_run or not out.exists() or out.read_text(encoding="utf-8") != md_content:
            state.changed = True
            written_pages += 1
            if not args.dry_run:
                out.write_text(md_content, encoding="utf-8")

        pages_manifest[rec.url] = {
            "file": filename,
            "route": rec.route,
            "title": rec.title,
            "hash": rec.content_hash,
            "structureHash": rec.structure_hash,
            "slotImages": rec.slot_images,
        }

    # --- Preserve previously synced pages that transiently failed this run ---
    failed_urls = set(errors)
    preserved_imgs: Set[str] = set()
    for err_u in failed_urls:
        prev = prev_pages.get(err_u)
        if not prev or not prev.get("file"):
            continue
        prev_file = PAGES_DIR / prev["file"]
        if prev_file.exists():
            live_files.add(prev["file"])
            pages_manifest[err_u] = prev
            text = prev_file.read_text(encoding="utf-8", errors="ignore")
            for m in re.findall(r"/images/([A-Za-z0-9._-]+)", text):
                preserved_imgs.add(m)

    # --- Cleanup stale pages/legacy directories ---
    if not args.dry_run:
        # Remove legacy books/chapters dirs from the old Muse AI layout
        for legacy in (LEGACY_BOOKS_DIR, LEGACY_CHAPTERS_DIR, PUBLIC_BOOKS_DIR):
            if legacy.exists():
                shutil.rmtree(legacy)
                state.changed = True
                print(f"  [CLEAN] removed legacy directory {legacy.relative_to(REPO_ROOT)}")

        safe_to_clean = (complete or args.allow_partial) and (
            len(errors) <= max(5, 0.05 * len(visited))
        )
        if safe_to_clean:
            for f in PAGES_DIR.glob("*.md"):
                if f.name not in live_files:
                    f.unlink()
                    state.changed = True
                    print(f"  [CLEAN] removed stale page {f.name}")

            if PUBLIC_IMAGES_DIR.exists():
                referenced_names = {
                    Path(unquote(img)).name
                    for rec in records_by_url.values()
                    for img in rec.images
                } | preserved_imgs
                for f in PUBLIC_IMAGES_DIR.iterdir():
                    if f.is_file() and f.name not in referenced_names:
                        f.unlink()
                        state.changed = True

        # Save nav.json only if changed
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        if nav_tree:
            nav_path = DATA_DIR / "nav.json"
            new_nav = json.dumps(nav_tree, ensure_ascii=False, indent=2) + "\n"
            if not nav_path.exists() or nav_path.read_text(encoding="utf-8") != new_nav:
                nav_path.write_text(new_nav, encoding="utf-8")
                state.changed = True

        # Save manifest (pages + cached Drive folder listings — never ephemeral image URLs)
        manifest_payload: Dict[str, dict] = {"pages": pages_manifest}
        if state.drive_folders:
            manifest_payload["driveFolders"] = state.drive_folders
        if save_manifest(manifest_payload):
            state.changed = True

        # Only touch sync.json timestamp when real content/nav/images changed,
        # preventing empty scheduled commits in GitHub Actions.
        sync_meta_path = DATA_DIR / "sync.json"
        if state.changed or not sync_meta_path.exists():
            sync_meta_path.write_text(
                json.dumps(
                    {
                        "syncedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
                        "pages": len(records_by_url),
                        "complete": complete,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

    print(f"Done. Pages={len(records_by_url)} (updated={written_pages}), Changed={state.changed}")
    return 0


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Sync xianmixuezi.com into this Astro mirror")
    p.add_argument("--include-famen", action="store_true", help="Also crawl famen.xianmixuezi.com")
    p.add_argument("--max-pages", type=int, default=0, help="Limit pages crawled (0 = unlimited)")
    p.add_argument("--workers", type=int, default=4, help="Concurrent HTTP workers (1-8)")
    p.add_argument("--delay-min", type=float, default=0.2, help="Min polite delay per worker (s)")
    p.add_argument("--delay-max", type=float, default=0.5, help="Max polite delay per worker (s)")
    p.add_argument("--no-images", action="store_true", help="Skip downloading images")
    p.add_argument("--refresh-images", action="store_true", help="Force re-downloading images even if page structure is unchanged")
    p.add_argument("--dry-run", action="store_true", help="Crawl & report without writing files")
    p.add_argument("--allow-partial", action="store_true", help="Allow writing a limited seed crawl")
    return p.parse_args()


if __name__ == "__main__":
    raise SystemExit(crawl_and_sync(parse_args()))
