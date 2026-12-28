// Core Google Drive & Docs reverse-proxy helpers (pure Web Standards APIs).
// Used by Cloudflare Pages Functions under functions/api/drive/* and Node 22 tests.
import {
  BUILD_SECRET,
  ALLOWED_FILE_IDS,
  ALLOWED_FOLDER_IDS,
  ALLOWED_DOC_KEYS,
} from './drive-allowlist.generated.js';

export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

const MAX_TOKEN_TTL_SEC = 7 * 86400;
const DEFAULT_CHILD_TOKEN_TTL_SEC = 86400;
const MAX_REDIRECT_HOPS = 5;
const MAX_ERROR_HTML_BYTES = 512 * 1024;
const GOOGLE_USERCONTENT_RE = /^(?:[a-z0-9-]+\.)*googleusercontent\.com$/i;
const ALLOWED_EXACT_HOSTS = new Set([
  'drive.google.com',
  'drive.usercontent.google.com',
  'docs.google.com',
  'www.googleapis.com',
]);
const BLOCKED_HOTLINK_DESTS = new Set(['audio', 'video', 'empty', 'image']);

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.aac', '.flac', '.opus']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.m4v', '.mov']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const DOC_EXTS = new Set([
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.epub',
  '.txt',
  '.rtf',
  '.zip',
  '.rar',
  '.7z',
  '.wma',
  '.wmv',
  '.csv',
]);

const EXT_MIME_MAP = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg; codecs=opus',
  '.wma': 'audio/x-ms-wma',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.wmv': 'video/x-ms-wmv',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.rtf': 'application/rtf',
  '.epub': 'application/epub+zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
};

const DANGEROUS_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
]);

const INLINE_SAFE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/plain',
]);

const NON_PLAYABLE_MEDIA_MIMES = new Set([
  'audio/x-ms-wma',
  'audio/wma',
  'video/x-ms-wmv',
  'video/wmv',
]);

const textEncoder = new TextEncoder();

export function isValidDriveId(id) {
  return typeof id === 'string' && DRIVE_ID_RE.test(id);
}

export function isAllowedUpstreamHost(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const host = hostname.toLowerCase();
  return ALLOWED_EXACT_HOSTS.has(host) || GOOGLE_USERCONTENT_RE.test(host);
}

export function isBlockedHotlink(request) {
  const site = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase();
  if (site !== 'cross-site') return false;
  const dest = (request.headers.get('Sec-Fetch-Dest') || '').toLowerCase();
  return BLOCKED_HOTLINK_DESTS.has(dest);
}

export function getSigningSecret(env) {
  return env?.DRIVE_PROXY_SECRET || BUILD_SECRET;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function computeHmacBytes(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payload));
  return new Uint8Array(sig);
}

export async function signToken(secret, kind, id, exp) {
  const payload = `${kind}:${id}:${exp}`;
  const sigBytes = await computeHmacBytes(secret, payload);
  return bytesToBase64Url(sigBytes);
}

export async function verifyToken(
  secret,
  kind,
  id,
  sig,
  expStr,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (!secret || typeof sig !== 'string' || !expStr) return false;
  if (!/^\d{1,12}$/.test(String(expStr))) return false;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp)) return false;
  if (exp <= nowSec || exp - nowSec > MAX_TOKEN_TTL_SEC) return false;

  const provided = base64UrlToBytes(sig);
  if (!provided) return false;
  const expected = await computeHmacBytes(secret, `${kind}:${id}:${exp}`);
  return timingSafeEqual(provided, expected);
}

export function isStaticallyAllowed(kind, id) {
  if (kind === 'file') return ALLOWED_FILE_IDS.has(id);
  if (kind === 'folder') return ALLOWED_FOLDER_IDS.has(id);
  if (kind.startsWith('doc:')) return ALLOWED_DOC_KEYS.has(`${kind.slice(4)}:${id}`);
  return false;
}

export async function isAuthorized(env, kind, id, searchParams, nowSec) {
  if (isStaticallyAllowed(kind, id)) return true;
  const sig = searchParams?.get('sig');
  const exp = searchParams?.get('exp');
  return verifyToken(getSigningSecret(env), kind, id, sig, exp, nowSec);
}

