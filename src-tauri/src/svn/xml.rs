//! 极简 XML 扫描器（docs/13 §10：`svn --xml` 的 5 个消费点共用一份）。
//!
//! 为什么不用 XML 依赖：`svn --xml` 的产出是我们**自己**生成的、结构固定
//! （`<entry>`/`<wc-status>`/`<logentry>`/`<paths>`/`<lock>`），不需要命名空间、
//! 不需要 DTD、不需要 XPath。为此拉一个 `quick-xml` 进来，等于给整个交付物
//! 多一条供应链依赖（且要跟着 cargo 版本走）。docs/13 §10 明确要求「不许引入 XML 依赖」。
//!
//! 覆盖范围（够用即止，不追求完备）：
//! - 元素 / 属性（单双引号）/ 自闭合 / 嵌套；
//! - 文本节点（含实体反转义）；
//! - 跳过 `<?xml …?>` 声明、`<!-- -->` 注释、`<!DOCTYPE …>`；
//! - 不处理 CDATA（svn 的输出里没有）、不校验良构性（坏输入返回已解析的部分）。
//!
//! 字符级扫描而不是正则：`svn log` 的 `<msg>` 里可能有 `<` `>`（用户写的提交信息），
//! 正则会把它们当成标签。

/// 一个元素节点。`text` 只在**含子元素的节点**上可能为空串（空元素）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Element {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<Element>,
    /// 直接文本内容（已反转义，未 trim —— 提交信息要保留换行）。
    pub text: String,
}

impl Element {
    /// 取属性值。
    pub fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    /// 按名字取第一个子元素。
    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|c| c.name == name)
    }

    /// 按名字取全部子元素（`<paths>` 下的多个 `<path>` 就用它）。
    pub fn kids(&self, name: &str) -> Vec<&Element> {
        self.children.iter().filter(|c| c.name == name).collect()
    }

    /// 子元素文本（已 trim）。缺元素时为空串 —— 调用方按空串判断「svn 没给」。
    pub fn child_text(&self, name: &str) -> &str {
        self.child(name).map(|c| c.text.trim()).unwrap_or("")
    }

    /// 属性里的整数（`revision="3"`）；缺属性或非数字时为 `None`。
    pub fn attr_u32(&self, key: &str) -> Option<u32> {
        self.attr(key).and_then(|v| v.trim().parse::<u32>().ok())
    }
}

