//! 「未暂存区」里哪些文件**不算**：只做 svn 的 `global-ignores`（docs/13 §11.4 的忽略规则）。
//!
//! ## 为什么需要它
//!
//! `svn status` 有个硬限制：**它不展开未版本化目录**（只报 `? newdir` 这一行），
//! 而「未暂存」要显示所有未忽略的文件（含新增的），所以目录里的文件只能自己走一遍。
//! 走之前得知道哪些名字是忽略的，否则 `newdir/*.pyc`、`newdir/*.o` 会一起冒出来 ——
//! 那正好是用户报「未忽略」时最烦的东西。
//!
//! ## 只认 `global-ignores`，不认 `svn:ignore`
//!
//! `svn:ignore` 是**按目录存的属性、只作用于直接子项**。能走到这里来的目录本身已经是
//! 未版本化的（`?`），而未版本化的目录**不可能带属性** —— 所以 `svn:ignore` 在这条
//! 路径上恒不命中，查它纯属浪费一次进程。
//!
//! `svn:global-ignores`（1.8+，递归生效）同理可以命中，但它是极少数仓库才设的属性，
//! 且要为此多跑一条 `svn propget -R`；本轮**不做**，写在文件末尾的「已知缺口」里。
//!
//! ## 与 svn 对齐的两条细节
//!
//! 1. 模式按**文件名**匹配（不是路径）：`*.pyc` 命中 `a/b/c.pyc`；
//! 2. 客户端配置里 `global-ignores` **显式改成空值** = 关掉忽略，此时一个都不滤
//!    （别把「空」当成「没配」而回落到默认表）。

use std::path::{Path, PathBuf};

/// svn 客户端**内置**的默认忽略表（`config` 模板里那一行，逐字照抄）。
///
/// 配置文件不存在 / 没有 `[miscellany]` 段 / 没有 `global-ignores` 键时用它。
pub const DEFAULT_GLOBAL_IGNORES: &str = "*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo __pycache__ *.rej *~ #*# .#* .*.swp .DS_Store";

/// 一组忽略模式（已按空白切开）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IgnoreRules {
    patterns: Vec<String>,
}

impl IgnoreRules {
    /// 从模式串建（`global-ignores` 的原始值：空白分隔的 glob 列表）。
    pub fn from_patterns(raw: &str) -> Self {
        Self {
            patterns: raw.split_whitespace().map(|part| part.to_string()).collect(),
        }
    }

    /// 读客户端配置里的 `global-ignores`；取不到就用内置默认表。
    pub fn load() -> Self {
        match read_config_global_ignores() {
            Some(raw) => Self::from_patterns(&raw),
            None => Self::from_patterns(DEFAULT_GLOBAL_IGNORES),
        }
    }

    /// 这个**文件名**是否被忽略（模式只对基名生效，与 svn 一致）。
    pub fn is_ignored(&self, name: &str) -> bool {
        self.patterns.iter().any(|pattern| glob_match(pattern, name))
    }
}

/// 找 svn 客户端配置文件（先 `SVN_CONFIG_DIR`，再平台默认位置）。
fn config_files() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = std::env::var("SVN_CONFIG_DIR") {
        if !dir.trim().is_empty() {
            out.push(PathBuf::from(dir).join("config"));
        }
    }
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA") {
        out.push(PathBuf::from(appdata).join("Subversion").join("config"));
    }
    #[cfg(not(windows))]
    if let Ok(home) = std::env::var("HOME") {
        out.push(PathBuf::from(home).join(".subversion").join("config"));
    }
    out
}

/// 读配置文件里的 `global-ignores`。
///
/// 返回值三态：`Some(值)` = 用户显式配置过（可能是空串 = 关掉忽略）；
/// `None` = 没有配置文件 / 没有这个键 → 调用方回落内置默认表。
fn read_config_global_ignores() -> Option<String> {
    for path in config_files() {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Some(raw) = global_ignores_in(&text) {
                return Some(raw);
            }
        }
    }
    None
}

