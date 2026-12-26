// 全文搜索 API（Cloudflare Pages Function + D1，方案参考 huidengvan/hdcx fayu-api）
// GET /api/search?q=菩提心 慈悲&page=1&size=10
// 多个词以空格分隔，须在同一章中都出现；按出现次数排序。
// 排名结果存 D1 rank_cache，翻页与重复查询不再全表扫描。
import { normalizeWithMap, parseTerms } from '../_lib/normalize.js';

const MAX_PAGE_SIZE = 20;
const MAX_PAGE = 50;
const MAX_QUERY_LEN = 80;
const MAX_TERM_LEN = 30;
const SNIPPETS_PER_DOC = 3;
const SNIPPET_CHARS = 160;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' },
  });

const placeholders = (n, from) => Array.from({ length: n }, (_, i) => `?${from + i}`).join(', ');
const anyTermSql = (terms) => terms.map((_, i) => `instr(norm, ?${i + 1}) > 0`).join(' OR ');

async function rankDocs(env, ctx, terms, version) {
  const key = `${version}:${[...terms].sort().join('|')}`;
  const cached = await env.DB.prepare('SELECT value FROM rank_cache WHERE key = ?1').bind(key).first('value');
  if (cached) return JSON.parse(cached);

  const sums = terms.map(
    (_, i) => `SUM((length(norm) - length(replace(norm, ?${i + 1}, ''))) / length(?${i + 1})) AS c${i}`,
  );
  const { results: rows } = await env.DB.prepare(
    `SELECT doc_id AS id, ${sums.join(', ')} FROM doc_norms WHERE ${anyTermSql(terms)} GROUP BY doc_id`,
  ).bind(...terms).all();

  const ranked = [];
  for (const r of rows) {
    const counts = terms.map((_, i) => r[`c${i}`]);
    if (counts.every((c) => c > 0)) ranked.push([r.id, counts.reduce((a, b) => a + b, 0)]);
  }
  ranked.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  // Only cache non-empty results so random gibberish probes cannot exhaust D1 write quota
  if (ranked.length > 0) {
    ctx.waitUntil(
      env.DB.batch([
        env.DB.prepare('INSERT OR REPLACE INTO rank_cache (key, value) VALUES (?1, ?2)').bind(key, JSON.stringify(ranked)),
        env.DB.prepare('DELETE FROM rank_cache WHERE rowid <= (SELECT MAX(rowid) FROM rank_cache) - 5000'),
      ]).catch(() => {}),
    );
  }
  return ranked;
}

// 在一段原文中定位第一个命中，截取以命中为中心的片段，并给出高亮区间
function snippet(text, terms) {
  const { norm, from, to } = normalizeWithMap(text);
  let best = null;
  for (const term of terms) {
    const at = norm.indexOf(term);
    if (at >= 0 && (!best || at < best.at)) best = { at, term };
  }
  if (!best) return null;
  const start = from[best.at];
  const end = to[best.at + best.term.length - 1];
  const lo = Math.max(0, start - Math.floor(SNIPPET_CHARS / 2));
  const hi = Math.min(text.length, end + Math.floor(SNIPPET_CHARS / 2));
  return {
    text: (lo > 0 ? '…' : '') + text.slice(lo, hi) + (hi < text.length ? '…' : ''),
    mark: [start - lo + (lo > 0 ? 1 : 0), end - lo + (lo > 0 ? 1 : 0)],
  };
}

export async function onRequestGet(context) {
  try {
    return await handle(context);
  } catch (e) {
    console.error('search error:', e);
    return json({ error: 'search service temporarily unavailable' }, 500);
  }
}

async function handle({ request, env, waitUntil }) {
  const ctx = { waitUntil };
  if (!env.DB) return json({ error: 'search database not bound' }, 503);
  const url = new URL(request.url);
  const rawQ = (url.searchParams.get('q') ?? '').trim();
  if (rawQ.length > MAX_QUERY_LEN) {
    return json({ error: `query too long (max ${MAX_QUERY_LEN} chars)` }, 400);
  }
  const terms = parseTerms(rawQ).map((t) => t.slice(0, MAX_TERM_LEN)).filter(Boolean);
  if (!terms.length) return json({ terms: [], total: 0, page: 1, results: [] });
  const rawPage = Number(url.searchParams.get('page')) || 1;
  const page = Math.min(MAX_PAGE, Math.max(1, Math.floor(rawPage)));
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(url.searchParams.get('size')) || 10)));
  if (rawPage > MAX_PAGE) return json({ terms, total: 0, page, size, results: [] });

  const version = (await env.DB.prepare("SELECT value FROM meta WHERE name = 'version'").first('value')) || '';
  const ranked = await rankDocs(env, ctx, terms, version);
  const pageItems = ranked.slice((page - 1) * size, page * size);
  if (!pageItems.length) return json({ terms, total: ranked.length, page, results: [] });

  const ids = pageItems.map(([id]) => id);
  const [{ results: docs }, { results: blocks }] = await env.DB.batch([
    env.DB.prepare(`SELECT id, book_title, series, title, url FROM docs WHERE id IN (${placeholders(ids.length, 1)})`).bind(...ids),
    env.DB.prepare(
      `SELECT h.doc_id, h.norm, h.norm_lens, t.texts FROM (
         SELECT doc_id, seq, norm, norm_lens, ROW_NUMBER() OVER (PARTITION BY doc_id ORDER BY seq) AS rn
         FROM block_norms WHERE doc_id IN (${placeholders(ids.length, terms.length + 1)}) AND (${anyTermSql(terms)})
       ) h JOIN block_texts t ON t.doc_id = h.doc_id AND t.seq = h.seq
       WHERE h.rn <= 2 ORDER BY h.doc_id, h.seq`,
    ).bind(...terms, ...ids),
  ]);

  const docById = new Map(docs.map((d) => [d.id, d]));
  const results = [];
  for (const [id, count] of pageItems) {
    const d = docById.get(id);
    if (!d) continue;
    const snippets = [];
    for (const row of blocks) {
      if (row.doc_id !== id || snippets.length >= SNIPPETS_PER_DOC) continue;
      const lens = row.norm_lens.split(',').map(Number);
      const texts = row.texts.split('\n');
      let offset = 0;
      for (let i = 0; i < texts.length && snippets.length < SNIPPETS_PER_DOC; i++) {
        const paraNorm = row.norm.slice(offset, offset + lens[i]);
        offset += lens[i] + 1; // 段间换行
        if (terms.some((t) => paraNorm.includes(t))) {
          const s = snippet(texts[i], terms);
          if (s) snippets.push(s);
        }
      }
    }
    results.push({ title: d.title, bookTitle: d.book_title, series: d.series, url: d.url, count, snippets });
  }
  return json({ terms, total: ranked.length, page, size, results });
}
