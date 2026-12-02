//! 极简标准 base64 编码（只做编码，不做解码）。
//!
//! 为什么自己写而不引 crate：整个项目只在一处需要它（图片预览的
//! `data:image/png;base64,...`），为 4 行表驱动代码再加一个依赖不划算，
//! 而且解码侧前端由浏览器原生完成（`<img src="data:...">`），不需要对称实现。
//!
//! 口径：**标准 alphabet**（`+` / `/`）+ `=` 填充（见 RFC 4648 §4）——
//! 与 `data:` URL 要求的形态一致；URL-safe 变体（`-` / `_`）在这里没有用武之地。

/// 标准 base64 字母表（索引即 6 bit 值）。
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// 把任意字节编码成标准 base64 字符串（长度恒为 `ceil(len / 3) * 4`）。
///
/// # 参数
/// - `bytes`：待编码的原始字节；空切片返回空串
///
/// # 示例
/// ```ignore
/// assert_eq!(b64::encode(b"ZGit"), "WkdpdA==");
/// ```
pub fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        // `chunks(3)` 只会给出 1~3 字节的尾巴，缺的位按 0 补
        let first = u32::from(chunk[0]);
        let second = u32::from(*chunk.get(1).unwrap_or(&0));
        let third = u32::from(*chunk.get(2).unwrap_or(&0));
        let group = (first << 16) | (second << 8) | third;

        out.push(ALPHABET[((group >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((group >> 12) & 0x3f) as usize] as char);
        // 只有 2 个及以上字节时第三位才有意义，否则是填充
        out.push(if chunk.len() > 1 {
            ALPHABET[((group >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(group & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 4648 §10 的官方测试向量（含填充与 `+` / `/`）。
    #[test]
    fn matches_rfc4648_vectors() {
        assert_eq!(encode(b""), "");
        assert_eq!(encode(b"f"), "Zg==");
        assert_eq!(encode(b"fo"), "Zm8=");
        assert_eq!(encode(b"foo"), "Zm9v");
        assert_eq!(encode(b"foob"), "Zm9vYg==");
        assert_eq!(encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode(b"foobar"), "Zm9vYmFy");
    }

    /// 长度 0/1/2/3 与「非 3 的倍数」边界：长度公式与填充数量必须都对。
    #[test]
    fn pads_every_length_class() {
        let cases: [(usize, usize, &str); 6] = [
            (0, 0, ""),
            (1, 2, "=="),
            (2, 1, "="),
            (3, 0, ""),
            (4, 2, "=="),
            (5, 1, "="),
        ];
        for (len, pads, tail) in cases {
            let bytes = vec![0u8; len];
            let text = encode(&bytes);
            assert_eq!(text.len(), len.div_ceil(3) * 4, "长度={len}");
            assert!(text.ends_with(tail), "len={len} 应以 {tail:?} 结尾：{text}");
            assert_eq!(text.matches('=').count(), pads, "len={len} 的填充数");
        }
    }

    /// `+` 与 `/` 两个「非文件名安全」字符必须出现（标准 alphabet，不是 URL-safe）。
    #[test]
    fn uses_standard_alphabet_with_plus_and_slash() {
        // 0xFB 0xFF 会落在索引 62 / 63 上
        let text = encode(&[0xfb, 0xff]);
        assert!(text.contains('+') || text.contains('/'), "应含 + 或 /：{text}");
        assert!(!text.contains('-') && !text.contains('_'), "不应是 URL-safe：{text}");
        // 每个字符都必须在 alphabet 或填充里
        for ch in text.chars() {
            assert!(ch == '=' || ALPHABET.contains(&(ch as u8)), "非法字符 {ch}");
        }
    }

    /// 一张 1×1 的 PNG（真实字节）编出来的结果要能被前端 `<img>` 认出来。
    #[test]
    fn encodes_binary_payload_losslessly() {
        let png: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        let text = encode(&png);
        assert_eq!(text, "iVBORw0KGgo=");
        assert_eq!(text.len() % 4, 0);
    }
}
