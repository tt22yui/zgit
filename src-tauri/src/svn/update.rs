//! `svn update`（M1，docs/14 §4 的 `svn_update` / S-P0-3）。
//!
//! 两件事：跑命令 + **解析 stdout**。后者是本文件的全部难度：
//!
//! - 进度在 **stdout**（`Updating '.':` / `A    b.txt` / `D    sub\s.txt`），不在 stderr；
//! - 完成态只差两个词：有更新是 `Updated to revision 7.`，已最新是 `At revision 7.`
//!   （docs/13 §11.1 实测）—— 这是「需不需要刷界面」的唯一判据；
//! - **冲突不是错误**：`C` 行 + `Summary of conflicts:`，退出码仍是 0。
//!   所以冲突只能靠逐行字母认，不能靠退出码。
//!
//! 逐行字母的用途有两个：`conflicted` 计数给用户看，`touched` 给前端做
//! 「更新改动了哪些已暂存文件 → 移回未暂存」（docs/13 §11.9 规则 2）。

use std::path::Path;

use crate::error::AppError;
use crate::model::models::SvnUpdateReport;

use super::runner::SvnRunner;

/// 跑一次 `svn update`。
///
/// `--accept postpone`：碰到冲突**不替用户选边**（选 mine/theirs 都是替用户做决定），
/// 只把冲突留在工作区、把 `C` 报上来。`--non-interactive` 由 `SvnRunner` 强制追加。
pub fn update(cwd: &Path) -> Result<SvnUpdateReport, AppError> {
    let from_revision = super::info::svn_version_raw(cwd);

    let out = SvnRunner::run(
        cwd,
        &["update", "--accept", "postpone"],
        super::NETWORK_TIMEOUT,
    )?;
    if !out.ok() {
        return Err(SvnRunner::failure("update", &out));
    }

    Ok(parse_update(&out.stdout, from_revision))
}

/// 解析 `svn update` 的 stdout（纯函数，单测直接吃字符串）。
///
/// 样本（docs/13 §11.1 实测）：
/// ```text
/// Updating '.':
/// A    b.txt
/// D    sub\s.txt
/// Updated to revision 7.
/// ```
pub fn parse_update(stdout: &str, from_revision: String) -> SvnUpdateReport {
    let mut report = SvnUpdateReport {
        from_revision,
        // 「一条都没动」时 svn 仍会给 `At revision N`，所以 0 只是兜底（DTO 是 u32）
        to_revision: 0,
        up_to_date: false,
        updated: 0,
        added: 0,
        deleted: 0,
        conflicted: 0,
        conflicts: Vec::new(),
        touched: Vec::new(),
        current_file: String::new(),
        done: 0,
    };

    for raw in stdout.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            continue;
        }

        // 完成态：`Updated to revision 7.` / `At revision 7.`
        if let Some(rev) = parse_final_revision(line) {
            report.to_revision = rev;
            report.up_to_date = line.trim_start().starts_with("At revision");
            continue;
        }

        // 逐行字母：`A    b.txt`（一个字母 + 空格对齐 + 路径）
        let Some((letter, path)) = parse_status_line(line) else {
            continue;
        };
        report.current_file = path.clone();
        report.done += 1;
        match letter {
            'A' => report.added += 1,
            'U' => report.updated += 1,
            'D' => report.deleted += 1,
            'C' => {
                report.conflicted += 1;
                report.conflicts.push(path.clone());
            }
            // G（合并）/ E（已存在）/ R（替换）都算「动过这个文件」，进 touched 即可
            _ => {}
        }
        // `touched` 是**逐行字母命中过的全部路径**（docs/13 §11.3 的定义）：
        // 规则 2 要拿它与暂存清单求交，只有 4 个计数是判不出来的
        if !report.touched.iter().any(|p| p == &path) {
            report.touched.push(path);
        }
    }

    report
}

