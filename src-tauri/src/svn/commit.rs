//! `svn commit`（M1，docs/14 §4 的 `svn_commit` / S-P0-4）。
//!
//! ## 成功判据不是退出码
//!
//! docs/13 §11.10 实测（本机 1.14.5）：
//!
//! | 输入 | 退出码 | stdout |
//! |---|---|---|
//! | 正常提交 | 0 | `Sending        a.txt` + `Committed revision 6.` |
//! | 磁盘已删、status 是 `!` 的路径 | **0** | **一个字都没有，不产生 revision** |
//! | 已版本化但无改动的路径 | **0** | 同上 |
//!
//! 所以只看退出码会「假成功」——用户以为提交了，实际什么都没进库。
//! **成功 = `exit == 0 && 解析到 'Committed revision N'`**，解析不到一律
//! `SVN_NOTHING_TO_COMMIT`（前端文案是「暂存的文件已经没有可提交的改动了」，
//! 并且**不给「重试」**：重试必然再失败一次）。
//!
//! ## 成功之后
//!
//! 提交是原子的一次 transaction → 发出的 `files` 数组就是「这次全部进库的路径」，
//! 不需要按路径对账（docs/13 §11.10 的 DTO 缺口说明）。`files_committed` 只做自检。
//!
//! ## 失败之后
//!
//! out-of-date（`E155011` / `E160028`）、他人持锁（`E195022`）、冲突未解（`E155015`）
//! 的分类在 `svn::errors`，这里只负责**不吞掉**：把它们原样抛给命令层，
//! 由前端保留暂存清单与提交信息（**绝不静默重试**，docs/14 D-3）。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::model::models::SvnCommitResult;

use super::runner::SvnRunner;

/// 提交一批路径。
///
/// `files` 必须是**工作副本相对路径**（= 前端影子清单里的那些）。
/// 空数组在这里直接拒绝：svn 对空集会**静默成功**（退 0、无输出），
/// 比报错难发现得多（docs/13 §11.10）。
///
/// ## 两个不是可选项的步骤
///
/// 1. **先 `svn add`**：未暂存区会列出所有未忽略的文件（含新建的），用户把它们
///    暂存后直接提交。但 svn 的提交列表只认「已纳入版本控制」的路径 —— 对 `?` 路径
///    直接 commit 只会得到 `E200009 not under version control`。所以先 add。
///    `--parents --depth empty --force --quiet` 是**幂等**的：已经 add 过 / 已经提交
///    过的路径退 0、无输出（实测），因此不需要先判「哪些是 `?`」（那个判不出来：
///    `svn status <未版本化目录里的文件>` 会报 W155010 not found）。
/// 2. **把「已调度的父目录」一起带上**：只 add 了子目录里的文件、不提交父目录，
///    svn 会拒（`E200009 'nd' is not known to exist ... yet its child is part of the
///    commit`）。父目录必须与子文件同一次提交。
///
/// 提交时加 `--depth empty`：目录目标只提交「目录本身」（新增那一层），
/// 不会把没暂存的兄弟文件一起吞进去 —— 这正是「只提交暂存区里的东西」的保证。
pub fn commit(cwd: &Path, files: &[String], message: &str) -> Result<SvnCommitResult, AppError> {
    if files.is_empty() {
        return Err(AppError::new(ErrCode::SvnNothingToCommit, "没有选中任何文件"));
    }
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(ErrCode::SvnFailed, "提交信息不能为空"));
    }

    let staged: Vec<String> = normalize_paths(files);
    if staged.is_empty() {
        return Err(AppError::new(ErrCode::SvnNothingToCommit, "没有选中任何文件"));
    }

    // ① 让新建的路径进入版本控制（对已版本化的路径是 no-op）
    let mut add_args: Vec<&str> = vec!["add", "--parents", "--depth", "empty", "--force", "--quiet", "--"];
    for file in &staged {
        add_args.push(file.as_str());
    }
    /*
     * 失败**不在这里报**：`!`（missing）/ `D`（已删）这类路径 add 会退非 0，
     * 但它们本来也提交不了 —— 让下面的 `svn commit` 用 svn 自己的话报错，
     * 比这里拼一句「add 失败」准得多。
     */
    let _ = SvnRunner::run(cwd, &add_args, super::LOCAL_TIMEOUT);

    // ② 父目录（仅「已调度为 added」的那些）
    let mut targets = ancestor_added_dirs(cwd, &staged);
    targets.extend(staged.iter().cloned());

    let mut args: Vec<&str> = vec!["commit", "--depth", "empty", "-m", trimmed, "--"];
    for target in &targets {
        args.push(target.as_str());
    }

    let out = SvnRunner::run(cwd, &args, super::NETWORK_TIMEOUT)?;
    if !out.ok() {
        // 分类（out-of-date / 锁 / 冲突）在 errors.rs，原文进 detail
        return Err(SvnRunner::failure("commit", &out));
    }

    let Some(revision) = parse_committed_revision(&out.stdout) else {
        /*
         * 退出码 0 但没有 `Committed revision N`：`!` 路径 / 无改动的文件会走到这里。
         * 这是**唯一**能识破「假成功」的地方（docs/13 §11.10）。
         */
        return Err(AppError::new(
            ErrCode::SvnNothingToCommit,
            "暂存的文件已经没有可提交的改动了",
        )
        .or_detail(out.stdout.trim_end().to_string()));
    };

    Ok(SvnCommitResult {
        revision,
        // 提交是原子的：发出的路径全部进库。这个数只用于自检，前端不用它对账
        files_committed: staged.len() as u32,
        conflicts: collect_conflicts(&out.stderr),
    })
}

