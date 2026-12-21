/// 与前端 Rocicorp `fractional-indexing` (Base62) 严格同构的键生成器
/// 编码规则：
/// - 字符集：`0-9A-Za-z`（严格 ASCII BINARY 升序）
/// - 正整数长度前缀：`'a'` 表示 1 位（`a0`..`az`，62 个），`'b'` 表示 2 位（`b00`..`bzz`，3844 个），`'c'` 表示 3 位...
/// 保证生成的键可与前端 `fractional-indexing` 自由混排与插入中间键。
const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

fn increment_integer(int_part: &str) -> String {
    let bytes = int_part.as_bytes();
    if bytes.is_empty() {
        return "a0".to_string();
    }
    let head = bytes[0];
    let mut digs: Vec<u8> = bytes[1..].to_vec();
    let mut carry = true;

    for i in (0..digs.len()).rev() {
        if !carry {
            break;
        }
        let pos = DIGITS.iter().position(|&b| b == digs[i]).unwrap_or(0);
        if pos + 1 < DIGITS.len() {
            digs[i] = DIGITS[pos + 1];
            carry = false;
        } else {
            digs[i] = DIGITS[0];
        }
    }

    if carry {
        if head == b'Z' {
            return "a0".to_string();
        }
        let next_head = head + 1;
        let new_len = if next_head >= b'a' {
            (next_head - b'a') as usize + 1
        } else {
            1
        };
        let mut out = String::with_capacity(1 + new_len);
        out.push(next_head as char);
        for _ in 0..new_len {
            out.push('0');
        }
        return out;
    }

    let mut out = String::with_capacity(1 + digs.len());
    out.push(head as char);
    for b in digs {
        out.push(b as char);
    }
    out
}

fn integer_part(key: &str) -> String {
    let bytes = key.as_bytes();
    if bytes.is_empty() {
        return "a0".to_string();
    }
    let head = bytes[0];
    let dig_len = if head >= b'a' && head <= b'z' {
        (head - b'a') as usize + 1
    } else if head >= b'A' && head <= b'Z' {
        (b'Z' - head) as usize + 2
    } else {
        1
    };
    let take = (1 + dig_len).min(key.len());
    key[..take].to_string()
}

/// 在 `after` 之后顺次生成 `n` 个严格递增的 Rocicorp Base62 键
pub fn generate_n_keys_after(after: Option<&str>, n: usize) -> Vec<String> {
    let mut out = Vec::with_capacity(n);
    let mut cur = match after {
        None => "a0".to_string(),
        Some(prev) => increment_integer(&integer_part(prev)),
    };
    for idx in 0..n {
        if idx > 0 {
            cur = increment_integer(&cur);
        }
        out.push(cur.clone());
    }
    out
}

pub fn generate_key_after(after: Option<&str>) -> String {
    generate_n_keys_after(after, 1).pop().unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_strictly_ascending_and_rocicorp_compatible() {
        let keys = generate_n_keys_after(None, 70);
        assert_eq!(keys[0], "a0");
        assert_eq!(keys[1], "a1");
        assert_eq!(keys[61], "az");
        assert_eq!(keys[62], "b00");
        assert_eq!(keys[63], "b01");
        for w in keys.windows(2) {
            assert!(w[0] < w[1], "expected {} < {}", w[0], w[1]);
        }
        assert_eq!(generate_key_after(Some("a0V")), "a1");
    }
}
