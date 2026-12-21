/// CJK 轻量分词预处理（与 shared/fts.ts 100% 一致）
/// 在每个 CJK 字符前后插入空格，保留英文单词与数字连续。
pub fn tokenize_for_fts(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len() + 32);
    for ch in input.chars() {
        let code = ch as u32;
        let is_cjk = matches!(
            code,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        );
        if is_cjk {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(ch);
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.trim().to_string()
}

/// 构造安全的 FTS5 MATCH 查询串（过滤特殊操作符，对每个 token 前缀匹配）
pub fn build_fts_match_query(raw_query: &str) -> String {
    let tokenized = tokenize_for_fts(raw_query);
    let terms: Vec<String> = tokenized
        .split_whitespace()
        .map(|t| {
            t.chars()
                .filter(|c| !matches!(c, '"' | '\'' | '*' | ':' | '^' | '(' | ')' | '[' | ']' | '{' | '}' | '-'))
                .collect::<String>()
        })
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{}\"*", t))
        .collect();
    terms.join(" ")
}
