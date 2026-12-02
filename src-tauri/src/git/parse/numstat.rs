//! `--numstat` + `--name-status`（`-z`）合并解析（架构文档 §A4、P0-5/P0-11）。
//!
//! 实测结论（决定了这里为什么是「两段输出合并」而不是一个命令）：
//! `git show --numstat --name-status -z` **只会打印 name-status**（git 的
//! `output_format` 是 `else if` 链，numstat 被 name-status 抢占），
//! 因此 `commit.rs` / `stash.rs` 分别跑两条命令，再由本模块按下标合并。
//!
//! `-z` 下两种输出形态（实测）：
//!
//! ```text
//! numstat      : 1\t1\t路径\0                      普通文件
//!                -\t-\t二进制路径\0                二进制
//!                0\t0\t\0旧路径\0新路径\0          重命名（路径字段为空）
//! name-status  : M\0路径\0                          普通文件
//!                R100\0旧路径\0新路径\0            重命名
//! ```
//!
//! 同一份 diff 的两个输出**顺序一致**，所以按下标 zip；长度不一致时退化为按路径匹配。

use crate::models::FileChange;

use super::NUL;

/// 一条 numstat 记录。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NumStat {
    pub add: u32,
    pub del: u32,
    pub binary: bool,
    pub path: String,
    pub orig_path: Option<String>,
}

/// 一条 name-status 记录。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NameStatus {
    /// 已归一化为 M | A | D | R | U
    pub status: String,
    pub path: String,
    pub orig_path: Option<String>,
}

/// 解析 `--numstat -z` 输出。
pub fn parse_numstat(output: &str) -> Vec<NumStat> {
    let mut items: Vec<NumStat> = Vec::new();
    let tokens: Vec<&str> = output.split(NUL).collect();
    let mut i = 0usize;

    while i < tokens.len() {
        let token = tokens.get(i).copied().unwrap_or("");
        i += 1;
        if token.is_empty() || !token.contains('\t') {
            continue;
        }

        let mut parts = token.splitn(3, '\t');
        let add_raw = parts.next().unwrap_or("");
        let del_raw = parts.next().unwrap_or("");
        let path_raw = parts.next().unwrap_or("");

        let binary = add_raw == "-" || del_raw == "-";
        let add = add_raw.parse::<u32>().unwrap_or(0);
        let del = del_raw.parse::<u32>().unwrap_or(0);

        if path_raw.is_empty() {
            // 重命名：接下来两个 token 是旧路径、新路径
            let old = tokens.get(i).copied().unwrap_or("").to_string();
            let new = tokens.get(i + 1).copied().unwrap_or("").to_string();
            i += 2;
            if new.is_empty() && old.is_empty() {
                continue;
            }
            items.push(NumStat {
                add,
                del,
                binary,
                path: new,
                orig_path: if old.is_empty() { None } else { Some(old) },
            });
        } else {
            items.push(NumStat {
                add,
                del,
                binary,
                path: path_raw.to_string(),
                orig_path: None,
            });
        }
    }

    items
}

/// 解析 `--name-status -z` 输出。
pub fn parse_name_status(output: &str) -> Vec<NameStatus> {
    let mut items: Vec<NameStatus> = Vec::new();
    let tokens: Vec<&str> = output.split(NUL).collect();
    let mut i = 0usize;

    while i < tokens.len() {
        let code = tokens.get(i).copied().unwrap_or("");
        i += 1;
        if !is_status_code(code) {
            continue;
        }
        let rename = code.starts_with('R') || code.starts_with('C');
        let first = tokens.get(i).copied().unwrap_or("").to_string();
        i += 1;
        if rename {
            let second = tokens.get(i).copied().unwrap_or("").to_string();
            i += 1;
            items.push(NameStatus {
                status: normalize_status(code),
                path: second,
                orig_path: if first.is_empty() { None } else { Some(first) },
            });
        } else {
            if first.is_empty() {
                continue;
            }
            items.push(NameStatus {
                status: normalize_status(code),
                path: first,
                orig_path: None,
            });
        }
    }

    items
}

/// 合并两段输出为 `FileChange` 列表（`staged` 由调用方决定）。
pub fn merge(numstat_output: &str, name_status_output: &str) -> Vec<FileChange> {
    let stats = parse_numstat(numstat_output);
    let names = parse_name_status(name_status_output);

    // 以 name-status 为主（状态字母权威），numstat 提供行数；顺序一致时按下标对齐
    let same_shape = stats.len() == names.len();
    let mut out: Vec<FileChange> = Vec::with_capacity(names.len().max(stats.len()));

    for (idx, name) in names.iter().enumerate() {
        let stat = if same_shape {
            stats.get(idx)
        } else {
            stats.iter().find(|s| {
                s.path == name.path
                    || (name.orig_path.is_some() && s.orig_path == name.orig_path)
            })
        };
        // 二进制文件不给行数（前端渲染 `+?`，不能显示成 `+0`）
        let (add, del) = match stat {
            Some(s) if s.binary => (None, None),
            Some(s) => (Some(s.add), Some(s.del)),
            None => (None, None),
        };
        out.push(FileChange {
            path: name.path.clone(),
            orig_path: name.orig_path.clone().or_else(|| stat.and_then(|s| s.orig_path.clone())),
            status: name.status.clone(),
            add,
            del,
            binary: stat.map(|s| s.binary).unwrap_or(false),
            staged: false,
        });
    }

    // 只有 numstat 的情况（极少：调用方只跑了 numstat）
    if out.is_empty() {
        for stat in stats {
            let (add, del) = if stat.binary { (None, None) } else { (Some(stat.add), Some(stat.del)) };
            out.push(FileChange {
                path: stat.path,
                orig_path: stat.orig_path,
                status: "M".to_string(),
                add,
                del,
                binary: stat.binary,
                staged: false,
            });
        }
    }

    out
}

