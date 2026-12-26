#!/usr/bin/env python3
"""
Incremental BFS mirror/sync for xianmixuezi.com (and optionally famen.xianmixuezi.com)
into this repository's Astro Content Layer format:
  - src/content/books/<bookId>.json
  - src/content/chapters/<bookId>/001.md, 002.md, ...
  - public/images/<file> (shared across books, deduplicated)
  - scripts/.sync_manifest.json (SHA-256 incremental hash manifest)

Dependencies:
  pip install httpx beautifulsoup4 markdownify pillow
"""

from __future__ import annotations

import argparse
import copy
import os
import shutil
import hashlib
import io
import json
import mimetypes
import random
import re
import time
from collections import deque
from dataclasses import dataclass, field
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

# ---------------------------------------------------------------------------
# Paths & Constants (matches zhibei-wenku/src/content.config.ts)
# ---------------------------------------------------------------------------
REPO_ROOT = Path(__file__).resolve().parent.parent
BOOKS_DIR = REPO_ROOT / "src" / "content" / "books"
CHAPTERS_DIR = REPO_ROOT / "src" / "content" / "chapters"
PUBLIC_BOOKS_DIR = REPO_ROOT / "public" / "books"  # legacy per-book dirs (cleanup only)
PUBLIC_IMAGES_DIR = REPO_ROOT / "public" / "images"  # shared, deduplicated by URL hash
MANIFEST_PATH = Path(__file__).resolve().parent / ".sync_manifest.json"

VALID_CATEGORIES = ("著作", "讲记", "译作", "演讲")
DEFAULT_START_URLS = ["https://www.xianmixuezi.com/"]
FAMEN_START_URL = "https://famen.xianmixuezi.com/"

ALLOWED_HOSTS_BASE = {"www.xianmixuezi.com", "xianmixuezi.com"}
FAMEN_HOSTS = {"famen.xianmixuezi.com"}

BOILERPLATE_LINES = {
    "Search this site",
    "Embedded Files",
    "Skip to main content",
    "Skip to navigation",
    "Google Sites",
    "Report abuse",
    "Page updated",
    "More",
}

USER_AGENT = "Mozilla/5.0 (compatible; xianmixuezi-mirror-sync/1.0)"
MAX_IMAGE_BYTES = 15 * 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}

# Map top-level URL path keywords to valid BOOK_CATEGORIES in src/utils/content.ts
CATEGORY_KEYWORDS: List[Tuple[Tuple[str, ...], str]] = [
    (("译传", "佛经", "论"), "译作"),
    (("开示", "讲记", "引导", "言教", "演讲"), "讲记"),
    (("著作", "修心", "文库", "宝库", "源流", "法门", "传记", "祈祷"), "著作"),
]

# Skip binary/non-HTML links during BFS
SKIP_EXTENSIONS = (
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
    ".zip", ".rar", ".7z", ".mp3", ".mp4", ".m4a", ".wav", ".epub", ".mobi",
)


def short_hash(text: str, length: int = 8) -> str:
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


def normalize_url(url: str) -> str:
    url = unwrap_google_redirect(url.strip())
    url, _ = urldefrag(url)
    parsed = urlparse(url)
    # Normalize scheme and strip trailing slash except root
    scheme = "https" if parsed.scheme in ("http", "https") else parsed.scheme
    path = parsed.path or "/"
    if len(path) > 1 and path.endswith("/"):
        path = path[:-1]
    # Keep canonical decoded/encoded form consistent
    path = quote(unquote(path), safe="/-_.~!*'():@&=+$,;")
    drop = {"authuser", "sa", "source", "ust", "usg", "utm_source", "utm_medium", "utm_campaign"}
    qs = sorted((k, v) for k, vals in parse_qs(parsed.query).items() if k not in drop for v in vals)
    query = "&".join(f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in qs)
    return f"{scheme}://{parsed.netloc.lower()}{path}" + (f"?{query}" if query else "")


