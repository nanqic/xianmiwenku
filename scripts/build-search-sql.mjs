#!/usr/bin/env node
// 把 src/content/pages 的页面生成 D1 全文搜索导入 SQL（search-import.sql）。
// 用法：node scripts/build-search-sql.mjs
// 导入：npx wrangler d1 execute xianmiwenku-search --remote --file=search-import.sql --yes
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalize } from '../functions/_lib/normalize.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLOCK_BYTES = 90_000;
const PART_BYTES = 1_800_000;
const sqlStr = (s) => (s == null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

function routeToUrl(route) {
  if (!route) return '/';
  return '/' + route.split('/').map((s) => encodeURIComponent(s)).join('/') + '/';
}

// Markdown → 纯文本段落
function paragraphs(md) {
  const body = md.replace(/^---[\s\S]*?---\n/, '');
  return body
    .split(/\n{2,}/)
    .map((p) =>
      p
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/<https?:\/\/[^>]+>/g, '')
        .replace(/^[#>\-\*\d\.\s]+/gm, '')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((p) => p.length >= 2);
}

function frontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const data = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w+):\s*(.*)$/);
      if (!kv) continue;
      let val = kv[2].trim();
      if (val.startsWith('"') && val.endsWith('"')) {
        try {
          val = JSON.parse(val);
        } catch {
          val = val.slice(1, -1);
        }
      }
      data[kv[1]] = val;
    }
  }
  return data;
}

const pagesDir = path.join(ROOT, 'src/content/pages');
const docs = [];

if (fs.existsSync(pagesDir)) {
  for (const file of fs.readdirSync(pagesDir).filter((f) => f.endsWith('.md')).sort()) {
    const md = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    const fm = frontmatter(md);
    // Skip root homepage index from search results so articles & libraries rank cleanly
    if (!fm.route) continue;
    const paras = paragraphs(md);
    if (!paras.length) continue;

    const parts = String(fm.route).split('/').filter(Boolean);
    const series = fm.section || parts[0] || '显密学子';
    const bookTitle = parts.length >= 2 ? parts[parts.length - 2] : series;

    docs.push({
      bookId: parts.slice(0, 2).join('/') || series,
      bookTitle,
      series,
      title: fm.title || parts[parts.length - 1] || file,
      url: routeToUrl(fm.route),
      paras,
    });
  }
}

// 段落打包成块：原文与规范化文本各不超过约 90KB
function toBlocks(paras) {
  const blocks = [];
  let cur = null;
  for (const text of paras) {
    const norm = normalize(text) + '\n';
    const tb = Buffer.byteLength(text) + 1;
    const nb = Buffer.byteLength(norm) + String(norm.length - 1).length + 1;
    if (!cur || cur.tb + tb > BLOCK_BYTES || cur.nb + nb > BLOCK_BYTES) {
      cur = { seq: blocks.length, texts: [], norms: [], tb: 0, nb: 0 };
      blocks.push(cur);
    }
    cur.texts.push(text);
    cur.norms.push(norm);
    cur.tb += tb;
    cur.nb += nb;
  }
  return blocks;
}

const schema = fs.readFileSync(path.join(ROOT, 'db/schema.sql'), 'utf8');
const tables = ['doc_norms', 'block_norms', 'block_texts', 'docs'];
const out = [
  schema,
  ...tables.map((t) => `DELETE FROM ${t};`),
  ...tables.map((t) => `DROP TABLE ${t};`),
  schema,
];

let totalBlocks = 0;
docs.forEach((d, i) => {
  const id = i + 1;
  const blocks = toBlocks(d.paras);
  totalBlocks += blocks.length;
  out.push(
    `INSERT INTO docs (id, book_id, book_title, series, title, url, units) VALUES (${id}, ${sqlStr(d.bookId)}, ${sqlStr(d.bookTitle)}, ${sqlStr(d.series)}, ${sqlStr(d.title)}, ${sqlStr(d.url)}, ${d.paras.length});`,
  );
  for (const b of blocks) {
    out.push(
      `INSERT INTO block_norms (doc_id, seq, norm, norm_lens) VALUES (${id}, ${b.seq}, ${sqlStr(b.norms.join(''))}, ${sqlStr(b.norms.map((n) => n.length - 1).join(','))});`,
      `INSERT INTO block_texts (doc_id, seq, first_unit, texts) VALUES (${id}, ${b.seq}, 0, ${sqlStr(b.texts.join('\n'))});`,
    );
  }
  let part = 0;
  let first = 0;
  let bytes = 0;
  blocks.forEach((b, idx) => {
    if (idx > first && bytes + b.nb > PART_BYTES) {
      out.push(
        `INSERT INTO doc_norms (doc_id, part, norm) VALUES (${id}, ${part++}, (SELECT group_concat(norm, '') FROM block_norms WHERE doc_id = ${id} AND seq BETWEEN ${first} AND ${idx - 1}));`,
      );
      first = idx;
      bytes = 0;
    }
    bytes += b.nb;
  });
  out.push(
    `INSERT INTO doc_norms (doc_id, part, norm) VALUES (${id}, ${part}, (SELECT group_concat(norm, '') FROM block_norms WHERE doc_id = ${id} AND seq BETWEEN ${first} AND ${blocks.length - 1}));`,
  );
});

const version = createHash('sha1')
  .update(docs.map((d) => d.url + d.paras.join('')).join('\n'))
  .digest('hex')
  .slice(0, 12);
out.push(
  `INSERT OR REPLACE INTO meta (name, value) VALUES ('version', ${sqlStr(version)}), ('updated_at', ${sqlStr(new Date().toISOString())});`,
  'DELETE FROM rank_cache;',
);

const sql = out.join('\n') + '\n';
fs.writeFileSync(path.join(ROOT, 'search-import.sql'), sql);
console.log(
  `docs=${docs.length} blocks=${totalBlocks} version=${version} sql=${(Buffer.byteLength(sql) / 1048576).toFixed(1)}MB`,
);
