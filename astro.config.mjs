import { defineConfig } from 'astro/config';
import fs from 'node:fs';
import path from 'node:path';

// Map original-site URLs to mirror routes, built from synced content.
// Any link that cannot be mapped stays on this site (search fallback),
// and links to other external sites are unwrapped to plain text.
// The only outbound links on the site are the per-article 原文链接.
function buildSourceMap() {
  const map = new Map();
  const norm = (u) => {
    try {
      const url = new URL(u);
      return url.hostname + decodeURIComponent(url.pathname).replace(/\/+$/, '');
    } catch {
      return null;
    }
  };
  const booksDir = 'src/content/books';
  if (fs.existsSync(booksDir)) {
    for (const file of fs.readdirSync(booksDir)) {
      if (!file.endsWith('.json')) continue;
      const book = JSON.parse(fs.readFileSync(path.join(booksDir, file), 'utf8'));
      const id = file.replace(/\.json$/, '');
      if (book.sourceUrl) map.set(norm(book.sourceUrl), `/books/${id}/`);
      if (book.title) map.set('title:' + book.title.replace(/[、，,.\s]/g, ''), `/books/${id}/`);
    }
  }
  const chaptersDir = 'src/content/chapters';
  if (fs.existsSync(chaptersDir)) {
    for (const bookId of fs.readdirSync(chaptersDir)) {
      const dir = path.join(chaptersDir, bookId);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.md')) continue;
        const head = fs.readFileSync(path.join(dir, file), 'utf8').slice(0, 2000);
        const source = head.match(/^sourceUrl:\s*"?([^"\n]+)"?/m)?.[1];
        const order = head.match(/^order:\s*(\d+)/m)?.[1];
        if (source && order) map.set(norm(source), `/books/${bookId}/${order}/`);
        const title = head.match(/^title:\s*"?([^"\n]+)"?/m)?.[1];
        if (title && order) map.set('title:' + title.replace(/[、，,.\s]/g, ''), `/books/${bookId}/${order}/`);
      }
    }
  }
  return { map, norm };
}

function rehypeInternalLinks() {
  const { map, norm } = buildSourceMap();
  const walk = (node) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      walk(child);
      if (child.type === 'text') {
        child.value = child.value.replace(/\]\([^)]+\)/g, '');
        if (!child.value.trim() && /^[\[\]\s]*$/.test(child.value)) return [];
        return [child];
      }
      if (child.type === 'element' && child.tagName === 'a') {
        const href = child.properties?.href || '';
        if (/^https?:\/\//i.test(href)) {
          const key = norm(href);
          const host = key?.split('/')[0] || '';
          if (host.endsWith('xianmixuezi.com')) {
            const last = key.split('/').filter(Boolean).pop() || '';
            const target =
              map.get(key) || map.get('title:' + last.replace(/[、，,.\s]/g, ''));
            // Link text that is a raw URL becomes the decoded Chinese title,
            // or disappears when the link already carries an image/label.
            const hasImg = JSON.stringify(child).includes('"tagName":"img"');
            child.children = (child.children || []).filter(
              (c) => !(c.type === 'text' && /^https?:\/\//i.test(c.value.trim())),
            );
            const hasText = child.children.some(
              (c) => c.type === 'text' && c.value.trim(),
            );
            if (!hasText && !hasImg && last) {
              child.children.push({ type: 'text', value: last });
            }
            if (target) {
              child.properties.href = target;
              return [child];
            }
            // Not synced yet: keep the label as plain text instead of
            // sending readers to a search page.
            return child.children.length
              ? child.children
              : [{ type: 'text', value: last }];
          }
          // Other external sites: keep the text, drop the link.
          return child.children;
        }
      }
      if (child.type === 'element' && child.tagName === 'img') {
        const src = child.properties?.src || '';
        if (/^https?:\/\//i.test(src)) return [];
      }
      return [child];
    });
  };
  return (tree) => walk(tree);
}

// Already-synced card links leak markdown syntax like "[图](url)" as text;
// strip those leftovers so only the image/label remains.
function remarkCleanCardLinks() {
  const walk = (node) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      walk(child);
      if (child.type === 'text') {
        child.value = child.value
          .replace(/\]\([^)]+\)/g, '')
          .replace(/^\s*\[\s*$/, '')
          .replace(/^\s*\]\s*$/, '');
        if (!child.value.trim()) return [];
      }
      return [child];
    });
  };
  return (tree) => walk(tree);
}

// SITE_URL can be set in Cloudflare Pages once a custom domain is attached,
// e.g. SITE_URL=https://mirror.example.com
export default defineConfig({
  site: process.env.SITE_URL || undefined,
  output: 'static',
  markdown: {
    remarkPlugins: [remarkCleanCardLinks],
    rehypePlugins: [rehypeInternalLinks],
  },
});
