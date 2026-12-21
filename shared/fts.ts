/**
 * CJK 轻量分词预处理（零外部词典依赖）
 * 在每个 CJK 字符前后插入空格，保留英文单词和数字连续。
 * 配合 SQLite FTS5 unicode61 分词器，开箱支持 1~2 字中文、长词及中英混排搜索。
 *
 * 例："重构Notion引擎2.0" -> "重 构 Notion 引 擎 2.0"
 */
export function tokenizeForFts(input: string): string {
  if (!input) return '';
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af);

    if (isCjk) {
      if (out.length > 0 && !out.endsWith(' ')) {
        out += ' ';
      }
      out += ch + ' ';
    } else {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * 将用户输入构建为安全的 FTS5 MATCH 查询串（避免用户输入 -, *, :, " 触发 FTS5 语法异常）
 * 对分词后的每个 token 做前缀匹配，实现流畅的即输即搜体验。
 */
export function buildFtsMatchQuery(rawQuery: string): string {
  const tokenized = tokenizeForFts(rawQuery);
  const terms = tokenized
    .split(/\s+/)
    .map((t) => t.replace(/["'*:^()[\]{}\-]/g, '').trim())
    .filter((t) => t.length > 0);

  if (terms.length === 0) return '';
  return terms.map((t) => `"${t}"*`).join(' ');
}
