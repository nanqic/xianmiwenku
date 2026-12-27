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
const BLOCK_BYTES = 85_000;
const MAX_PARA_BYTES = 4_000;
const MAX_SQL_STMT_BYTES = 99_000;
const PART_BYTES = 1_800_000;
const sqlStr = (s) => (s == null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

export function sqlTextBytes(s) {
  const str = String(s ?? '');
  let quotes = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 39) quotes++;
  }
  return Buffer.byteLength(str, 'utf8') + quotes;
}

export function splitOversizedParagraph(text, maxBytes = MAX_PARA_BYTES) {
  const fits = (s) =>
    sqlTextBytes(s) <= maxBytes && Buffer.byteLength(normalize(s), 'utf8') <= maxBytes;
  if (fits(text)) return [text];

  const out = [];
  const segments = text.match(/[^。！？；.!?\n]+[。！？；.!?\n]*/g) || [text];
  let buf = '';

  const flushBuf = () => {
    const trimmed = buf.trim();
    if (trimmed) out.push(trimmed);
    buf = '';
  };

  for (const seg of segments) {
    const candidate = buf ? buf + seg : seg;
    if (fits(candidate)) {
      buf = candidate;
      continue;
    }
    flushBuf();
    if (fits(seg)) {
      buf = seg;
      continue;
    }
    // Split by Unicode code point so UTF-16 surrogate pairs are never torn apart
    let cur = '';
    for (const ch of seg) {
      if (cur !== '' && !fits(cur + ch)) {
        const trimmed = cur.trim();
        if (trimmed) out.push(trimmed);
        cur = ch;
      } else {
        cur += ch;
      }
    }
    buf = cur;
  }
  flushBuf();
  return out;
}

function routeToUrl(route) {
  if (!route) return '/';
  return '/' + route.split('/').map((s) => encodeURIComponent(s)).join('/') + '/';
}

// Markdown → 纯文本段落
export function paragraphs(md) {
  const body = md.replace(/\r\n?/g, '\n').replace(/^---[\s\S]*?---\n/, '');
  const rawChunks = [];
  for (const chunk of body.split(/\n{2,}/)) {
    if (Buffer.byteLength(chunk, 'utf8') > MAX_PARA_BYTES && chunk.includes('\n')) {
      rawChunks.push(...chunk.split('\n'));
    } else {
      rawChunks.push(chunk);
    }
  }
  return rawChunks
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
    .flatMap((p) => splitOversizedParagraph(p, MAX_PARA_BYTES))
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

// 段落打包成块：SQL 转义后的原文与规范化文本各不超过约 85KB（留足余量低于 D1 单条 100KB 上限）
export function toBlocks(paras) {
  const blocks = [];
  let cur = null;
  for (const text of paras) {
    const norm = normalize(text) + '\n';
    const tb = sqlTextBytes(text) + 1;
    const nb = Buffer.byteLength(norm, 'utf8') + String(norm.length - 1).length + 1;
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

function main() {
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

  let maxStmtBytes = 0;
  for (const stmt of out) {
    const stmtBytes = Buffer.byteLength(stmt, 'utf8');
    if (stmtBytes > maxStmtBytes) maxStmtBytes = stmtBytes;
    if (stmtBytes > MAX_SQL_STMT_BYTES) {
      throw new Error(
        `SQL statement exceeds D1 limit (${stmtBytes}B > ${MAX_SQL_STMT_BYTES}B): ${stmt.slice(0, 120)}...`,
      );
    }
  }

  const sql = out.join('\n') + '\n';
  fs.writeFileSync(path.join(ROOT, 'search-import.sql'), sql);
  console.log(
    `docs=${docs.length} blocks=${totalBlocks} version=${version} sql=${(Buffer.byteLength(sql) / 1048576).toFixed(1)}MB maxStmt=${maxStmtBytes}B`,
  );
}

let isMain = false;
try {
  isMain =
    Boolean(process.argv[1]) &&
    fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
