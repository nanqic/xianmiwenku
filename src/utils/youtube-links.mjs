// Shared YouTube URL classifier, mapping loader, and Drive-proxy URL builder
// used at build time by astro.config.mjs, playlist JSON endpoint, and unit tests.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_YOUTUBE_DRIVE_MAP_PATH = path.join(ROOT, 'src/data/youtube-drive-map.json');

const YT_ID_RE = /^[A-Za-z0-9_-]{6,120}$/;
const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'www.youtu.be',
]);

const GENERIC_YT_LABELS = new Set([
  '',
  '前往 youtube 观看视频',
  '观看视频',
  '视频',
  'youtube',
  'youtube播放列表',
  'youtube 播放列表',
  'youtube 视频',
  'youtube 视频播放列表',
  'youtube 视频资源',
  'link',
]);

export function parseYouTubeUrl(rawHref) {
  if (!rawHref || typeof rawHref !== 'string') return null;
  let u;
  try {
    u = new URL(rawHref.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase();
  if (!YT_HOSTS.has(host)) return null;

  const listId = (u.searchParams.get('list') || '').trim();
  let videoId = '';

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = (u.pathname.replace(/^\/+/, '').split('/', 1)[0] || '').trim();
  } else {
    videoId = (u.searchParams.get('v') || '').trim();
    if (!videoId) {
      const m = u.pathname.match(/^\/(?:embed|shorts|live)\/([^/?#]+)/i);
      if (m) videoId = m[1].trim();
    }
  }

  const validList = listId && YT_ID_RE.test(listId) ? listId : null;
  const validVideo = videoId && YT_ID_RE.test(videoId) ? videoId : null;

  if (validList) {
    return {
      kind: 'playlist',
      id: validList,
      videoId: validVideo,
      originUrl: u.toString(),
    };
  }

  if (validVideo) {
    return {
      kind: 'video',
      id: validVideo,
      originUrl: u.toString(),
    };
  }

  return null;
}

export function isGenericYouTubeLabel(label) {
  const norm = String(label ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return GENERIC_YT_LABELS.has(norm);
}

export function cleanYouTubeLabel(rawLabel, fallbackTitle = '') {
  const stripped = String(rawLabel ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:YouTube\s+(?:Playlist|Video),?\s*|YouTube[：:]\s*)/i, '')
    .trim();

  if (isGenericYouTubeLabel(stripped)) {
    return String(fallbackTitle || '').trim() || '视频';
  }
  return stripped || String(fallbackTitle || '').trim() || '视频';
}

export function loadYouTubeDriveMap(mapPath = DEFAULT_YOUTUBE_DRIVE_MAP_PATH) {
  if (!fs.existsSync(mapPath)) {
    return { videos: {}, playlists: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  return {
    ...parsed,
    videos: parsed?.videos && typeof parsed.videos === 'object' ? parsed.videos : {},
    playlists: parsed?.playlists && typeof parsed.playlists === 'object' ? parsed.playlists : {},
  };
}

export function buildYouTubeVideoProxyUrls(entry) {
  const fileId = String(entry?.fileId || '');
  const filename = String(entry?.filename || `${fileId}.mp4`);
  const basePath = `/api/drive/file/${encodeURIComponent(fileId)}`;
  const proxyQs = new URLSearchParams({ name: filename });
  const dlQs = new URLSearchParams({ name: filename, download: '1' });
  return {
    proxyUrl: `${basePath}?${proxyQs.toString()}`,
    downloadUrl: `${basePath}?${dlQs.toString()}`,
    downloadFilename: filename,
  };
}

export function buildYouTubePlaylistJsonUrl(listId) {
  return `/data/yt-playlists/${encodeURIComponent(String(listId || ''))}.json`;
}