function getFileExtension(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot).toLowerCase();
}

function baseMime(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase();
}

export function classifyMediaType(filename, mimeType = '') {
  const ext = getFileExtension(filename);
  if (ext) {
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (VIDEO_EXTS.has(ext)) return 'video';
    if (ext === '.pdf') return 'pdf';
    if (IMAGE_EXTS.has(ext)) return 'image';
    if (DOC_EXTS.has(ext)) return 'doc';
  }
  const mime = baseMime(mimeType);
  if (mime && !NON_PLAYABLE_MEDIA_MIMES.has(mime)) {
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('video/')) return 'video';
    if (mime === 'application/pdf') return 'pdf';
    if (
      mime === 'image/png' ||
      mime === 'image/jpeg' ||
      mime === 'image/webp' ||
      mime === 'image/gif'
    ) {
      return 'image';
    }
    if (
      mime.includes('word') ||
      mime.includes('powerpoint') ||
      mime.includes('presentation') ||
      mime.includes('excel') ||
      mime.includes('spreadsheet') ||
      mime === 'application/epub+zip' ||
      mime === 'text/plain' ||
      mime === 'application/zip'
    ) {
      return 'doc';
    }
  }
  return 'other';
}

export function inferMimeType(filename, upstreamContentType = '') {
  const raw = String(upstreamContentType || '').trim();
  const mime = baseMime(raw);
  const ext = getFileExtension(filename);
  const extMime = ext ? EXT_MIME_MAP[ext] : '';

  if (
    !mime ||
    mime === 'application/octet-stream' ||
    mime === 'binary/octet-stream' ||
    mime === 'audio/mp3'
  ) {
    if (extMime) return extMime;
    if (mime === 'audio/mp3') return 'audio/mpeg';
    return mime || 'application/octet-stream';
  }
  return raw;
}