/// 反斜杠归一 + 去重 + 去空（顺序保持，便于日志与自检对账）。
fn normalize_paths(files: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for file in files {
        let path = file.replace('\\', "/").trim().trim_start_matches("./").to_string();
        if path.is_empty() || out.contains(&path) {
            continue;
        }
        out.push(path);
    }
    out
}

/// 暂存文件路径上，**已调度为 added** 的父目录（由浅到深）。
///
/// 为什么要它：`svn add --parents` 会把新目录也调度为 added，而 svn 不允许
/// 「父目录不在本次提交里、子文件在」—— 必须一起带上（见本文件 `commit` 的注释 ②）。
fn ancestor_added_dirs(cwd: &Path, files: &[String]) -> Vec<String> {
    let out = match SvnRunner::run(cwd, &["status", "--xml"], super::LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out,
        // 读状态失败不阻断提交：没有父目录要带时，行为和以前完全一样
        _ => return Vec::new(),
    };
    let added: std::collections::BTreeSet<String> = super::status::parse_status(&out.stdout)
        .changes
        .into_iter()
        .filter(|change| change.item == "added")
        .map(|change| change.path)
        .collect();

    let mut dirs: Vec<String> = Vec::new();
    for file in files {
        let parts: Vec<&str> = file.split('/').collect();
        for depth in 1..parts.len() {
            let dir = parts[..depth].join("/");
            if added.contains(&dir) && !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    dirs.sort_by_key(|dir| dir.len());
    dirs
}

/// `Committed revision 6.` → 6。
fn parse_committed_revision(stdout: &str) -> Option<u32> {
    let lower = stdout.to_lowercase();
    let at = lower.find("committed revision ")?;
    let rest = &stdout[at + "committed revision ".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

/// stderr 里点名的冲突路径（`E155015 … remains in conflict` 之类）。
fn collect_conflicts(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let text = line.trim();
        if !text.to_lowercase().contains("conflict") {
            continue;
        }
        // `svn: E155015: Aborting commit: 'a.txt' remains in conflict` → a.txt
        if let Some(start) = text.find('\'') {
            if let Some(end) = text[start + 1..].find('\'') {
                let path = text[start + 1..start + 1 + end].replace('\\', "/");
                if !path.is_empty() && !out.iter().any(|p| p == &path) {
                    out.push(path);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_committed_revision() {
        assert_eq!(
            parse_committed_revision("Sending        a.txt\nTransmitting file data .done\nCommitted revision 6.\n"),
            Some(6)
        );
        // 中文提交信息不影响解析（只认 ASCII 片段）
        assert_eq!(parse_committed_revision("Committed revision 12.\n"), Some(12));
        // 空输出 = 没提交成功（`!` 路径 / 无改动）
        assert_eq!(parse_committed_revision(""), None);
        assert_eq!(parse_committed_revision("Sending        a.txt\n"), None);
    }

    #[test]
    fn collects_conflict_paths() {
        let stderr = "svn: E155015: Commit failed (details follow):\n\
                      svn: E155015: Aborting commit: 'a.txt' remains in conflict\n";
        assert_eq!(collect_conflicts(stderr), vec!["a.txt"]);
        assert!(collect_conflicts("svn: E170001: Authorization failed").is_empty());
    }

    #[test]
    fn rejects_empty_file_list_and_empty_message() {
        let dir = std::env::temp_dir();
        let empty = commit(&dir, &[], "msg").unwrap_err();
        assert_eq!(empty.code, ErrCode::SvnNothingToCommit, "空集提交必须前端就拦掉");
        let no_msg = commit(&dir, &["a.txt".to_string()], "   ").unwrap_err();
        assert_eq!(no_msg.code, ErrCode::SvnFailed);
    }

    // ===== 临时证据测试结束 =====

    #[test]
    fn normalize_paths_dedups_and_flips_backslashes() {
        let files = vec![
            "a\\b.txt".to_string(),
            "a/b.txt".to_string(),
            "./c.txt".to_string(),
            "  ".to_string(),
            "d.txt".to_string(),
        ];
        assert_eq!(normalize_paths(&files), vec!["a/b.txt", "c.txt", "d.txt"]);
    }

    /// 端到端：**新建目录里的新文件**，暂存后直接提交必须成功。
    ///
    /// 这条钉的是 v0.4.11 的口径（未暂存区显示所有未忽略的文件，含新建的）：
    /// 提交前要先 `svn add`，并且把「新建的父目录」一起带进这次提交 ——
    /// 只提交子文件会被 svn 拒（`E200009 'newpkg' is not known to exist ...`）。
    ///
    /// 自带临时仓库（`svnadmin create`），不碰 `tmp/svn-probe` 共享夹具；
    /// 没有 svnadmin 的机器直接跳过。
    #[test]
    fn commits_new_file_inside_new_dir() {
        use std::process::Command;

        let has_admin = Command::new("svnadmin")
            .args(["--version", "--quiet"])
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false);
        if !has_admin {
            return;
        }

        let base = std::env::temp_dir().join(format!("zgit-svn-commit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let repo = base.join("repo");
        let wc = base.join("wc");
        let url = format!("file:///{}", repo.to_string_lossy().replace('\\', "/"));

        let ok = |args: &[&str], cwd: &Path| -> bool {
            Command::new("svn")
                .args(args)
                .current_dir(cwd)
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false)
        };
        assert!(
            Command::new("svnadmin")
                .args(["create", repo.to_str().unwrap()])
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false),
            "svnadmin create 失败"
        );
        assert!(ok(&["mkdir", "--parents", "-m", "init", &format!("{url}/trunk")], &base));
        assert!(ok(&["checkout", "-q", &format!("{url}/trunk"), wc.to_str().unwrap()], &base));

        // 新目录 + 新文件：两样都是未版本化的
        std::fs::create_dir_all(wc.join("newpkg")).unwrap();
        std::fs::write(wc.join("newpkg/a.txt"), b"hello").unwrap();

        let result = commit(&wc, &["newpkg/a.txt".to_string()], "新增目录里的文件").expect("暂存即提交必须成功");
        assert!(result.revision >= 2, "必须拿到真正的 revision，实际 {}", result.revision);

        // 文件确实进库：提交后 status 里不该再有 newpkg
        let status = Command::new("svn").args(["status", "--xml"]).current_dir(&wc).output().unwrap();
        let text = String::from_utf8_lossy(&status.stdout);
        assert!(!text.contains("newpkg"), "提交后不应再有 newpkg 的变更：{text}");

        let _ = std::fs::remove_dir_all(&base);
    }

    /*
     * 旧用例 `real_commit_of_unchanged_path_is_not_a_false_success` 已作废：
     * 它钉的是「`svn commit <未版本化路径>` 必须失败」。v0.4.11 起口径变了 ——
     * 未暂存区显示所有未忽略的文件（含新建的），暂存后提交**就该成功**，
     * 由 `commit()` 先跑一次幂等的 `svn add --parents` 兜住。
     * 「退出码 0 + 没有 Committed revision = 假成功」这条判据仍在
     * `parse_committed_revision` 的单测里钉着。
     */
}