def map_path_to_book_group(url: str) -> Tuple[str, str, str, str]:
    """
    Map a crawled URL to (book_id, book_title, category, series_name).
    Groups sub-pages sharing the same first 2 path segments into one book
    (matching zhibei-wenku's multi-chapter book model).
    """
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    prefix = "famen" if "famen." in host else "xianmi"

    raw_parts = [unquote(p).strip() for p in parsed.path.split("/") if p.strip()]
    if not raw_parts:
        raw_parts = ["首页"]

    # Determine category strictly within VALID_CATEGORIES
    joined = "/".join(raw_parts)
    category = "著作"
    for keywords, cat in CATEGORY_KEYWORDS:
        if any(k in joined for k in keywords):
            category = cat
            break
    if category not in VALID_CATEGORIES:
        category = "著作"

    # Use up to 2 path segments as the book grouping key
    group_parts = raw_parts[:2] if len(raw_parts) >= 2 else raw_parts[:1]
    group_key = f"{host}/{'/'.join(group_parts)}"
    book_id = f"{prefix}-{short_hash(group_key)}"
    book_title = group_parts[-1]
    series_name = group_parts[0] if len(group_parts) >= 2 else ("修持法门" if prefix == "famen" else "显密学子")
    return book_id, book_title, category, series_name


def safe_filename(raw_url: str, content_type: str = "") -> str:
    """Build a deterministic filename for a downloaded image."""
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
    if not ext:
        ext = ".png"
    return f"img-{short_hash(raw_url, 12)}{ext}"


def optimize_to_webp(data: bytes, ext: str) -> Tuple[bytes, str]:
    """Convert raster images to WebP when smaller (mirrors book-output.mjs)."""
    if not HAS_PILLOW or ext not in (".png", ".jpg", ".jpeg"):
        return data, ext
    try:
        with Image.open(io.BytesIO(data)) as img:
            if max(img.size) > 1600:
                img.thumbnail((1600, 1600))
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA" if "transparency" in img.info else "RGB")
            buf = io.BytesIO()
            img.save(buf, format="WEBP", quality=78, method=4)
            webp_bytes = buf.getvalue()
            if len(webp_bytes) < len(data):
                return webp_bytes, ".webp"
    except Exception:
        pass
    return data, ext


def downgrade_embed(url: str, label: str = "") -> str:
    """Gracefully convert YouTube / Google Docs / Drive embeds to clean Markdown links."""
    url = unwrap_google_redirect(url)
    host = urlparse(url).netloc.lower()
    if "youtube.com" in host or "youtu.be" in host:
        text = label or "观看 YouTube 视频/播放列表"
        return f"\n\n> 🎬 **视频资源**：[{text}]({url})\n\n"
    if "docs.google.com" in host:
        kind = "Google 表单" if "/forms/" in url else "Google 文档"
        text = label or f"查看{kind}"
        return f"\n\n> 📄 **在线文档**：[{text}]({url})\n\n"
    if "drive.google.com" in host:
        text = label or "打开 Google Drive 资源"
        return f"\n\n> 📁 **网盘资料**：[{text}]({url})\n\n"
    text = label or url
    return f"\n\n> 🔗 **外部嵌入**：[{text}]({url})\n\n"


def extract_google_sites_content(soup: BeautifulSoup) -> Tag:
    """
    Google Sites puts the real body inside multiple <section class="yaqOZd"> blocks
    under div[jsname="ZBtY8b"], while div[role="main"] often holds only the first block.
    Collect all content sections into a clean synthetic container.
    """
    wrapper = soup.new_tag("div")
    sections = soup.select("section.yaqOZd")
    if sections:
        for sec in sections:
            # Skip empty decorative spacer sections
            if not sec.get_text(strip=True) and not sec.find(["img", "iframe"]):
                continue
            wrapper.append(copy.deepcopy(sec))
        return wrapper

    # Fallback for non-standard pages
    main = soup.find("div", attrs={"role": "main"}) or soup.find("main") or soup.body
    return main if main else soup