export function sanitizeFilename(name, fallback = 'file') {
  const cleaned = String(name ?? '')
    .replace(/[\x00-\x1f\x7f/\\"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

export function extractFilenameFromDisposition(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return '';
  const starMatch = headerValue.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/);
  if (starMatch) {
    try {
      return sanitizeFilename(decodeURIComponent(starMatch[1]), '');
    } catch {
      // fall through to filename=
    }
  }
  const quotedMatch = headerValue.match(/filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
  if (quotedMatch) {
    return sanitizeFilename(quotedMatch[1].replace(/\\(.)/g, '$1'), '');
  }
  const bareMatch = headerValue.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch) {
    return sanitizeFilename(bareMatch[1], '');
  }
  return '';
}

export function isDangerousMime(mimeType) {
  return DANGEROUS_MIMES.has(baseMime(mimeType));
}

function isInlineSafeMime(mimeType) {
  const mime = baseMime(mimeType);
  if (!mime || DANGEROUS_MIMES.has(mime) || NON_PLAYABLE_MEDIA_MIMES.has(mime)) return false;
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return true;
  return INLINE_SAFE_MIMES.has(mime);
}

function encodeRfc5987(str) {
  return encodeURIComponent(str).replace(/['()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

export function buildContentDisposition(filename, forceDownload, mimeType) {
  const safe = sanitizeFilename(filename, 'file');
  const disposition =
    forceDownload || isDangerousMime(mimeType) || !isInlineSafeMime(mimeType)
      ? 'attachment'
      : 'inline';
  const ext = getFileExtension(safe);
  const asciiBase = safe
    .replace(/[^\x20-\x7e]+/g, '_')
    .replace(/["\\;]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const asciiFallback = asciiBase && /[A-Za-z0-9]/.test(asciiBase) ? asciiBase : `file${ext}`;
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

export function decodeHtmlEntities(str) {
  return String(str ?? '').replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g,
    (match, ent) => {
      switch (ent) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          if (ent.startsWith('#x') || ent.startsWith('#X')) {
            const code = parseInt(ent.slice(2), 16);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
              ? String.fromCodePoint(code)
              : match;
          }
          if (ent.startsWith('#')) {
            const code = parseInt(ent.slice(1), 10);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
              ? String.fromCodePoint(code)
              : match;
          }
          return match;
      }
    },
  );
}

export async function fetchWithSafeRedirects(
  url,
  headers = {},
  fetchImpl = fetch,
  maxHops = MAX_REDIRECT_HOPS,
) {
  let currentUrl = String(url);
  for (let hop = 0; hop <= maxHops; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error('Invalid upstream URL');
    }
    if (parsed.protocol !== 'https:' || !isAllowedUpstreamHost(parsed.hostname)) {
      throw new Error(`Disallowed upstream host: ${parsed.hostname}`);
    }

    const reqHeaders = new Headers(headers);
    if (!reqHeaders.has('User-Agent')) {
      reqHeaders.set(
        'User-Agent',
        'Mozilla/5.0 (compatible; XianmiwenkuProxy/1.0; +https://xmwk.benlaishi.com)',
      );
    }

    const resp = await fetchImpl(currentUrl, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      cf: { cacheTtl: 0, cacheEverything: false },
    });

    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const location = resp.headers.get('location');
      if (!location) return { response: resp, finalUrl: currentUrl };
      if (hop === maxHops) throw new Error('Too many upstream redirects');
      try {
        await resp.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { response: resp, finalUrl: currentUrl };
  }
  throw new Error('Too many upstream redirects');
}

function getTagAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

export function parseVirusScanConfirmUrl(html, baseUrl) {
  const source = String(html ?? '');
  const formMatches = source.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi);
  for (const m of formMatches) {
    const attrs = m[1];
    const body = m[2];
    const idAttr = getTagAttr(attrs, 'id');
    const actionAttr = getTagAttr(attrs, 'action');
    if (idAttr !== 'download-form' || !actionAttr) continue;

    let actionUrl;
    try {
      actionUrl = new URL(actionAttr, baseUrl);
    } catch {
      return null;
    }
    if (actionUrl.protocol !== 'https:' || !isAllowedUpstreamHost(actionUrl.hostname)) {
      return null;
    }

    for (const inp of body.matchAll(/<input\b([^>]*)\/?>/gi)) {
      const iAttrs = inp[1];
      const type = (getTagAttr(iAttrs, 'type') || '').toLowerCase();
      if (type !== 'hidden') continue;
      const name = getTagAttr(iAttrs, 'name');
      const value = getTagAttr(iAttrs, 'value');
      if (name && value !== null) {
        actionUrl.searchParams.set(name, value);
      }
    }
    return actionUrl.toString();
  }
  return null;
}

export function detectDriveHtmlError(html) {
  const text = String(html ?? '').toLowerCase();
  if (
    text.includes('quota exceeded') ||
    text.includes('too many users') ||
    text.includes('download quota') ||
    text.includes('配额') ||
    text.includes('下载次数已超出')
  ) {
    return {
      status: 503,
      message: 'Google Drive 临时限流（配额超限），请稍后重试或点击原链',
    };
  }
  if (
    text.includes('accounts.google.com') ||
    text.includes('request access') ||
    text.includes('you need access') ||
    text.includes('sign in') ||
    text.includes('需要权限') ||
    text.includes('登录')
  ) {
    return {
      status: 403,
      message: '该文件未公开分享或需要 Google 权限',
    };
  }
  return {
    status: 502,
    message: '上游返回非文件页面，请点击原链查看',
  };
}

function buildRangeHeaders(range, ifRange) {
  const headers = {};
  if (range) headers.Range = range;
  if (ifRange) headers['If-Range'] = ifRange;
  return headers;
}

async function readLimitedText(response, maxBytes = MAX_ERROR_HTML_BYTES) {
  const full = await response.text();
  return full.length > maxBytes ? full.slice(0, maxBytes) : full;
}

export async function fetchDriveFileStream(id, { range, ifRange, env, fetchImpl = fetch } = {}) {
  const forwardHeaders = buildRangeHeaders(range, ifRange);

  if (env?.GOOGLE_DRIVE_API_KEY) {
    const apiUrl =
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}` +
      `?alt=media&supportsAllDrives=true&key=${encodeURIComponent(env.GOOGLE_DRIVE_API_KEY)}`;
    try {
      const { response } = await fetchWithSafeRedirects(apiUrl, forwardHeaders, fetchImpl);
      if (response.status === 200 || response.status === 206 || response.status === 416) {
        return { response };
      }
      await response.body?.cancel().catch(() => {});
    } catch {
      // Fall back to public usercontent endpoint
    }
  }

  const publicUrl =
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  let { response, finalUrl } = await fetchWithSafeRedirects(publicUrl, forwardHeaders, fetchImpl);

  const ct = baseMime(response.headers.get('content-type'));
  if (response.status === 200 && ct === 'text/html') {
    const html = await readLimitedText(response);
    const confirmUrl = parseVirusScanConfirmUrl(html, finalUrl);
    if (confirmUrl) {
      ({ response, finalUrl } = await fetchWithSafeRedirects(
        confirmUrl,
        forwardHeaders,
        fetchImpl,
      ));
      const retryCt = baseMime(response.headers.get('content-type'));
      if (response.status === 200 && retryCt === 'text/html') {
        const retryHtml = await readLimitedText(response);
        return { error: detectDriveHtmlError(retryHtml) };
      }
      return { response };
    }
    return { error: detectDriveHtmlError(html) };
  }

  return { response };
}

function getFileExtensionForMime(mimeType) {
  const mime = baseMime(mimeType);
  for (const [ext, m] of Object.entries(EXT_MIME_MAP)) {
    if (baseMime(m) === mime) return ext;
  }
  return '';
}

export async function buildProxiedFileResponse({
  upstream,
  requestedName = '',
  forceDownload = false,
  isHead = false,
  forcedExt = '',
  cacheControl = 'private, max-age=3600',
}) {
  const dispositionName = extractFilenameFromDisposition(
    upstream.headers.get('content-disposition'),
  );

  let filename = sanitizeFilename(requestedName, '') || dispositionName || 'file';
  if (requestedName && !getFileExtension(filename) && dispositionName) {
    const dispExt = getFileExtension(dispositionName);
    if (dispExt) filename += dispExt;
  }
  if (forcedExt) {
    const normExt = forcedExt.startsWith('.') ? forcedExt.toLowerCase() : `.${forcedExt.toLowerCase()}`;
    const curExt = getFileExtension(filename);
    if (curExt !== normExt) {
      filename = (curExt ? filename.slice(0, -curExt.length) : filename) + normExt;
    }
  }

  const mimeType = inferMimeType(filename, upstream.headers.get('content-type'));
  if (!getFileExtension(filename)) {
    const inferredExt = getFileExtensionForMime(mimeType);
    if (inferredExt) filename += inferredExt;
  }

  const headers = new Headers();
  headers.set('Content-Type', mimeType);
  headers.set('Content-Disposition', buildContentDisposition(filename, forceDownload, mimeType));
  headers.set('Accept-Ranges', 'bytes');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', cacheControl);

  if (isDangerousMime(mimeType)) {
    headers.set('Content-Security-Policy', 'sandbox');
  }

  const etag = upstream.headers.get('etag');
  if (etag) headers.set('ETag', etag);
  const lastModified = upstream.headers.get('last-modified');
  if (lastModified) headers.set('Last-Modified', lastModified);

  if (isHead) {
    const contentRange = upstream.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)\s*$/);
    if (totalMatch) {
      headers.set('Content-Length', totalMatch[1]);
    } else if (upstream.status === 200) {
      const cl = upstream.headers.get('content-length');
      if (cl) headers.set('Content-Length', cl);
    }
    try {
      await upstream.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    return new Response(null, {
      status: upstream.status === 206 ? 200 : upstream.status,
      headers,
    });
  }

  const contentLength = upstream.headers.get('content-length');
  if (contentLength) headers.set('Content-Length', contentLength);
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) headers.set('Content-Range', contentRange);

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export function jsonError(message, status = 500) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

export function parseEmbeddedFolderHtml(html) {
  const source = String(html ?? '');
  const items = [];
  const seen = new Set();

  const anchorRe = /<a\b[^>]*href=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of source.matchAll(anchorRe)) {
    const href = decodeHtmlEntities(m[2]).trim();
    const rawText = m[3].replace(/<[^>]+>/g, ' ');
    const name = decodeHtmlEntities(rawText).replace(/\s+/g, ' ').trim();
    if (!href || !name) continue;

    let item = null;
    const fileMatch = href.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,120})/i);
    const folderMatch = href.match(
      /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?)?folders\/([A-Za-z0-9_-]{10,120})/i,
    );
    const docMatch = href.match(
      /docs\.google\.com\/(document|presentation|spreadsheets)\/d\/([A-Za-z0-9_-]{10,120})/i,
    );

    if (fileMatch) {
      const id = fileMatch[1];
      item = {
        kind: 'file',
        id,
        name,
        mimeType: '',
        originUrl: `https://drive.google.com/file/d/${id}/view`,
      };
    } else if (folderMatch) {
      const id = folderMatch[1];
      item = {
        kind: 'folder',
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        originUrl: `https://drive.google.com/drive/folders/${id}`,
      };
    } else if (docMatch) {
      const docType = docMatch[1].toLowerCase();
      const id = docMatch[2];
      item = {
        kind: 'doc',
        docType,
        id,
        name,
        mimeType: `application/vnd.google-apps.${docType === 'presentation' ? 'presentation' : docType === 'spreadsheets' ? 'spreadsheet' : 'document'}`,
        originUrl: `https://docs.google.com/${docType}/d/${id}/view`,
      };
    }

    if (!item || !isValidDriveId(item.id)) continue;
    const dedupeKey = item.kind === 'doc' ? `doc:${item.docType}:${item.id}` : `${item.kind}:${item.id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    items.push(item);
  }

  return sortFolderItems(items);
}

function sortFolderItems(items) {
  return items.sort((a, b) => {
    const aDir = a.kind === 'folder' ? 0 : 1;
    const bDir = b.kind === 'folder' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

function mapDriveApiFile(entry) {
  if (!entry?.id || !entry?.name || !isValidDriveId(entry.id)) return null;
  const mimeType = String(entry.mimeType || '');
  if (mimeType === 'application/vnd.google-apps.folder') {
    return {
      kind: 'folder',
      id: entry.id,
      name: entry.name,
      mimeType,
      originUrl: `https://drive.google.com/drive/folders/${entry.id}`,
    };
  }
  if (mimeType === 'application/vnd.google-apps.document') {
    return {
      kind: 'doc',
      docType: 'document',
      id: entry.id,
      name: entry.name,
      mimeType,
      originUrl: `https://docs.google.com/document/d/${entry.id}/view`,
    };
  }
  if (mimeType === 'application/vnd.google-apps.presentation') {
    return {
      kind: 'doc',
      docType: 'presentation',
      id: entry.id,
      name: entry.name,
      mimeType,
      originUrl: `https://docs.google.com/presentation/d/${entry.id}/view`,
    };
  }
  if (mimeType === 'application/vnd.google-apps.spreadsheet') {
    return {
      kind: 'doc',
      docType: 'spreadsheets',
      id: entry.id,
      name: entry.name,
      mimeType,
      originUrl: `https://docs.google.com/spreadsheets/d/${entry.id}/view`,
    };
  }
  return {
    kind: 'file',
    id: entry.id,
    name: entry.name,
    mimeType,
    originUrl: `https://drive.google.com/file/d/${entry.id}/view`,
  };
}

