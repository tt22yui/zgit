//! `git status --porcelain=v2 --branch -z` 解析（架构文档 §A4、P0-7）。
//!
//! 格式（`-z`：条目之间用 NUL 分隔，重命名条目的原始路径跟在 NUL 之后）：
//!
//! ```text
//! # branch.oid <hash>
//! # branch.head <name>
//! # branch.upstream <upstream>
//! # branch.ab +<ahead> -<behind>
//! 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
//! 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>NUL<origPath>
//! u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
//! ? <path>
//! ! <path>
//! ```
//!
//! 注意：
//! - **`-z` 会隐含 `--no-renames`**（实测），因此工作区里的重命名会呈现为
//!   `A`（新路径）+ `D`（旧路径）两条记录；`2` 分支仍完整实现以防 git 行为变化。
//! - 路径里的空格由 `splitn` 保留；路径里的换行由 NUL 分隔天然保留。

use crate::models::FileChange;

use super::NUL;

/// `# branch.*` 头信息。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StatusHeader {
    pub branch_oid: Option<String>,
    pub branch_head: Option<String>,
    pub branch_upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
}

/// 解析结果。
#[derive(Debug, Clone, Default)]
pub struct ParsedStatus {
    pub header: StatusHeader,
    /// 已跟踪的改动 + 未跟踪文件 + 未合并冲突（统一成 `FileChange`）
    pub changes: Vec<FileChange>,
    /// 未跟踪文件路径（`?` 记录，同时也会以 `status="A"` 出现在 `changes` 里）
    pub untracked: Vec<String>,
    /// 被忽略文件路径（`!` 记录，不参与展示）
    pub ignored: Vec<String>,
}

impl ParsedStatus {
    /// 已暂存数量（索引列有改动）。
    pub fn staged_count(&self) -> u32 {
        self.changes.iter().filter(|c| c.staged).count() as u32
    }

    /// 未暂存数量（含未跟踪）。
    pub fn unstaged_count(&self) -> u32 {
        self.changes.iter().filter(|c| !c.staged).count() as u32
    }
}

/// 解析整段 `-z` 输出。
pub fn parse(output: &str) -> ParsedStatus {
    let mut status = ParsedStatus::default();
    let mut awaiting_orig_path: Option<FileChange> = None;

    for token in output.split(NUL) {
        // 重命名条目：下一个 token 必定是原始路径（git 的 `-z` 约定）
        if let Some(mut change) = awaiting_orig_path.take() {
            if !token.is_empty() {
                change.orig_path = Some(token.to_string());
            }
            status.changes.push(change);
            continue;
        }

        if token.is_empty() {
            continue;
        }

        // 头信息：`-z` 下每条以 NUL 结束；非 `-z` 时可能是 `\n` 拼在一起，两种都容错
        if token.starts_with('#') {
            for line in token.split('\n') {
                let line = line.trim_end_matches('\r').trim_start();
                if let Some(rest) = line.strip_prefix("# ") {
                    parse_header_line(rest, &mut status.header);
                }
            }
            continue;
        }

        match token.as_bytes().first().copied() {
            Some(b'1') => {
                if let Some(change) = parse_ordinary(token) {
                    status.changes.push(change);
                }
            }
            Some(b'2') => {
                if let Some(change) = parse_renamed(token) {
                    awaiting_orig_path = Some(change);
                }
            }
            Some(b'u') => {
                if let Some(change) = parse_unmerged(token) {
                    status.changes.push(change);
                }
            }
            Some(b'?') => {
                let path = token.get(2..).unwrap_or("").to_string();
                if !path.is_empty() {
                    status.untracked.push(path.clone());
                    status.changes.push(FileChange::new(path, "A", false));
                }
            }
            Some(b'!') => {
                let path = token.get(2..).unwrap_or("").to_string();
                if !path.is_empty() {
                    status.ignored.push(path);
                }
            }
            _ => {
                // 未知记录（未来 git 版本新增类型）：忽略而不是报错
            }
        }
    }

    // 末尾若有悬挂的重命名条目（输出不完整），仍然收下
    if let Some(change) = awaiting_orig_path.take() {
        status.changes.push(change);
    }

    status
}

