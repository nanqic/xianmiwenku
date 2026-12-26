// 检索文本规范化（方案参考 huidengvan/hdcx 的 fayu-api）：
// 去掉空白与标点、全角转半角、英文转小写，索引与查询走同一套规则，
// 这样中文短语可直接用 SQL instr 做子串匹配，无需分词。
const KEEP = /[\p{L}\p{N}\p{M}]/u;

function normChar(ch) {
  const cp = ch.codePointAt(0);
  if (cp >= 0x4e00 && cp <= 0x9fff) return ch;
  if (cp < 0x80) {
    if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x61 && cp <= 0x7a)) return ch;
    if (cp >= 0x41 && cp <= 0x5a) return String.fromCharCode(cp + 32);
    return '';
  }
  let out = '';
  for (const c of ch.normalize('NFKC').toLowerCase()) if (KEEP.test(c)) out += c;
  return out;
}

export function normalize(text) {
  let out = '';
  for (const ch of String(text ?? '')) out += normChar(ch);
  return out;
}

// 规范化并记录位置：map[i] 为规范化串第 i 个 UTF-16 单元对应的原文 [起, 止)
export function normalizeWithMap(text) {
  let norm = '';
  const from = [];
  const to = [];
  let i = 0;
  for (const ch of String(text ?? '')) {
    const out = normChar(ch);
    for (let k = 0; k < out.length; k++) {
      from.push(i);
      to.push(i + ch.length);
    }
    norm += out;
    i += ch.length;
  }
  return { norm, from, to };
}

const SEPARATORS = /[\s,，、;；|/／]+/;

// 查询拆词：分隔符分词 → 规范化 → 去重 → 去掉被其他词包含的词
export function parseTerms(q, maxTerms = 6) {
  const terms = [...new Set(String(q ?? '').split(SEPARATORS).map(normalize).filter(Boolean))];
  return terms
    .filter((t, i) => !terms.some((o, j) => j !== i && o.length > t.length && o.includes(t)))
    .slice(0, maxTerms);
}