async function decorateFolderItems(items, env, nowSec) {
  const secret = getSigningSecret(env);
  const exp = nowSec + DEFAULT_CHILD_TOKEN_TTL_SEC;
  const out = [];

  for (const raw of items) {
    const mediaType =
      raw.kind === 'folder' ? 'folder' : classifyMediaType(raw.name, raw.mimeType);
    const authKind = raw.kind === 'doc' ? `doc:${raw.docType}` : raw.kind;
    const needsSig = !isStaticallyAllowed(authKind, raw.id);
    const sig = needsSig ? await signToken(secret, authKind, raw.id, exp) : null;

    if (raw.kind === 'folder') {
      const qs = new URLSearchParams();
      if (sig) {
        qs.set('sig', sig);
        qs.set('exp', String(exp));
      }
      const q = qs.toString();
      out.push({
        kind: 'folder',
        id: raw.id,
        name: raw.name,
        mediaType: 'folder',
        originUrl: raw.originUrl,
        proxyUrl: `/api/drive/folder/${encodeURIComponent(raw.id)}${q ? `?${q}` : ''}`,
      });
      continue;
    }

    if (raw.kind === 'doc') {
      const basePath = `/api/drive/doc/${encodeURIComponent(raw.docType)}/${encodeURIComponent(raw.id)}`;
      const proxyQs = new URLSearchParams({ name: raw.name, format: 'pdf' });
      const dlQs = new URLSearchParams({ name: raw.name, format: 'pdf', download: '1' });
      if (sig) {
        proxyQs.set('sig', sig);
        proxyQs.set('exp', String(exp));
        dlQs.set('sig', sig);
        dlQs.set('exp', String(exp));
      }
      out.push({
        kind: 'doc',
        docType: raw.docType,
        id: raw.id,
        name: raw.name,
        mediaType: 'pdf',
        originUrl: raw.originUrl,
        proxyUrl: `${basePath}?${proxyQs.toString()}`,
        downloadUrl: `${basePath}?${dlQs.toString()}`,
      });
      continue;
    }

    const basePath = `/api/drive/file/${encodeURIComponent(raw.id)}`;
    const proxyQs = new URLSearchParams({ name: raw.name });
    const dlQs = new URLSearchParams({ name: raw.name, download: '1' });
    if (sig) {
      proxyQs.set('sig', sig);
      proxyQs.set('exp', String(exp));
      dlQs.set('sig', sig);
      dlQs.set('exp', String(exp));
    }
    out.push({
      kind: 'file',
      id: raw.id,
      name: raw.name,
      mediaType,
      originUrl: raw.originUrl,
      proxyUrl: `${basePath}?${proxyQs.toString()}`,
      downloadUrl: `${basePath}?${dlQs.toString()}`,
    });
  }

  return out;
}

