import { defineConfig } from 'astro/config';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseDriveResourceUrl,
  cleanDriveLabel,
  buildDriveProxyUrls,
} from './src/utils/drive-links.mjs';
import {
  parseYouTubeUrl,
  cleanYouTubeLabel,
  loadYouTubeDriveMap,
  buildYouTubeVideoProxyUrls,
  buildYouTubePlaylistJsonUrl,
} from './src/utils/youtube-links.mjs';

function loadSyncedRoutes() {
  const routes = new Set();
  const byTwoSeg = new Map();
  const byLeaf = new Map();
  const addUnique = (map, key, val) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, val);
    else if (map.get(key) !== val) map.set(key, null); // ambiguous
  };

  const dir = 'src/content/pages';
  if (!fs.existsSync(dir)) return { routes, byTwoSeg, byLeaf };
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.md')) continue;
    const head = fs.readFileSync(path.join(dir, file), 'utf8').slice(0, 1200);
    const m = head.match(/^route:\s*"([^"]*)"/m);
    if (!m) continue;
    const r = m[1];
    routes.add(r);
    const parts = r.split('/').filter(Boolean);
    if (parts.length >= 2) {
      addUnique(byTwoSeg, parts.slice(-2).join('/'), r);
    }
    if (parts.length >= 1) {
      addUnique(byLeaf, parts[parts.length - 1], r);
    }
  }
  return { routes, byTwoSeg, byLeaf };
}

function encodeRoute(route) {
  if (!route) return '/';
  return '/' + route.split('/').map((s) => encodeURIComponent(s)).join('/') + '/';
}

function normalizeMirrorHref(href) {
  try {
    const u = new URL(href);
    let host = u.hostname.toLowerCase();
    let p = decodeURIComponent(u.pathname || '/');
    if (host === 'sites.google.com') {
      if (p === '/view/xianmixuezi-fm' || p.startsWith('/view/xianmixuezi-fm/')) {
        host = 'famen.xianmixuezi.com';
        p = p.slice('/view/xianmixuezi-fm'.length) || '/';
      } else if (p === '/view/xianmixuezi' || p.startsWith('/view/xianmixuezi/')) {
        host = 'www.xianmixuezi.com';
        p = p.slice('/view/xianmixuezi'.length) || '/';
      }
    }
    if (host !== 'www.xianmixuezi.com' && host !== 'xianmixuezi.com' && host !== 'famen.xianmixuezi.com') {
      return null;
    }
    p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    if ((host === 'www.xianmixuezi.com' || host === 'xianmixuezi.com') && (p === '/' || p === '/显密学子首页')) {
      return '';
    }
    if (host === 'famen.xianmixuezi.com' && (p === '/' || p === '/法门类')) {
      return '法门类';
    }
    return p.replace(/^\/+/, '');
  } catch {
    return null;
  }
}

function extractText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value || '';
  if (!node.children) return '';
  return node.children.map(extractText).join('');
}

function getClassList(node) {
  const cls = node?.properties?.className;
  if (Array.isArray(cls)) return cls;
  return cls ? [cls] : [];
}

function hasImgElement(node) {
  if (!node) return false;
  if (node.type === 'element' && node.tagName === 'img') return true;
  return Array.isArray(node.children) && node.children.some(hasImgElement);
}

function hasNestedList(node) {
  if (!Array.isArray(node?.children)) return false;
  return node.children.some(
    (c) =>
      c.type === 'element' && (c.tagName === 'ul' || c.tagName === 'ol' || hasNestedList(c)),
  );
}

function isDriveMediaLink(node) {
  if (node?.type !== 'element' || node.tagName !== 'a') return false;
  const classes = getClassList(node);
  const media = node.properties?.['data-drive-media'];
  return classes.includes('drive-link') && (media === 'audio' || media === 'video');
}

function findDriveMediaLinks(node, out = []) {
  if (!Array.isArray(node?.children)) return out;
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'ul' || child.tagName === 'ol') continue;
    if (isDriveMediaLink(child)) out.push(child);
    else findDriveMediaLinks(child, out);
  }
  return out;
}

function createPlayerBox(mediaLink) {
  const media = mediaLink.properties['data-drive-media'];
  const src = String(mediaLink.properties.href || '');
  const name = String(mediaLink.properties['data-drive-name'] || '');
  const downloadUrl = String(mediaLink.properties['data-drive-download'] || '');
  const ytOrigin = String(mediaLink.properties['data-yt-origin'] || '');
  const playerNode =
    media === 'video'
      ? {
          type: 'element',
          tagName: 'video',
          properties: {
            controls: true,
            preload: 'metadata',
            playsInline: true,
            className: ['drive-video-player'],
            src,
            'data-drive-name': name,
            ...(downloadUrl ? { 'data-drive-download': downloadUrl } : {}),
            ...(ytOrigin ? { 'data-yt-origin': ytOrigin } : {}),
          },
          children: [],
        }
      : {
          type: 'element',
          tagName: 'audio',
          properties: {
            controls: true,
            preload: 'none',
            className: ['drive-audio-player'],
            src,
            'data-drive-name': name,
          },
          children: [],
        };

  return {
    type: 'element',
    tagName: 'div',
    properties: { className: ['drive-player-box'] },
    children: [playerNode],
  };
}