/// 判断 token 是否是 name-status 的状态码（`M` / `R100` / `C075` / `A` / `D` / `T` / `U` / `X`）。
fn is_status_code(token: &str) -> bool {
    let mut chars = token.chars();
    let first = match chars.next() {
        Some(c) => c,
        None => return false,
    };
    if !matches!(first, 'A' | 'C' | 'D' | 'M' | 'R' | 'T' | 'U' | 'X' | 'B') {
        return false;
    }
    let rest = &token[first.len_utf8()..];
    rest.is_empty() || rest.chars().all(|c| c.is_ascii_digit())
}

/// git 状态字母 → 前端约定的 M/A/D/R/U。
fn normalize_status(code: &str) -> String {
    let letter = code.chars().next().unwrap_or('M');
    match letter {
        'A' => "A",
        'D' => "D",
        'R' | 'C' => "R",
        'U' => "U",
        _ => "M",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_and_binary_numstat() {
        let out = concat!(
            "-\t-\tbin.dat\0",
            "3\t0\t子 目录/文件 one.txt\0",
            "12\t7\tsrc/main.rs\0",
        );
        let stats = parse_numstat(out);
        assert_eq!(stats.len(), 3);
        assert!(stats[0].binary);
        assert_eq!(stats[0].add, 0);
        assert_eq!(stats[0].path, "bin.dat");
        assert_eq!(stats[1].path, "子 目录/文件 one.txt");
        assert_eq!(stats[1].add, 3);
        assert_eq!(stats[2].del, 7);
    }

    #[test]
    fn parses_rename_numstat_with_empty_path_field() {
        // 实测形态：`0\t0\t\0old\0new\0`
        let out = "0\t0\t\0old.txt\0new name.txt\0";
        let stats = parse_numstat(out);
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].add, 0);
        assert_eq!(stats[0].path, "new name.txt");
        assert_eq!(stats[0].orig_path.as_deref(), Some("old.txt"));
    }

    #[test]
    fn parses_name_status_with_renames_and_deletes() {
        let out = concat!(
            "M\0bin.dat\0",
            "R100\0old.txt\0new name.txt\0",
            "A\0新增.md\0",
            "D\0gone.txt\0",
        );
        let items = parse_name_status(out);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].status, "M");
        assert_eq!(items[1].status, "R");
        assert_eq!(items[1].path, "new name.txt");
        assert_eq!(items[1].orig_path.as_deref(), Some("old.txt"));
        assert_eq!(items[2].status, "A");
        assert_eq!(items[3].status, "D");
    }

    #[test]
    fn merges_by_index_when_shapes_match() {
        let stat = "-\t-\tbin.dat\0\
                    1\t1\t子 目录/文件 one.txt\0\
                    0\t0\t\0old.txt\0new name.txt\0";
        let names = "M\0bin.dat\0\
                     M\0子 目录/文件 one.txt\0\
                     R100\0old.txt\0new name.txt\0";
        let files = merge(stat, names);
        assert_eq!(files.len(), 3);
        assert!(files[0].binary);
        assert_eq!(files[0].add, None, "二进制文件不给行数");
        assert_eq!(files[0].status, "M");
        assert_eq!(files[1].add, Some(1));
        assert_eq!(files[1].del, Some(1));
        assert_eq!(files[2].status, "R");
        assert_eq!(files[2].orig_path.as_deref(), Some("old.txt"));
        assert!(files.iter().all(|f| !f.staged), "提交里的文件不涉及暂存标记");
    }

    #[test]
    fn merges_by_path_when_lengths_differ() {
        // numstat 少了一条（例如某个文件被 diff-filter 过滤掉）
        let stat = "5\t2\tsrc/a.rs\0";
        let names = "M\0src/a.rs\0\
                     D\0src/b.rs\0";
        let files = merge(stat, names);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].add, Some(5));
        assert_eq!(files[1].status, "D");
        assert_eq!(files[1].add, None, "没有 numstat 记录的文件行数未知");
    }

    #[test]
    fn falls_back_to_numstat_only() {
        let files = merge("2\t3\tsolo.txt\0", "");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "solo.txt");
        assert_eq!(files[0].add, Some(2));
        assert_eq!(files[0].del, Some(3));
        assert_eq!(files[0].status, "M");
    }

    #[test]
    fn empty_inputs_produce_empty_list() {
        assert!(merge("", "").is_empty());
        assert!(parse_numstat("").is_empty());
        assert!(parse_name_status("").is_empty());
    }

    #[test]
    fn maps_type_change_and_copy_to_expected_letters() {
        let names = "T\0link\0\
                     C075\0src.txt\0copy.txt\0\
                     U\0conflict.txt\0";
        let items = parse_name_status(names);
        assert_eq!(items[0].status, "M");
        assert_eq!(items[1].status, "R");
        assert_eq!(items[2].status, "U");
    }
}