export async function fetchDriveFolderItems(
  folderId,
  { env, fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000) } = {},
) {
  let rawItems = null;

  if (env?.GOOGLE_DRIVE_API_KEY) {
    const q = `'${folderId}' in parents and trashed = false`;
    const apiUrl =
      `https://www.googleapis.com/drive/v3/files` +
      `?q=${encodeURIComponent(q)}` +
      `&fields=${encodeURIComponent('files(id,name,mimeType)')}` +
      `&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true` +
      `&key=${encodeURIComponent(env.GOOGLE_DRIVE_API_KEY)}`;
    try {
      const { response } = await fetchWithSafeRedirects(apiUrl, {}, fetchImpl);
      if (response.status === 200) {
        const data = await response.json();
        if (Array.isArray(data?.files)) {
          rawItems = sortFolderItems(data.files.map(mapDriveApiFile).filter(Boolean));
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } catch {
      // Fall back to embeddedfolderview HTML scraping
    }
  }

  if (rawItems === null) {
    const viewUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
    const { response } = await fetchWithSafeRedirects(viewUrl, {}, fetchImpl);
    const ct = baseMime(response.headers.get('content-type'));
    if (response.status !== 200 || ct !== 'text/html') {
      await response.body?.cancel().catch(() => {});
      return {
        error: {
          status: response.status === 403 ? 403 : 502,
          message: '无法读取网盘目录，请稍后重试或点击原链查看',
        },
      };
    }
    const html = await readLimitedText(response, 2 * 1024 * 1024);
    rawItems = parseEmbeddedFolderHtml(html);
  }

  return { items: await decorateFolderItems(rawItems, env, nowSec) };
}