/// 解析 `branch.oid xxx` 这类头信息。
fn parse_header_line(line: &str, header: &mut StatusHeader) {
    let mut parts = line.splitn(2, ' ');
    let key = parts.next().unwrap_or("");
    let value = parts.next().unwrap_or("").trim().to_string();
    match key {
        "branch.oid" => {
            // 空仓库时 git 会打印 "(initial)"
            if value != "(initial)" && !value.is_empty() {
                header.branch_oid = Some(value);
            }
        }
        "branch.head" => {
            if !value.is_empty() {
                header.branch_head = Some(value);
            }
        }
        "branch.upstream" => {
            if !value.is_empty() {
                header.branch_upstream = Some(value);
            }
        }
        "branch.ab" => {
            // 形如 "+2 -3"（+ 为 ahead，- 为 behind）
            for word in value.split_whitespace() {
                if let Some(num) = word.strip_prefix('+') {
                    header.ahead = num.parse().unwrap_or(0);
                } else if let Some(num) = word.strip_prefix('-') {
                    header.behind = num.parse().unwrap_or(0);
                }
            }
        }
        _ => {}
    }
}

/// `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
fn parse_ordinary(token: &str) -> Option<FileChange> {
    let fields: Vec<&str> = token.splitn(9, ' ').collect();
    if fields.len() < 9 {
        return None;
    }
    let xy = fields.get(1).copied().unwrap_or("..");
    let path = fields.get(8).copied().unwrap_or("");
    if path.is_empty() {
        return None;
    }
    let (status, staged) = map_xy(xy);
    Some(FileChange::new(path, status, staged))
}

/// `2 <XY> ... <X><score> <path>`（原始路径在下一个 NUL token）
fn parse_renamed(token: &str) -> Option<FileChange> {
    let fields: Vec<&str> = token.splitn(10, ' ').collect();
    if fields.len() < 10 {
        return None;
    }
    let xy = fields.get(1).copied().unwrap_or("..");
    let path = fields.get(9).copied().unwrap_or("");
    if path.is_empty() {
        return None;
    }
    let (status, staged) = map_xy(xy);
    Some(FileChange::new(path, status, staged))
}

/// `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
fn parse_unmerged(token: &str) -> Option<FileChange> {
    let fields: Vec<&str> = token.splitn(11, ' ').collect();
    if fields.len() < 11 {
        return None;
    }
    let path = fields.get(10).copied().unwrap_or("");
    if path.is_empty() {
        return None;
    }
    Some(FileChange::new(path, "U", false))
}

