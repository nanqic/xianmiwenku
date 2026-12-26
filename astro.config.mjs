import { defineConfig } from 'astro/config';
import fs from 'node:fs';
import path from 'node:path';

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

function rehypeMirrorEnhance() {
  const { routes: syncedRoutes, byTwoSeg, byLeaf } = loadSyncedRoutes();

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

  const walk = (node) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      walk(child);

      // Style resource-embed blockquotes (> **视频资源**：[...](url)) as cards
      if (child.type === 'element' && child.tagName === 'blockquote') {
        const text = extractText(child).trim();
        const kindMap = [
          ['视频资源', 'video'],
          ['网盘资料', 'drive'],
          ['在线文档', 'doc'],
          ['外部资源', 'link'],
        ];
        const hit = kindMap.find(([prefix]) => text.startsWith(prefix + '：') || text.startsWith(prefix + ':'));
        if (hit) {
          child.properties = child.properties || {};
          const existing = Array.isArray(child.properties.className)
            ? child.properties.className
            : child.properties.className
              ? [child.properties.className]
              : [];
          child.properties.className = [...existing, 'resource-card', `resource-${hit[1]}`];
        }
      }

      if (child.type === 'element' && child.tagName === 'a') {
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
          // External resource links (YouTube / Google Drive / Docs etc.): keep clickable in new tab
          child.properties.target = '_blank';
          child.properties.rel = 'noopener noreferrer';
          const existing = Array.isArray(child.properties.className)
            ? child.properties.className
            : child.properties.className
              ? [child.properties.className]
              : [];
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

  return (tree) => walk(tree);
}

export default defineConfig({
  site: process.env.SITE_URL || undefined,
  output: 'static',
  markdown: {
    rehypePlugins: [rehypeMirrorEnhance],
  },
});