function createInlineActions({
  downloadUrl,
  downloadFilename,
  originUrl,
  originLabel = '原链',
  originTitle = '前往 Google Drive 原链接',
}) {
  const chips = [];
  if (downloadUrl) {
    chips.push({
      type: 'element',
      tagName: 'a',
      properties: {
        className: ['drive-chip'],
        'data-drive-origin-link': 'true',
        href: downloadUrl,
        download: downloadFilename || '',
      },
      children: [{ type: 'text', value: '下载' }],
    });
  }
  chips.push({
    type: 'element',
    tagName: 'a',
    properties: {
      className: ['drive-chip', 'drive-chip-origin'],
      'data-drive-origin-link': 'true',
      href: originUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: originTitle,
    },
    children: [{ type: 'text', value: originLabel }],
  });
  return {
    type: 'element',
    tagName: 'span',
    properties: { className: ['drive-inline-actions'] },
    children: chips,
  };
}

function matchResourceCardKind(blockquoteNode) {
  const text = extractText(blockquoteNode).trim();
  const kindMap = [
    ['视频资源', 'video'],
    ['网盘资料', 'drive'],
    ['在线文档', 'doc'],
    ['外部资源', 'link'],
  ];
  return kindMap.find(([prefix]) => text.startsWith(prefix + '：') || text.startsWith(prefix + ':'));
}