/// 实体反转义（docs/13 §10 点名的五个 + 数字实体）。
pub fn unescape(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '&' {
            // 找最近的 ';'（实体最长 10 字符，找不到就当普通字符）
            let limit = (i + 12).min(bytes.len());
            let mut end = None;
            for (offset, ch) in bytes[i + 1..limit].iter().enumerate() {
                if *ch == ';' {
                    end = Some(i + 1 + offset);
                    break;
                }
            }
            if let Some(end) = end {
                let entity: String = bytes[i + 1..end].iter().collect();
                let replacement = match entity.as_str() {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ => {
                        // &#38; / &#x26; —— svn 不会产出，但吃了也不亏
                        if let Some(rest) = entity.strip_prefix('#') {
                            let code = if let Some(hex) = rest.strip_prefix('x').or_else(|| rest.strip_prefix('X')) {
                                u32::from_str_radix(hex, 16).ok()
                            } else {
                                rest.parse::<u32>().ok()
                            };
                            code.and_then(char::from_u32)
                        } else {
                            None
                        }
                    }
                };
                if let Some(ch) = replacement {
                    out.push(ch);
                    i = end + 1;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

/// 解析一段 XML，返回顶层元素序列（忽略声明 / 注释 / DOCTYPE）。
pub fn parse(input: &str) -> Vec<Element> {
    let chars: Vec<char> = input.chars().collect();
    let mut roots: Vec<Element> = Vec::new();
    // 栈里放「当前打开的元素」，闭合时 pop 并挂到父节点（或 roots）上
    let mut stack: Vec<Element> = Vec::new();
    let mut i = 0;

    while i < chars.len() {
        if chars[i] != '<' {
            // 文本节点：累到当前元素（栈顶）上
            let start = i;
            while i < chars.len() && chars[i] != '<' {
                i += 1;
            }
            if let Some(top) = stack.last_mut() {
                let raw: String = chars[start..i].iter().collect();
                top.text.push_str(&unescape(&raw));
            }
            continue;
        }

        // `<?…?>` / `<!--…-->` / `<!DOCTYPE …>`：整段跳过
        if starts_with(&chars, i, "<?") {
            i = skip_until(&chars, i, "?>");
            continue;
        }
        if starts_with(&chars, i, "<!--") {
            i = skip_until(&chars, i, "-->");
            continue;
        }
        if starts_with(&chars, i, "<!") {
            i = skip_until(&chars, i, ">");
            continue;
        }
        // 闭合标签
        if starts_with(&chars, i, "</") {
            let (name, next) = read_name(&chars, i + 2);
            i = next;
            // 跳过到 '>'
            while i < chars.len() && chars[i] != '>' {
                i += 1;
            }
            if i < chars.len() {
                i += 1;
            }
            // 从栈顶往下找一个同名元素（防御：坏输入里可能有错配）
            if let Some(pos) = stack.iter().rposition(|e| e.name == name) {
                while stack.len() > pos + 1 {
                    let orphan = stack.pop().expect("非空");
                    attach(&mut stack, &mut roots, orphan);
                }
                let done = stack.pop().expect("非空");
                attach(&mut stack, &mut roots, done);
            }
            continue;
        }

        // 开始标签：读名字 + 属性
        let (name, mut cursor) = read_name(&chars, i + 1);
        let mut attrs: Vec<(String, String)> = Vec::new();
        let mut self_closing = false;
        loop {
            skip_ws(&chars, &mut cursor);
            if cursor >= chars.len() {
                break;
            }
            if chars[cursor] == '/' {
                self_closing = true;
                cursor += 1;
                continue;
            }
            if chars[cursor] == '>' {
                cursor += 1;
                break;
            }
            let (key, next) = read_name(&chars, cursor);
            if key.is_empty() {
                // 无法识别的字符（例如 '=' 前有空格）：跳过，避免死循环
                cursor += 1;
                continue;
            }
            cursor = next;
            skip_ws(&chars, &mut cursor);
            let mut value = String::new();
            if cursor < chars.len() && chars[cursor] == '=' {
                cursor += 1;
                skip_ws(&chars, &mut cursor);
                if cursor < chars.len() && (chars[cursor] == '"' || chars[cursor] == '\'') {
                    let quote = chars[cursor];
                    cursor += 1;
                    let start = cursor;
                    while cursor < chars.len() && chars[cursor] != quote {
                        cursor += 1;
                    }
                    let raw: String = chars[start..cursor].iter().collect();
                    value = unescape(&raw);
                    if cursor < chars.len() {
                        cursor += 1;
                    }
                }
            }
            attrs.push((key, value));
        }
        i = cursor;

        let element = Element { name, attrs, children: Vec::new(), text: String::new() };
        if self_closing {
            attach(&mut stack, &mut roots, element);
        } else {
            stack.push(element);
        }
    }

    // 收尾：把未闭合的元素按打开顺序挂上去（坏输入不留垃圾）
    while let Some(open) = stack.pop() {
        attach(&mut stack, &mut roots, open);
    }
    roots
}

/// 把闭合出来的元素挂到父节点（栈顶）或根序列上。
fn attach(stack: &mut Vec<Element>, roots: &mut Vec<Element>, element: Element) {
    match stack.last_mut() {
        Some(parent) => parent.children.push(element),
        None => roots.push(element),
    }
}

fn starts_with(chars: &[char], at: usize, needle: &str) -> bool {
    let mut idx = at;
    for want in needle.chars() {
        if idx >= chars.len() || chars[idx] != want {
            return false;
        }
        idx += 1;
    }
    true
}

/// 从 `at` 起跳过 `needle` 并返回其后的位置（找不到就返回末尾）。
fn skip_until(chars: &[char], at: usize, needle: &str) -> usize {
    let mut i = at;
    while i < chars.len() {
        if starts_with(chars, i, needle) {
            return i + needle.chars().count();
        }
        i += 1;
    }
    chars.len()
}

fn skip_ws(chars: &[char], cursor: &mut usize) {
    while *cursor < chars.len() && chars[*cursor].is_whitespace() {
        *cursor += 1;
    }
}

/// 读一个名字（标签名 / 属性名）：字母数字与 `-_:.`。
fn read_name(chars: &[char], at: usize) -> (String, usize) {
    let mut i = at;
    let mut out = String::new();
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.') {
            out.push(ch);
            i += 1;
        } else {
            break;
        }
    }
    (out, i)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 样本来源：docs/13 §11.1（本机 svn 1.14.5 实测输出，`tmp/svn-probe/`）。
    const STATUS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="docs\readme.md">
<wc-status props="modified" item="normal" revision="3">
<commit revision="3"><author>JaneDoe</author><date>2026-11-30T01:18:52.629870Z</date></commit>
</wc-status>
</entry>
<entry path="untracked.txt">
<wc-status props="none" item="unversioned"></wc-status>
</entry>
</target>
</status>"#;

    const INFO_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry kind="dir" path="." revision="3">
<url>file:///srv/svn/sample/repo/trunk</url>
<relative-url>^/trunk</relative-url>
<repository><root>file:///srv/svn/sample/repo</root><uuid>1f0e1b0a-0000-4000-8000-000000000001</uuid></repository>
<wc-info><wcroot-abspath>/srv/svn/sample/wc</wcroot-abspath><depth>infinity</depth></wc-info>
<commit revision="3"><author>JaneDoe</author><date>2026-11-30T01:18:52.629870Z</date></commit>
</entry>
</info>"#;

    const LOG_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry revision="3">
<author>JaneDoe</author>
<date>2026-11-30T01:18:52.629870Z</date>
<paths>
<path prop-mods="true" text-mods="false" kind="file" action="M">/trunk/docs/readme.md</path>
</paths>
<msg>第二次：改 a.txt、加 new-file.txt 与 sub/、改属性</msg>
</logentry>
</log>"#;

    #[test]
    fn parses_status_sample() {
        let roots = parse(STATUS_XML);
        assert_eq!(roots.len(), 1);
        let target = roots[0].child("target").expect("target");
        let entries = target.kids("entry");
        assert_eq!(entries.len(), 2);

        let first = &entries[0];
        assert_eq!(first.attr("path"), Some("docs\\readme.md"), "路径按原样保留反斜杠，归一在 status.rs");
        let wc = first.child("wc-status").expect("wc-status");
        assert_eq!(wc.attr("item"), Some("normal"));
        assert_eq!(wc.attr("props"), Some("modified"));
        assert_eq!(wc.attr_u32("revision"), Some(3));
        assert_eq!(wc.child_text("commit").len(), 0, "commit 是元素不是文本");
        assert_eq!(wc.child("commit").expect("commit").child_text("author"), "JaneDoe");

        let second = &entries[1];
        assert_eq!(second.attr("path"), Some("untracked.txt"));
        let wc2 = second.child("wc-status").expect("wc-status");
        assert_eq!(wc2.attr("item"), Some("unversioned"));
        assert_eq!(wc2.attr_u32("revision"), None, "未版本化项没有 revision 属性");
    }

    #[test]
    fn parses_info_sample() {
        let roots = parse(INFO_XML);
        let entry = roots[0].child("entry").expect("entry");
        assert_eq!(entry.attr("kind"), Some("dir"));
        assert_eq!(entry.attr_u32("revision"), Some(3));
        assert!(entry.child_text("url").ends_with("/trunk"));
        assert_eq!(entry.child_text("relative-url"), "^/trunk", "分支目录推断的唯一输入");
        assert_eq!(
            entry.child("wc-info").expect("wc-info").child_text("wcroot-abspath"),
            "/srv/svn/sample/wc"
        );
        assert_eq!(
            entry.child("repository").expect("repository").child_text("root"),
            "file:///srv/svn/sample/repo"
        );
    }

    #[test]
    fn parses_log_sample_with_cjk_message() {
        let roots = parse(LOG_XML);
        let entry = roots[0].child("logentry").expect("logentry");
        assert_eq!(entry.attr_u32("revision"), Some(3));
        assert_eq!(entry.child_text("author"), "JaneDoe");
        assert_eq!(
            entry.child_text("msg"),
            "第二次：改 a.txt、加 new-file.txt 与 sub/、改属性",
            "中文提交信息必须原样落地（--xml 是 UTF-8，这正是走 XML 的理由）"
        );
        let paths = entry.child("paths").expect("paths");
        let path = &paths.kids("path")[0];
        assert_eq!(path.attr("action"), Some("M"));
        assert_eq!(path.attr("kind"), Some("file"));
        assert_eq!(path.attr("prop-mods"), Some("true"));
        assert_eq!(path.text.trim(), "/trunk/docs/readme.md", "log 的 path 是仓库绝对路径");
    }

    #[test]
    fn unescapes_entities() {
        assert_eq!(unescape("a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;"), "a & b <c> \"d\" 'e'");
        assert_eq!(unescape("&#65;&#x42;"), "AB");
        assert_eq!(unescape("no entities here"), "no entities here");
        // 落单的 & 不该吞掉后面的字符
        assert_eq!(unescape("a & b"), "a & b");
    }

    #[test]
    fn handles_self_closing_and_unknown_markup() {
        let roots = parse("<a x=\"1\"><b/><c>t</c></a>");
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].kids("b").len(), 1);
        assert_eq!(roots[0].child_text("c"), "t");
        // CDATA 之外的怪输入不该 panic
        let _ = parse("<a><<<>>></a>");
        let _ = parse("");
        let _ = parse("<a");
    }

    /// `<msg>` 里的裸 `<` `>`（用户提交信息里写了 XML）不该被当标签切碎。
    #[test]
    fn keeps_angle_brackets_inside_text_as_text() {
        let roots = parse("<log><logentry><msg>a &lt;b&gt; c</msg></logentry></log>");
        assert_eq!(roots[0].child("logentry").expect("e").child_text("msg"), "a <b> c");
    }
}