def clean_container(container: Tag, base_url: str) -> None:
    """Strip Google Sites boilerplate, unwrap redirects, and downgrade embeds."""
    for bad in container.select("nav, header, footer, script, style, noscript, svg, button"):
        bad.decompose()

    # Replace iframes (YouTube playlists, Drive previews, Docs embeds)
    for iframe in list(container.find_all("iframe")):
        src = (iframe.get("src") or iframe.get("data-src") or "").strip()
        label = (iframe.get("aria-label") or iframe.get("title") or "").strip()
        if src:
            iframe.replace_with(NavigableString(downgrade_embed(urljoin(base_url, src), label)))
        else:
            iframe.decompose()

    # Handle Google Sites [data-url] embed containers
    for el in list(container.find_all(attrs={"data-url": True})):
        du = (el.get("data-url") or "").strip()
        if du and any(d in du for d in ("youtube.com", "youtu.be", "docs.google.com", "drive.google.com")):
            el.replace_with(NavigableString(downgrade_embed(du, el.get_text(" ", strip=True)[:60])))

    # Rewrite <a> links: unwrap Google redirects & annotate Docs/Drive/YouTube
    for a in container.find_all("a", href=True):
        href = unwrap_google_redirect(a["href"].strip())
        if href.startswith(("javascript:", "mailto:")):
            a.unwrap()
            continue
        full = urljoin(base_url, href)
        if urlparse(full).netloc.lower() in ALLOWED_HOSTS_BASE | FAMEN_HOSTS:
            full = normalize_url(full)
        a["href"] = full
        # Drop raw-URL text inside links (Google Sites card links); the
        # image/label already says where it goes.
        for node in list(a.find_all(string=True)):
            if node.strip().startswith(("http://", "https://")):
                node.extract()
        if not a.get_text(strip=True) and not a.find("img"):
            parts = [unquote(x) for x in urlparse(full).path.split("/") if x]
            a.append(NavigableString(parts[-1] if parts else full))


def clean_markdown(md: str) -> str:
    """Normalize whitespace and remove Google Sites boilerplate lines."""
    lines = []
    for raw in md.splitlines():
        line = raw.rstrip()
        if line.strip() in BOILERPLATE_LINES:
            continue
        lines.append(line)
    text = "\n".join(lines)
    text = re.sub(r"^(#{1,6})\s*<https?://[^>]+#h\.[^>]+>\s*", r"\1 ", text, flags=re.M)
    # Card links: [![](img) <raw url>](dest) -> [![](img)](dest)
    text = re.sub(r"(\[!\[[^\]]*\]\([^)]+\))\s+https?://[^\]\s]+\]", r"\1]", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def extract_page_title(soup: BeautifulSoup, fallback_url: str) -> str:
    h1 = soup.find("h1")
    if h1 and h1.get_text(strip=True):
        return h1.get_text(" ", strip=True)
    if soup.title and soup.title.string:
        return soup.title.string.strip()
    parts = [unquote(p) for p in urlparse(fallback_url).path.split("/") if p]
    return parts[-1] if parts else "首页"


def build_frontmatter(book_id: str, title: str, order: int, source_url: str = "") -> str:
    lines = [
        "---",
        f"book: {json.dumps(book_id, ensure_ascii=False)}",
        f"title: {json.dumps(title, ensure_ascii=False)}",
        f"order: {order}",
    ]
    if source_url:
        lines.append(f"sourceUrl: {json.dumps(source_url, ensure_ascii=False)}")
    lines += ["---", ""]
    return "\n".join(lines)


def extract_summary(md_body: str, max_len: int = 68) -> Optional[str]:
    for line in md_body.splitlines():
        s = line.strip()
        if not s or s.startswith(("#", ">", "!", "-", "*")):
            continue
        plain = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
        plain = re.sub(r"\s+", " ", plain).strip()
        if "http" in plain or "](" in plain:
            continue
        if len(plain) >= 16:
            return f"{plain[:max_len].strip()}…" if len(plain) > max_len else plain
    return None


@dataclass
class PageRecord:
    url: str
    book_id: str
    book_title: str
    category: str
    series_name: str
    title: str
    markdown: str
    content_hash: str
    cover_web_path: Optional[str] = None
    order: int = 0


@dataclass
class SyncState:
    manifest: Dict[str, dict] = field(default_factory=dict)
    downloaded_images: Dict[str, str] = field(default_factory=dict)  # img_url -> web_path
    changed: bool = False


def load_manifest() -> Dict[str, dict]:
    if MANIFEST_PATH.exists():
        try:
            return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"pages": {}, "images": {}}


