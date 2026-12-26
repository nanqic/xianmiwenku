-- 全文搜索（Cloudflare D1，方案参考 huidengvan/hdcx 的 fayu-api）
-- 每章一行元数据（docs）；段落按顺序打包成块，原文与规范化文本分表存放，
-- 每块各不超过约 90KB（D1 单条 SQL 上限 100KB）。
-- 排名时全表扫描 doc_norms（每章一行，由 block_norms 在库内拼接），
-- 用 instr / replace 统计关键词出现次数；结果存 rank_cache 供翻页复用。
-- 行数受 D1 免费额度约束（每天读 500 万行、写 10 万行），因此不能一段一行。

CREATE TABLE IF NOT EXISTS docs (
    id INTEGER PRIMARY KEY,
    book_id TEXT NOT NULL,
    book_title TEXT NOT NULL,
    series TEXT,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    units INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS doc_norms (
    doc_id INTEGER NOT NULL REFERENCES docs (id),
    part INTEGER NOT NULL,
    norm TEXT NOT NULL,
    PRIMARY KEY (doc_id, part)
);

CREATE TABLE IF NOT EXISTS block_norms (
    doc_id INTEGER NOT NULL REFERENCES docs (id),
    seq INTEGER NOT NULL,
    norm TEXT NOT NULL,
    norm_lens TEXT NOT NULL,
    PRIMARY KEY (doc_id, seq)
);

CREATE TABLE IF NOT EXISTS block_texts (
    doc_id INTEGER NOT NULL REFERENCES docs (id),
    seq INTEGER NOT NULL,
    first_unit INTEGER NOT NULL,
    texts TEXT NOT NULL,
    PRIMARY KEY (doc_id, seq)
);

CREATE TABLE IF NOT EXISTS rank_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
