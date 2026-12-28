// Shared Google Drive / Docs URL classifier and proxy URL builder
// used at build time by astro.config.mjs and in unit tests.

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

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

const DOC_DEFAULT_EXPORT_FORMAT = {
  presentation: 'pptx',
  document: 'docx',
  spreadsheets: 'xlsx',
};

function getExt(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.trim().split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot).toLowerCase();
}

export function classifyDriveFilename(filename) {
  const ext = getExt(filename);
  if (!ext) return 'other';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ext === '.pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (DOC_EXTS.has(ext)) return 'doc';
  return 'other';
}

export function parseDriveResourceUrl(rawHref) {
  if (!rawHref || typeof rawHref !== 'string') return null;
  let u;
  try {
    u = new URL(rawHref.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase();
  const pathname = u.pathname || '';

  if (host === 'drive.google.com') {
    const fileMatch = pathname.match(/^\/file\/d\/([A-Za-z0-9_-]{10,120})(?:\/|$)/);
    if (fileMatch && DRIVE_ID_RE.test(fileMatch[1])) {
      return {
        kind: 'file',
        id: fileMatch[1],
        originUrl: u.toString(),
      };
    }

    const folderMatch = pathname.match(
      /^\/(?:drive\/(?:u\/\d+\/)?)?folders\/([A-Za-z0-9_-]{10,120})(?:\/|$)/,
    );
    if (folderMatch && DRIVE_ID_RE.test(folderMatch[1])) {
      return {
        kind: 'folder',
        id: folderMatch[1],
        originUrl: `https://drive.google.com/drive/folders/${folderMatch[1]}`,
      };
    }

    const qId = u.searchParams.get('id') || '';
    if (DRIVE_ID_RE.test(qId)) {
      if (pathname === '/open' || pathname === '/uc') {
        return {
          kind: 'file',
          id: qId,
          originUrl: u.toString(),
        };
      }
      if (pathname === '/embeddedfolderview' || pathname === '/folderview') {
        return {
          kind: 'folder',
          id: qId,
          originUrl: `https://drive.google.com/drive/folders/${qId}`,
        };
      }
    }

    return null;
  }

  if (host === 'docs.google.com') {
    if (pathname.startsWith('/forms/')) return null;
    const docMatch = pathname.match(
      /^\/(document|presentation|spreadsheets)\/d\/([A-Za-z0-9_-]{10,120})(?:\/|$)/,
    );
    if (docMatch && DRIVE_ID_RE.test(docMatch[2])) {
      return {
        kind: 'doc',
        docType: docMatch[1],
        id: docMatch[2],
        originUrl: u.toString(),
      };
    }
  }

  return null;
}

function stripDrivePrefix(text) {
  return String(text || '')
    .replace(/^(?:Drive|Presentation|Document|Spreadsheet),\s*/i, '')
    .trim();
}

export function cleanDriveLabel(rawLabel, titleAttr, parsed) {
  let label = stripDrivePrefix(rawLabel);

  if (parsed?.kind === 'doc' && label.toLowerCase() === 'present' && typeof titleAttr === 'string') {
    const quoted = titleAttr.match(/[“"]([^”"]+)[”"]/);
    if (quoted && quoted[1]) {
      label = stripDrivePrefix(quoted[1]);
    }
  }

  if (parsed?.kind === 'folder' && label === '前往 Google Drive 查看全部资料') {
    return '浏览完整网盘目录';
  }

  if (!label) {
    if (parsed?.kind === 'folder') return '浏览网盘目录';
    if (parsed?.kind === 'doc') return '在线文档';
    return '网盘文件';
  }
  return label;
}

export function buildDriveProxyUrls(parsed, cleanLabel = '') {
  if (!parsed) return null;

  if (parsed.kind === 'folder') {
    return {
      proxyUrl: `/api/drive/folder/${encodeURIComponent(parsed.id)}`,
      downloadUrl: null,
      mediaType: 'folder',
      origFormat: null,
      downloadFilename: null,
    };
  }

  if (parsed.kind === 'doc') {
    const origFormat = DOC_DEFAULT_EXPORT_FORMAT[parsed.docType] || 'pdf';
    const basePath = `/api/drive/doc/${encodeURIComponent(parsed.docType)}/${encodeURIComponent(parsed.id)}`;
    const proxyQs = new URLSearchParams({ format: 'pdf' });
    const dlQs = new URLSearchParams({ format: origFormat, download: '1' });
    if (cleanLabel) {
      proxyQs.set('name', cleanLabel);
      dlQs.set('name', cleanLabel);
    }
    const ext = getExt(cleanLabel);
    const downloadFilename =
      cleanLabel && ext === `.${origFormat}`
        ? cleanLabel
        : `${cleanLabel || parsed.id}.${origFormat}`;
    return {
      proxyUrl: `${basePath}?${proxyQs.toString()}`,
      downloadUrl: `${basePath}?${dlQs.toString()}`,
      mediaType: 'pdf',
      origFormat,
      downloadFilename,
    };
  }

  const basePath = `/api/drive/file/${encodeURIComponent(parsed.id)}`;
  const proxyQs = new URLSearchParams();
  const dlQs = new URLSearchParams({ download: '1' });
  if (cleanLabel) {
    proxyQs.set('name', cleanLabel);
    dlQs.set('name', cleanLabel);
  }
  const proxyQuery = proxyQs.toString();
  return {
    proxyUrl: `${basePath}${proxyQuery ? `?${proxyQuery}` : ''}`,
    downloadUrl: `${basePath}?${dlQs.toString()}`,
    mediaType: classifyDriveFilename(cleanLabel),
    origFormat: null,
    downloadFilename: cleanLabel || parsed.id,
  };
}