def save_manifest(manifest: Dict[str, dict]) -> None:
    MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    MANIFEST_PATH.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def download_image(
    client: httpx.Client,
    img_url: str,
    book_id: str,
    state: SyncState,
    dry_run: bool,
) -> Optional[str]:
    cached = state.downloaded_images.get(img_url)
    if cached:
        # Manifest may outlive the file (e.g. partial checkout); only trust it
        # when the local copy is actually present, unless this is a dry run.
        local = REPO_ROOT / "public" / unquote(cached).lstrip("/")
        if dry_run or local.exists():
            return cached

    if urlparse(img_url).scheme not in ("http", "https"):
        return None
    img_dir = PUBLIC_IMAGES_DIR
    try:
        with client.stream("GET", img_url, timeout=20.0) as resp:
            resp.raise_for_status()
            ct = resp.headers.get("content-type", "").split(";")[0].strip().lower()
            if ct not in ALLOWED_IMAGE_TYPES:
                return None
            chunks, total = [], 0
            for chunk in resp.iter_bytes():
                total += len(chunk)
                if total > MAX_IMAGE_BYTES:
                    print(f"  [WARN] image too large, skipped {img_url[:80]}")
                    return None
                chunks.append(chunk)
            content = b"".join(chunks)
        raw_name = safe_filename(img_url, ct)
        ext = Path(raw_name).suffix.lower()
        opt_bytes, opt_ext = optimize_to_webp(content, ext)
        final_name = Path(raw_name).stem + opt_ext
        web_path = f"/images/{quote(final_name)}"

        if not dry_run:
            img_dir.mkdir(parents=True, exist_ok=True)
            out_file = img_dir / final_name
            new_hash = sha256_bytes(opt_bytes)
            if not out_file.exists() or sha256_bytes(out_file.read_bytes()) != new_hash:
                out_file.write_bytes(opt_bytes)
                state.changed = True

        state.downloaded_images[img_url] = web_path
        return web_path
    except Exception as exc:
        print(f"  [WARN] image download failed {img_url[:80]}: {exc}")
        return None


def make_client(headers: dict) -> httpx.Client:
    """httpx's env parsing chokes on bracketed IPv6 NO_PROXY entries in some
    environments; honour an explicit proxy instead of trust_env."""
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or None
    verify = os.environ.get("SSL_CERT_FILE") or True
    return httpx.Client(headers=headers, follow_redirects=True, timeout=25.0,
                        trust_env=False, proxy=proxy, verify=verify)