/// `(Updated to|At) revision N.` → N（大小写不敏感，带不带句点都认）。
fn parse_final_revision(line: &str) -> Option<u32> {
    let text = line.trim();
    let lower = text.to_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("updated to revision ") {
        rest
    } else if let Some(rest) = lower.strip_prefix("at revision ") {
        rest
    } else {
        return None;
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

/// `^([ADUGCER]) {4}(.+)$` → (字母, 路径)。路径里的反斜杠归一成正斜杠。
fn parse_status_line(line: &str) -> Option<(char, String)> {
    let mut chars = line.chars();
    let letter = chars.next()?;
    if !matches!(letter, 'A' | 'D' | 'U' | 'G' | 'C' | 'E' | 'R') {
        return None;
    }
    // 字母后必须有对齐空格（`A    b.txt`）；`Updating '.'` 这类行首字母是 U 但第二字符是 'p'，
    // 靠这一条排除掉
    let rest: String = chars.collect();
    if !rest.starts_with(' ') {
        return None;
    }
    let path = rest.trim().replace('\\', "/");
    if path.is_empty() {
        return None;
    }
    Some((letter, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_update_with_changes() {
        let stdout = "Updating '.':\nA    b.txt\nD    sub\\s.txt\nU    a.txt\nUpdated to revision 7.\n";
        let report = parse_update(stdout, "3M".to_string());
        assert_eq!(report.from_revision, "3M");
        assert_eq!(report.to_revision, 7);
        assert!(!report.up_to_date, "有更新时是 Updated to，不是 At");
        assert_eq!(report.added, 1);
        assert_eq!(report.deleted, 1);
        assert_eq!(report.updated, 1);
        assert_eq!(report.conflicted, 0);
        assert_eq!(report.done, 3);
        assert_eq!(report.touched, vec!["b.txt", "sub/s.txt", "a.txt"]);
        assert_eq!(report.current_file, "a.txt", "最后处理的路径");
    }

    #[test]
    fn parses_already_up_to_date() {
        let report = parse_update("Updating '.':\nAt revision 7.\n", "7".to_string());
        assert!(report.up_to_date, "只有 At revision 才是「已是最新」");
        assert_eq!(report.to_revision, 7);
        assert_eq!(report.done, 0);
        assert!(report.touched.is_empty());
    }

    /// 冲突**退出码仍是 0**：只能靠 `C` 行认（docs/13 §11.1 实测）。
    #[test]
    fn parses_conflicts_even_though_exit_code_is_zero() {
        let stdout = "Updating '.':\nC    a.txt\nUpdated to revision 8.\n\nSummary of conflicts:\n  Text conflicts: 1\n";
        let report = parse_update(stdout, "7".to_string());
        assert_eq!(report.conflicted, 1);
        assert_eq!(report.conflicts, vec!["a.txt"]);
        assert_eq!(report.to_revision, 8);
        // 「Summary of conflicts」这类行不能被当成状态行
        assert_eq!(report.done, 1);
    }

    #[test]
    fn ignores_non_status_lines() {
        let report = parse_update("Updating '.':\nUpdating 'sub':\nU    sub/x.txt\nAt revision 3.\n", "2".to_string());
        assert_eq!(report.done, 1, "`Updating 'sub'` 不是状态行");
        assert_eq!(report.touched, vec!["sub/x.txt"]);
    }

    /// 真实仓库（存在才跑）：在**自己的临时 checkout** 上跑一次 update。
    ///
    /// 为什么不直接在 `tmp/svn-probe/wc` 上跑（QA 复核 #2）：`svn update` 会把
    /// `!  sub` 这类缺失节点**恢复**回来，等于悄悄改掉共享夹具的已知状态；
    /// 而所有「夹具是 5 行 / 有 `!sub`」的断言都建立在那个状态上。
    /// 这里 checkout 到系统临时目录，跑完删掉 —— 与 `unversioned_subdirectory_*`
    /// 「自建自删」的写法同一口径。
    #[test]
    fn runs_real_update_on_its_own_checkout() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/repo");
        if !repo.is_dir() {
            return; // 夹具不存在（CI 上不一定 checkout tmp/）：跳过
        }
        let url = format!("file:///{}", repo.to_string_lossy().replace('\\', "/"));
        let sandbox = std::env::temp_dir().join(format!("zgit-svn-update-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sandbox);

        // `svn checkout` 是独立进程：这条用例不碰共享 WC，也就不需要 fixture_guard
        let co = std::process::Command::new("svn")
            .args(["checkout", "-q", &format!("{url}/trunk"), &sandbox.to_string_lossy().to_string()])
            .output();
        if co.map(|o| !o.status.success()).unwrap_or(true) {
            let _ = std::fs::remove_dir_all(&sandbox);
            return; // 建不出沙箱就跳过，不让用例变成环境依赖
        }

        let report = update(&sandbox).expect("svn update 应成功");
        assert!(report.to_revision >= 1, "至少要拿到 revision，实际 {}", report.to_revision);
        assert!(!report.from_revision.is_empty(), "更新前应取到 svnversion");

        let _ = std::fs::remove_dir_all(&sandbox);
        assert!(!sandbox.exists(), "沙箱必须清掉");
    }
}