function rehypeMirrorEnhance() {
  const { routes: syncedRoutes, byTwoSeg, byLeaf } = loadSyncedRoutes();
  const ytMap = loadYouTubeDriveMap();

  const resolveSyncedRoute = (mirrorRoute) => {
    if (syncedRoutes.has(mirrorRoute)) return mirrorRoute;
    const parts = mirrorRoute.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const hit2 = byTwoSeg.get(parts.slice(-2).join('/'));
      if (hit2) return hit2;
    }
    if (parts.length >= 1) {
      const hit1 = byLeaf.get(parts[parts.length - 1]);
      if (hit1) return hit1;
    }
    return null;
  };

  const walk = (node, insideResourceCard = false) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      const resourceHit =
        child.type === 'element' && child.tagName === 'blockquote'
          ? matchResourceCardKind(child)
          : null;

      walk(child, insideResourceCard || Boolean(resourceHit));

      // Style resource-embed blockquotes (> **视频资源**：[...](url)) as cards
      if (resourceHit) {
        child.properties = child.properties || {};
        const existing = getClassList(child);
        child.properties.className = [...existing, 'resource-card', `resource-${resourceHit[1]}`];

        // Attach inline player directly inside <blockquote> (never inside <p>)
        if (resourceHit[1] === 'drive' || resourceHit[1] === 'video') {
          const directP = child.children?.find((c) => c.type === 'element' && c.tagName === 'p');
          if (directP) {
            const mediaLinks = findDriveMediaLinks(directP);
            if (mediaLinks.length === 1) {
              child.children.push(createPlayerBox(mediaLinks[0]));
            }
          }
        }
      }

      // Attach inline player directly inside <li> when it holds a single audio/video link
      if (child.type === 'element' && child.tagName === 'li' && !hasNestedList(child)) {
        const mediaLinks = findDriveMediaLinks(child);
        if (mediaLinks.length === 1) {
          child.children.push(createPlayerBox(mediaLinks[0]));
        }
      }

      // Convert standalone audio/video <p> links (e.g. open?id= MP3 lines) into valid block cards
      if (child.type === 'element' && child.tagName === 'p' && !insideResourceCard) {
        const meaningful = (child.children || []).filter(
          (c) => !(c.type === 'text' && !String(c.value || '').trim()),
        );
        const mediaLinks = meaningful.filter(isDriveMediaLink);
        const onlyMediaAndActions = meaningful.every(
          (c) =>
            isDriveMediaLink(c) ||
            (c.type === 'element' &&
              c.tagName === 'span' &&
              getClassList(c).includes('drive-inline-actions')),
        );
        if (mediaLinks.length === 1 && onlyMediaAndActions) {
          return [
            {
              type: 'element',
              tagName: 'div',
              properties: { className: ['drive-media-card'] },
              children: [
                {
                  type: 'element',
                  tagName: 'div',
                  properties: { className: ['drive-media-head'] },
                  children: child.children,
                },
                createPlayerBox(mediaLinks[0]),
              ],
            },
          ];
        }
      }

      if (child.type === 'element' && child.tagName === 'a') {
        // Never double-process generated download/origin fallback chips
        if (child.properties?.['data-drive-origin-link']) {
          return [child];
        }

        const rawHref = String(child.properties?.href || '').trim();
        const sanitized = rawHref.replace(/[\x00-\x20\x7f]+/g, '');
        const isSafeRelative =
          (sanitized.startsWith('/') && !sanitized.startsWith('//')) || sanitized.startsWith('#');
        const isHttp = /^https?:\/\//i.test(sanitized);

        // Defense in depth: unwrap any dangerous scheme (javascript:, data:, vbscript:, etc.)
        if (!isSafeRelative && !isHttp) {
          return child.children?.length ? child.children : [];
        }

        if (isHttp) {
          const href = rawHref;
          const mirrorRoute = normalizeMirrorHref(href);
          if (mirrorRoute !== null) {
            const resolved = resolveSyncedRoute(mirrorRoute);
            if (resolved !== null) {
              child.properties.href = encodeRoute(resolved);
              return [child];
            }
            // Internal page not yet included in partial seed sync: show as plain subtle label
            return [
              {
                type: 'element',
                tagName: 'span',
                properties: {
                  className: ['unsynced-ref'],
                  title: '该篇目将在全量同步后开放',
                },
                children: child.children?.length
                  ? child.children
                  : [{ type: 'text', value: mirrorRoute.split('/').pop() || '相关篇目' }],
              },
            ];
          }

          // Rewrite Google Drive & Docs/Slides/Sheets links to same-origin Pages Functions proxy
          const parsedDrive = parseDriveResourceUrl(href);
          if (parsedDrive) {
            const rawLabel = extractText(child);
            const titleAttr = String(child.properties?.title || '');
            const cleanLabel = cleanDriveLabel(rawLabel, titleAttr, parsedDrive);
            const urls = buildDriveProxyUrls(parsedDrive, cleanLabel);

            if (hasImgElement(child) && !rawLabel.trim()) {
              child.properties.href = urls.mediaType === 'doc' ? urls.downloadUrl : urls.proxyUrl;
              child.properties.target = '_blank';
              child.properties.rel = 'noopener noreferrer';
              return [child];
            }

            if (parsedDrive.kind === 'folder') {
              const toggleBtn = {
                type: 'element',
                tagName: 'button',
                properties: {
                  type: 'button',
                  className: ['drive-folder-toggle'],
                  'data-drive-folder': parsedDrive.id,
                  'data-drive-name': cleanLabel,
                  'data-drive-origin': parsedDrive.originUrl,
                  'aria-expanded': 'false',
                },
                children: [
                  {
                    type: 'element',
                    tagName: 'span',
                    properties: { className: ['drive-folder-caret'], 'aria-hidden': 'true' },
                    children: [{ type: 'text', value: '▸' }],
                  },
                  {
                    type: 'element',
                    tagName: 'span',
                    properties: { className: ['drive-folder-label'] },
                    children: [{ type: 'text', value: cleanLabel }],
                  },
                  {
                    type: 'element',
                    tagName: 'span',
                    properties: { className: ['drive-folder-badge'] },
                    children: [{ type: 'text', value: '展开目录' }],
                  },
                ],
              };
              return [toggleBtn, createInlineActions({ originUrl: parsedDrive.originUrl })];
            }

            if (child.children?.length && child.children.every((c) => c.type === 'text')) {
              child.children = [{ type: 'text', value: cleanLabel }];
            }
            child.properties.href = urls.mediaType === 'doc' ? urls.downloadUrl : urls.proxyUrl;
            child.properties.target = '_blank';
            child.properties.rel = 'noopener noreferrer';
            const existing = getClassList(child);
            child.properties.className = [
              ...existing.filter((c) => c !== 'drive-link'),
              'drive-link',
              `drive-link-${urls.mediaType}`,
            ];
            child.properties['data-drive-kind'] = parsedDrive.kind;
            child.properties['data-drive-id'] = parsedDrive.id;
            child.properties['data-drive-media'] = urls.mediaType;
            child.properties['data-drive-name'] = cleanLabel;
            if (urls.downloadUrl) {
              child.properties['data-drive-download'] = urls.downloadUrl;
            }

            return [
              child,
              createInlineActions({
                downloadUrl: urls.downloadUrl,
                downloadFilename: urls.downloadFilename,
                originUrl: parsedDrive.originUrl,
              }),
            ];
          }

          // Rewrite archived YouTube videos & playlists to same-origin Drive proxy; keep YouTube as new-tab fallback
          const parsedYt = parseYouTubeUrl(href);
          if (parsedYt) {
            const rawLabel = extractText(child);
            if (!(hasImgElement(child) && !rawLabel.trim())) {
              if (parsedYt.kind === 'playlist' && ytMap.playlists?.[parsedYt.id]) {
                const pl = ytMap.playlists[parsedYt.id];
                const items = Array.isArray(pl.items) ? pl.items : [];
                if (items.length > 0) {
                  const cleanLabel = cleanYouTubeLabel(rawLabel, pl.title);
                  const countStr = String(items.length);
                  const toggleBtn = {
                    type: 'element',
                    tagName: 'button',
                    properties: {
                      type: 'button',
                      className: ['drive-folder-toggle', 'yt-playlist-toggle'],
                      'data-yt-playlist': parsedYt.id,
                      'data-yt-playlist-url': buildYouTubePlaylistJsonUrl(parsedYt.id),
                      'data-yt-count': countStr,
                      'data-drive-name': cleanLabel,
                      'data-drive-origin': parsedYt.originUrl,
                      'aria-expanded': 'false',
                    },
                    children: [
                      {
                        type: 'element',
                        tagName: 'span',
                        properties: { className: ['drive-folder-caret'], 'aria-hidden': 'true' },
                        children: [{ type: 'text', value: '▸' }],
                      },
                      {
                        type: 'element',
                        tagName: 'span',
                        properties: { className: ['drive-folder-label'] },
                        children: [{ type: 'text', value: cleanLabel }],
                      },
                      {
                        type: 'element',
                        tagName: 'span',
                        properties: { className: ['drive-folder-badge'] },
                        children: [{ type: 'text', value: `展开选集（${countStr} 集）` }],
                      },
                    ],
                  };
                  return [
                    toggleBtn,
                    createInlineActions({
                      originUrl: parsedYt.originUrl,
                      originLabel: 'YouTube 备用',
                      originTitle: '在新窗口打开 YouTube 备用链接',
                    }),
                  ];
                }
              }

              const videoKey = parsedYt.kind === 'video' ? parsedYt.id : parsedYt.videoId;
              const videoEntry = videoKey ? ytMap.videos?.[videoKey] : null;
              if (videoEntry) {
                const cleanLabel = cleanYouTubeLabel(rawLabel, videoEntry.title);
                const urls = buildYouTubeVideoProxyUrls(videoEntry);
                if (child.children?.length && child.children.every((c) => c.type === 'text')) {
                  child.children = [{ type: 'text', value: cleanLabel }];
                }
                child.properties.href = urls.proxyUrl;
                child.properties.target = '_blank';
                child.properties.rel = 'noopener noreferrer';
                const existing = getClassList(child);
                child.properties.className = [
                  ...existing.filter((c) => c !== 'drive-link'),
                  'drive-link',
                  'drive-link-video',
                  'yt-archive-link',
                ];
                child.properties['data-drive-kind'] = 'file';
                child.properties['data-drive-id'] = videoEntry.fileId;
                child.properties['data-drive-media'] = 'video';
                child.properties['data-drive-name'] = videoEntry.filename;
                child.properties['data-drive-download'] = urls.downloadUrl;
                child.properties['data-yt-origin'] = parsedYt.originUrl;

                return [
                  child,
                  createInlineActions({
                    downloadUrl: urls.downloadUrl,
                    downloadFilename: urls.downloadFilename,
                    originUrl: parsedYt.originUrl,
                    originLabel: 'YouTube 备用',
                    originTitle: '在新窗口打开 YouTube 备用链接',
                  }),
                ];
              }
            }
          }

          // External resource links (unarchived YouTube / Google Forms / other sites): keep clickable in new tab
          child.properties.target = '_blank';
          child.properties.rel = 'noopener noreferrer';
          const existing = getClassList(child);
          if (!existing.includes('ext-link')) {
            child.properties.className = [...existing, 'ext-link'];
          }
          return [child];
        }
      }

      // Never hotlink external images (blocked in mainland China)
      if (child.type === 'element' && child.tagName === 'img') {
        const src = String(child.properties?.src || '');
        if (/^https?:\/\//i.test(src)) return [];
        child.properties.loading = 'lazy';
        child.properties.decoding = 'async';
      }

      return [child];
    });
  };

  return (tree) => walk(tree, false);
}

export default defineConfig({
  site: process.env.SITE_URL || undefined,
  output: 'static',
  markdown: {
    rehypePlugins: [rehypeMirrorEnhance],
  },
});