def crawl_and_sync(args: argparse.Namespace) -> int:
    allowed_hosts = set(ALLOWED_HOSTS_BASE)
    start_urls = list(DEFAULT_START_URLS)
    if args.include_famen:
        allowed_hosts |= FAMEN_HOSTS
        start_urls.append(FAMEN_START_URL)
    start_urls = [normalize_url(u) for u in start_urls]

    if args.max_pages > 0 and not args.dry_run and not args.allow_partial:
        print("ERROR: --max-pages would truncate the crawl; refusing to write a "
              "partial mirror. Use --dry-run, or --allow-partial for seeding.")
        return 2
    manifest = load_manifest()
    prev_pages: Dict[str, dict] = manifest.get("pages", {})
    state = SyncState(manifest=manifest,
                      downloaded_images=dict(manifest.get("images", {})))

    visited: Set[str] = set()
    queued: Set[str] = set(start_urls)
    queue: deque[str] = deque(start_urls)
    books: Dict[str, List[PageRecord]] = {}
    errors: List[str] = []
    ok_pages = 0

    headers = {"User-Agent": USER_AGENT, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.5"}
    with make_client(headers) as client:
        while queue and (args.max_pages <= 0 or len(visited) < args.max_pages):
            url = queue.popleft()
            if url in visited:
                continue
            visited.add(url)
            parsed = urlparse(url)
            if parsed.netloc.lower() not in allowed_hosts:
                continue
            if parsed.path.lower().endswith(SKIP_EXTENSIONS):
                continue

            time.sleep(random.uniform(args.delay_min, args.delay_max))
            print(f"[{len(visited)}] GET {url}")
            try:
                resp = client.get(url)
                if resp.status_code != 200:
                    print(f"  [SKIP] HTTP {resp.status_code}")
                    errors.append(url)
                    continue
                if "text/html" not in resp.headers.get("content-type", ""):
                    continue
            except Exception as exc:
                print(f"  [ERR] {exc}")
                errors.append(url)
                continue
            ok_pages += 1
            soup = BeautifulSoup(resp.text, "html.parser")

            for a in soup.find_all("a", href=True):
                raw_href = unwrap_google_redirect(a["href"].strip())
                if not raw_href or raw_href.startswith(("#", "javascript:", "mailto:")):
                    continue
                if urlparse(raw_href).path.lower().endswith(SKIP_EXTENSIONS):
                    continue
                full = normalize_url(urljoin(url, raw_href))
                fp = urlparse(full)
                if (fp.scheme in ("http", "https")
                        and fp.netloc.lower() in allowed_hosts
                        and full not in visited and full not in queued):
                    queued.add(full)
                    queue.append(full)

            content_node = extract_google_sites_content(soup)
            clean_container(content_node, url)
            book_id, book_title, category, series_name = map_path_to_book_group(url)
            cover_web_path: Optional[str] = None

            for img in list(content_node.find_all("img")):
                src = (img.get("src") or img.get("data-src") or "").strip()
                if not src or src.startswith("data:") or args.no_images:
                    img.decompose()
                    continue
                local_path = download_image(client, urljoin(url, src), book_id, state, args.dry_run)
                if local_path:
                    img["src"] = local_path
                    cover_web_path = cover_web_path or local_path
                else:
                    img.decompose()

            body_md = clean_markdown(html_to_md(str(content_node), heading_style="ATX", bullets="-"))
            if len(body_md) < 10:
                print("  [SKIP] empty/trivial page")
                continue
            page_title = extract_page_title(soup, url)
            books.setdefault(book_id, []).append(PageRecord(
                url=url, book_id=book_id, book_title=book_title, category=category,
                series_name=series_name, title=page_title, markdown=body_md,
                content_hash="", cover_web_path=cover_web_path,
            ))

    truncated = bool(queue) and args.max_pages > 0 and len(visited) >= args.max_pages
    complete = not truncated and not queue
    print(f"\nCrawl: visited={len(visited)} ok={ok_pages} errors={len(errors)} "
          f"queued_left={len(queue)} complete={complete}")

    # --- Safety guards: never let a partial/broken crawl overwrite good data.
    if any(u in errors for u in start_urls) or ok_pages == 0:
        print("ERROR: a start page failed; refusing to write anything.")
        return 1
    if truncated and not args.dry_run and not args.allow_partial:
        print("ERROR: --max-pages truncated the crawl. Refusing to write a partial "
              "mirror (it would shrink books/manifest). Use --dry-run, or "
              "--allow-partial for an intentional seed.")
        return 2
    if complete and prev_pages and not args.allow_partial:
        kept = sum(1 for u in prev_pages if u in visited)
        if kept < 0.9 * len(prev_pages):
            print(f"ERROR: only {kept}/{len(prev_pages)} previously synced pages were "
                  "reached; refusing to write (possible site/blocking change).")
            return 1

    # --- Assign chapter order (section index page first, then by URL), then
    # rewrite internal links to local mirror routes before hashing.
    for records in books.values():
        records.sort(key=lambda r: (len([x for x in urlparse(r.url).path.split("/") if x]), r.url))
        for idx, rec in enumerate(records, start=1):
            rec.order = idx
    route = {rec.url: f"/books/{rec.book_id}/{rec.order}/"
             for records in books.values() for rec in records}
    for records in books.values():
        for rec in records:
            md = rec.markdown
            for src_url, local in route.items():
                md = md.replace(f"]({src_url})", f"]({local})")
                md = md.replace(f"]({src_url} ", f"]({local} ")
            rec.markdown = md
            rec.content_hash = sha256_text(f"{rec.title}\n{md}")

    pages_manifest: Dict[str, dict] = {} if complete else dict(prev_pages)
    written_chapters = written_books = 0
    for book_id, records in sorted(books.items()):
        chapter_dir = CHAPTERS_DIR / book_id
        if not args.dry_run:
            chapter_dir.mkdir(parents=True, exist_ok=True)
            BOOKS_DIR.mkdir(parents=True, exist_ok=True)
        book_cover = next((r.cover_web_path for r in records if r.cover_web_path), None)
        for rec in records:
            file_stem = f"{rec.order:03d}.md"
            md_content = (f"{build_frontmatter(book_id, rec.title, rec.order, rec.url)}"
                          f"\n{rec.markdown}\n")
            out = chapter_dir / file_stem
            # Compare against the actual file, not only the manifest: order or
            # link-rewrite changes must rewrite even if the hash matches.
            if args.dry_run or not out.exists() or out.read_text(encoding="utf-8") != md_content:
                state.changed = True
                written_chapters += 1
                if not args.dry_run:
                    out.write_text(md_content, encoding="utf-8")
            pages_manifest[rec.url] = {
                "bookId": book_id, "chapterFile": file_stem, "order": rec.order,
                "title": rec.title, "hash": rec.content_hash,
            }
        first = records[0]
        book_json: dict = {
            "title": first.book_title, "category": first.category,
            "series": first.series_name, "seriesId": book_id,
            "chapterCount": len(records), "sourceUrl": first.url,
        }
        summary = extract_summary(first.markdown)
        if summary:
            book_json["description"] = summary
        if book_cover:
            book_json["cover"] = book_cover
        book_path = BOOKS_DIR / f"{book_id}.json"
        new_book_text = json.dumps(book_json, ensure_ascii=False, indent=2) + "\n"
        if not book_path.exists() or book_path.read_text(encoding="utf-8") != new_book_text:
            state.changed = True
            written_books += 1
            if not args.dry_run:
                book_path.write_text(new_book_text, encoding="utf-8")

    # --- Remove stale files, only after a complete crawl with few errors.
    if complete and not args.dry_run and len(errors) <= max(2, 0.02 * len(visited)):
        live_books = set(books)
        for book_file in BOOKS_DIR.glob("*.json"):
            if book_file.stem.startswith(("xianmi-", "famen-")) and book_file.stem not in live_books:
                book_file.unlink(); state.changed = True
                print(f"  [CLEAN] removed stale book {book_file.stem}")
        for base in (CHAPTERS_DIR, PUBLIC_BOOKS_DIR):
            if base.exists():
                for child in base.iterdir():
                    if child.is_dir() and child.name.startswith(("xianmi-", "famen-")) \
                            and child.name not in live_books:
                        shutil.rmtree(child); state.changed = True
                        print(f"  [CLEAN] removed stale dir {child}")
        for book_id, records in books.items():
            keep = {f"{r.order:03d}.md" for r in records}
            chapter_dir = CHAPTERS_DIR / book_id
            if chapter_dir.exists():
                for f in chapter_dir.glob("*.md"):
                    if f.name not in keep:
                        f.unlink(); state.changed = True
                        print(f"  [CLEAN] removed stale chapter {f}")

    if complete and not args.dry_run and PUBLIC_IMAGES_DIR.exists():
        referenced = {Path(unquote(pth)).name for pth in state.downloaded_images.values()}
        for f in PUBLIC_IMAGES_DIR.iterdir():
            if f.is_file() and f.name not in referenced:
                f.unlink(); state.changed = True
                print(f"  [CLEAN] removed orphan image {f.name}")

    if not args.dry_run:
        meta_dir = REPO_ROOT / "src" / "data"
        meta_dir.mkdir(parents=True, exist_ok=True)
        from datetime import datetime, timezone
        (meta_dir / "sync.json").write_text(json.dumps({
            "syncedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "books": len(books), "pages": len(pages_manifest),
            "complete": complete,
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        images = state.downloaded_images
        if complete:
            used = {r.cover_web_path for recs in books.values() for r in recs}
            images = {u: pth for u, pth in images.items()
                      if pth in used or any(pth in r.markdown for recs in books.values() for r in recs)}
        save_manifest({"pages": pages_manifest, "images": images})

    print(f"Done. Books={len(books)} (updated={written_books}), "
          f"UpdatedChapters={written_chapters}, Changed={state.changed}")
    return 0


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Sync xianmixuezi.com into this Astro mirror")
    p.add_argument("--include-famen", action="store_true", help="Also crawl famen.xianmixuezi.com")
    p.add_argument("--max-pages", type=int, default=0, help="Limit pages crawled (0 = unlimited)")
    p.add_argument("--delay-min", type=float, default=0.5, help="Min polite delay in seconds")
    p.add_argument("--delay-max", type=float, default=1.0, help="Max polite delay in seconds")
    p.add_argument("--no-images", action="store_true", help="Skip downloading images")
    p.add_argument("--dry-run", action="store_true", help="Crawl & report without writing files")
    p.add_argument("--allow-partial", action="store_true",
                   help="Write even if --max-pages truncated the crawl (seeding only)")
    return p.parse_args()


if __name__ == "__main__":
    raise SystemExit(crawl_and_sync(parse_args()))