/// 从配置文件正文里取 `[miscellany]` 段的 `global-ignores`（纯函数，单测直接吃字符串）。
fn global_ignores_in(text: &str) -> Option<String> {
    let mut in_section = false;
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_section = trimmed.eq_ignore_ascii_case("[miscellany]");
            continue;
        }
        if !in_section || trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("global-ignores") {
            continue;
        }
        // svn 的配置允许多行值：后续以空白开头的行是续行
        let mut raw = value.trim().to_string();
        for next in lines.by_ref() {
            let continued = next.chars().next().is_some_and(char::is_whitespace) && !next.trim().is_empty();
            if !continued {
                break;
            }
            if !raw.is_empty() {
                raw.push(' ');
            }
            raw.push_str(next.trim());
        }
        return Some(raw);
    }
    None
}

/// glob 匹配（svn 用的是 fnmatch：`*` / `?` / `[abc]` / `[a-z]`，不支持 `**`）。
///
/// 逐字符回溯实现：`*` 记下「可以回退到这里重来」的位置，遇到不匹配就回退。
fn glob_match(pattern: &str, name: &str) -> bool {
    let pat: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = name.chars().collect();
    let (mut p, mut t) = (0usize, 0usize);
    // 最近一个 `*` 的位置，以及它当时吃到文本的哪个下标
    let mut star: Option<(usize, usize)> = None;

    while t < text.len() {
        if p < pat.len() && (pat[p] == '?' || pat[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pat.len() && pat[p] == '[' {
            match bracket_matches(&pat, p, text[t]) {
                Some((matched, next)) => {
                    if matched {
                        p = next;
                        t += 1;
                    } else if let Some((star_p, star_t)) = star {
                        p = star_p + 1;
                        t = star_t + 1;
                        star = Some((star_p, star_t + 1));
                    } else {
                        return false;
                    }
                }
                // 不闭合的 `[` 当普通字符
                None => {
                    if pat[p] == text[t] {
                        p += 1;
                        t += 1;
                    } else if let Some((star_p, star_t)) = star {
                        p = star_p + 1;
                        t = star_t + 1;
                        star = Some((star_p, star_t + 1));
                    } else {
                        return false;
                    }
                }
            }
        } else if p < pat.len() && pat[p] == '*' {
            star = Some((p, t));
            p += 1;
        } else if let Some((star_p, star_t)) = star {
            p = star_p + 1;
            t = star_t + 1;
            star = Some((star_p, star_t + 1));
        } else {
            return false;
        }
    }
    // 文本走完了，剩下的模式只能是若干个 `*`
    while p < pat.len() && pat[p] == '*' {
        p += 1;
    }
    p == pat.len()
}

/// `[...]` 段匹配。返回 `(是否命中, 该段之后的下标)`；不闭合返回 `None`。
fn bracket_matches(pat: &[char], start: usize, ch: char) -> Option<(bool, usize)> {
    let mut i = start + 1;
    let mut negate = false;
    if i < pat.len() && (pat[i] == '!' || pat[i] == '^') {
        negate = true;
        i += 1;
    }
    let mut matched = false;
    let mut any = false;
    while i < pat.len() {
        if pat[i] == ']' && any {
            return Some((matched != negate, i + 1));
        }
        any = true;
        // `a-z` 区间（`-` 在末尾时按普通字符）
        if i + 2 < pat.len() && pat[i + 1] == '-' && pat[i + 2] != ']' {
            if pat[i] <= ch && ch <= pat[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if pat[i] == ch {
                matched = true;
            }
            i += 1;
        }
    }
    None
}

/// **未版本化目录**里的文件（相对工作副本根的路径）。
///
/// `svn status` 只报目录本身，这里把目录里的文件一层层摊平；目录本身不进结果
/// （`ChangeList` 只渲染文件）。`.svn` 目录永远跳过 —— 它可能出现在任何一层。
///
/// 返回 `(相对路径, 字节数, mtime ms)`；读不到的条目直接跳过（权限 / 正在被删）。
pub fn files_under(root: &Path, prefix: &str, rules: &IgnoreRules) -> Vec<(String, i64, i64)> {
    let mut out: Vec<(String, i64, i64)> = Vec::new();
    walk(root, prefix, rules, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn walk(dir: &Path, prefix: &str, rules: &IgnoreRules, out: &mut Vec<(String, i64, i64)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".svn" || rules.is_ignored(&name) {
            continue;
        }
        let path = format!("{prefix}/{name}");
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            walk(&entry.path(), &path, rules, out);
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(-1);
        out.push((path, meta.len() as i64, mtime));
    }
}

/*
 * 已知缺口（有意为之，别当成 bug）：
 * - `svn:global-ignores`（仓库里的属性）不参与过滤 —— 要为此每次刷新多跑一条
 *   `svn propget -R`，而设这个属性的仓库很少。真踩到了再把 propget 加进 `load()`。
 * - 大小写：svn 的忽略匹配在 Windows 上实际是大小写敏感的（`fnmatch` 默认行为），
 *   这里保持一致，不额外做 `to_lowercase`。
 */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_table_matches_the_documented_names() {
        let rules = IgnoreRules::from_patterns(DEFAULT_GLOBAL_IGNORES);
        assert!(rules.is_ignored("a.pyc"));
        assert!(rules.is_ignored("__pycache__"));
        assert!(rules.is_ignored(".DS_Store"));
        assert!(rules.is_ignored("main.o"));
        assert!(!rules.is_ignored("main.c"));
        assert!(!rules.is_ignored("a.txt"));
    }

    #[test]
    fn reads_global_ignores_from_miscellany_only() {
        let text = "# 注释\n[helpers]\nglobal-ignores = nope\n[miscellany]\nglobal-ignores = *.log\n  *.tmp\n[auth]\nx=1\n";
        assert_eq!(global_ignores_in(text).as_deref(), Some("*.log *.tmp"));
    }

    #[test]
    fn explicit_empty_value_disables_ignores() {
        let text = "[miscellany]\nglobal-ignores =\n";
        let raw = global_ignores_in(text).expect("显式配置过就必须返回 Some");
        assert!(IgnoreRules::from_patterns(&raw).patterns.is_empty());
    }

    #[test]
    fn missing_key_returns_none_so_callers_fall_back() {
        assert_eq!(global_ignores_in("[miscellany]\nuse-commit-times = yes\n"), None);
        assert_eq!(global_ignores_in(""), None);
    }

    #[test]
    fn glob_supports_star_question_and_classes() {
        assert!(glob_match("*.pyc", "a.pyc"));
        assert!(glob_match("a?c", "abc"));
        assert!(!glob_match("a?c", "abbc"));
        assert!(glob_match("*.so.[0-9]*", "lib.so.1"));
        assert!(glob_match("[abc].txt", "b.txt"));
        assert!(!glob_match("[!abc].txt", "b.txt"));
        assert!(glob_match("[a-c].txt", "c.txt"));
        assert!(glob_match("*", "anything"));
        assert!(glob_match("a*b*c", "aXXbYYc"));
        assert!(!glob_match("a*b*c", "aXXbYY"));
        // 不闭合的 `[` 当普通字符，不能 panic
        assert!(!glob_match("[abc", "abc"));
        assert!(glob_match("[abc", "[abc"));
    }

    #[test]
    fn walk_expands_dirs_and_skips_ignored_and_svn() {
        let root = std::env::temp_dir().join(format!("zgit-ignore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("pkg/__pycache__")).unwrap();
        std::fs::create_dir_all(root.join(".svn")).unwrap();
        std::fs::write(root.join("a.txt"), b"aa").unwrap();
        std::fs::write(root.join("b.pyc"), b"bb").unwrap();
        std::fs::write(root.join("pkg/c.txt"), b"ccc").unwrap();
        std::fs::write(root.join("pkg/__pycache__/d.pyc"), b"d").unwrap();
        std::fs::write(root.join(".svn/entries"), b"x").unwrap();

        let rules = IgnoreRules::from_patterns(DEFAULT_GLOBAL_IGNORES);
        let got: Vec<String> = files_under(&root, "newdir", &rules).into_iter().map(|(p, _, _)| p).collect();

        assert_eq!(got, vec!["newdir/a.txt".to_string(), "newdir/pkg/c.txt".to_string()]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn walk_returns_everything_when_rules_are_empty() {
        let root = std::env::temp_dir().join(format!("zgit-ignore-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), b"a").unwrap();
        // 显式空值 = 关掉忽略（客户端配置里写成 `global-ignores =`）
        assert_eq!(files_under(&root, "d", &IgnoreRules::from_patterns("")).len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }
}