/// `XY` → (展示用状态字母, 是否已暂存)。
///
/// `X` = 索引列，`Y` = 工作区列；`.` 表示未修改。
/// `staged` 取「索引列有改动」，因此 `MM` 会归到已暂存（该路径同时有未暂存改动，
/// 这一点由状态栏计数体现，见 `status.rs` 的注释）。
fn map_xy(xy: &str) -> (String, bool) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    let staged = x != '.' && x != ' ';
    let letter = if staged { x } else { y };
    let status = match letter {
        'A' => "A",
        'D' => "D",
        'M' => "M",
        'T' => "M", // 类型变更（文件 → 符号链接等）按修改展示
        'R' => "R",
        'C' => "R", // 复制按重命名展示（同样需要 origPath）
        'U' => "U",
        '?' => "A", // 未跟踪 = 新增
        _ => "M",
    };
    (status.to_string(), staged)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_headers_and_ab() {
        let out = concat!(
            "# branch.oid 9b43b16ad2728186f9e71289a0c3ae0fbbcdc061\0",
            "# branch.head main\0",
            "# branch.upstream origin/main\0",
            "# branch.ab +1 -2\0",
        );
        let parsed = parse(out);
        assert_eq!(parsed.header.branch_head.as_deref(), Some("main"));
        assert_eq!(parsed.header.branch_upstream.as_deref(), Some("origin/main"));
        assert_eq!(parsed.header.branch_oid.as_deref(), Some("9b43b16ad2728186f9e71289a0c3ae0fbbcdc061"));
        assert_eq!(parsed.header.ahead, 1);
        assert_eq!(parsed.header.behind, 2);
        assert!(parsed.changes.is_empty());
    }

    #[test]
    fn parses_ordinary_modified_entry_with_space_in_path() {
        let out = "1 .M N... 100644 100644 100644 de980441c3ab03a8c07dda1ad27b8a11f39deb1e de980441c3ab03a8c07dda1ad27b8a11f39deb1e 子 目录/文件 one.txt\0";
        let parsed = parse(out);
        assert_eq!(parsed.changes.len(), 1);
        let change = &parsed.changes[0];
        assert_eq!(change.path, "子 目录/文件 one.txt");
        assert_eq!(change.status, "M");
        assert!(!change.staged, "X='.' 表示索引无改动");
    }

    #[test]
    fn parses_staged_and_untracked() {
        let out = concat!(
            "1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 4c6f843bc4782856eb3c95d32a47390dc97d7f90 moved.txt\0",
            "? untracked.txt\0",
        );
        let parsed = parse(out);
        assert_eq!(parsed.changes.len(), 2);
        assert_eq!(parsed.changes[0].status, "A");
        assert!(parsed.changes[0].staged);
        assert_eq!(parsed.untracked, vec!["untracked.txt".to_string()]);
        assert_eq!(parsed.changes[1].status, "A");
        assert!(!parsed.changes[1].staged);
        assert_eq!(parsed.staged_count(), 1);
        assert_eq!(parsed.unstaged_count(), 1);
    }

    #[test]
    fn parses_rename_entry_with_nul_separated_orig_path() {
        // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> R100 <new path> NUL <old path>
        let out = concat!(
            "2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.txt\0",
            "old name.txt\0",
        );
        let parsed = parse(out);
        assert_eq!(parsed.changes.len(), 1);
        let change = &parsed.changes[0];
        assert_eq!(change.path, "new name.txt");
        assert_eq!(change.orig_path.as_deref(), Some("old name.txt"));
        assert_eq!(change.status, "R");
        assert!(change.staged);
    }

    #[test]
    fn parses_unmerged_entry_as_u() {
        let out = "u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.txt\0";
        let parsed = parse(out);
        assert_eq!(parsed.changes.len(), 1);
        assert_eq!(parsed.changes[0].status, "U");
        assert_eq!(parsed.changes[0].path, "conflict.txt");
        assert!(!parsed.changes[0].staged);
    }

    #[test]
    fn ignores_ignored_entries_but_records_them() {
        let out = "! build/out.bin\0";
        let parsed = parse(out);
        assert!(parsed.changes.is_empty());
        assert_eq!(parsed.ignored, vec!["build/out.bin".to_string()]);
    }

    #[test]
    fn empty_repo_header_is_tolerated() {
        let out = "# branch.oid (initial)\0# branch.head main\0";
        let parsed = parse(out);
        assert!(parsed.header.branch_oid.is_none());
        assert_eq!(parsed.header.branch_head.as_deref(), Some("main"));
        assert_eq!(parsed.header.ahead, 0);
    }

    #[test]
    fn tolerates_newline_separated_headers() {
        // 极端兜底：某些 git 版本/包装脚本可能给出 \n 分隔的头
        let out = "# branch.head main\n# branch.ab +3 -4\0? a.txt\0";
        let parsed = parse(out);
        assert_eq!(parsed.header.branch_head.as_deref(), Some("main"));
        assert_eq!(parsed.header.ahead, 3);
        assert_eq!(parsed.header.behind, 4);
        assert_eq!(parsed.untracked, vec!["a.txt".to_string()]);
    }
}
