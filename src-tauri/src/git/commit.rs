//! 提交详情（架构文档 §A3.1 #11、P0-5）。
//!
//! 实测：`git show --numstat --name-status -z` 只输出 name-status，
//! 因此这里并行跑两条命令（`--numstat` 与 `--name-status`），再由
//! `parse::numstat::merge` 按下标合并。

use std::path::Path;
use std::thread;

use crate::error::AppError;
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{Commit, CommitDetail, FileChange};
use crate::parse::log_fmt::{self, DETAIL_FORMAT};
use crate::parse::numstat;

/// 读取单个提交的元信息 + 变更文件清单。
pub fn get_commit_detail(path: &str, hash: &str) -> Result<CommitDetail, AppError> {
    let repo = Path::new(path);
    let hash = hash.trim();
    if hash.is_empty() {
        return Err(AppError::git_failed("提交 hash 为空"));
    }

    // 元信息、文件清单、「是否已不在任何 ref 上」三件事并行。
    //
    // 第三条是 v1.x 补的：详情面板的「状态」行也要能说出「已丢弃」。
    // 不这么做的话，**从列表外**打开一条被 reset 丢弃的提交（最典型：详情里点父提交，
    // 跳到更老的那条；或选中态被保留、列表却因 reset / 提交换了链）会显示「已推送」——
    // 而列表行那边是靠 `Commit.orphaned` 判的，两处必须同一个口径。
    // 失败静默（`None` → 保持 `false`）：详情不能因为打不出标就返回不了。
    let (commit_result, files_result, orphaned_result) = thread::scope(|scope| {
        let commit_repo = repo;
        let files_repo = repo;
        let orphan_repo = repo;
        let commit_handle = scope.spawn(move || read_commit(commit_repo, hash));
        let files_handle = scope.spawn(move || read_files(files_repo, hash));
        let orphan_handle = scope.spawn(move || crate::log::is_orphaned(orphan_repo, hash));
        (
            commit_handle.join(),
            files_handle.join(),
            orphan_handle.join(),
        )
    });

    let (mut commit, body) = match commit_result {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err(AppError::git_failed("读取提交信息时线程异常退出")),
    };
    let files = match files_result {
        Ok(Ok(files)) => files,
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err(AppError::git_failed("读取提交文件清单时线程异常退出")),
    };
    // 判定失败 / 线程退出都降级成 false（与列表侧 `mark_orphaned` 的失败语义一致）
    commit.orphaned = matches!(orphaned_result, Ok(Some(true)));

    Ok(CommitDetail { commit, files, body })
}

/// 读取提交元信息 + 正文（复用 log 的格式常量，正文用 `DETAIL_FORMAT` 多取一列）。
///
/// 返回 `(commit, body)`：`commit.msg` 仍是首行（`%s`），`body` 是首行之后的其余内容，
/// 没有正文时为空串。首行与正文分开取，是因为**列表**只需要首行，而**详情**要整段。
pub fn read_commit(repo: &Path, rev: &str) -> Result<(Commit, String), AppError> {
    let format_arg = format!("--format={DETAIL_FORMAT}");
    let out = GitRunner::run(repo, &["log", "-1", format_arg.as_str(), rev], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("log", &out));
    }
    log_fmt::parse_detail(&out.stdout).ok_or_else(|| {
        AppError::git_failed("找不到该提交").with_detail(rev.to_string())
    })
}

/// 读取某个提交（或 `stash@{n}`）的变更文件清单。
pub fn read_files(repo: &Path, rev: &str) -> Result<Vec<FileChange>, AppError> {
    let (num_result, name_result) = thread::scope(|scope| {
        let num_handle = scope.spawn(move || {
            GitRunner::run(
                repo,
                &["show", "--numstat", "-z", "--format=", rev],
                None,
                LOCAL_TIMEOUT,
            )
        });
        let name_handle = scope.spawn(move || {
            GitRunner::run(
                repo,
                &["show", "--name-status", "-z", "--format=", rev],
                None,
                LOCAL_TIMEOUT,
            )
        });
        (num_handle.join(), name_handle.join())
    });

    let num_output = unwrap_output(num_result, "show --numstat")?;
    let name_output = unwrap_output(name_result, "show --name-status")?;
    Ok(numstat::merge(&num_output, &name_output))
}

/// 把 scoped 线程结果摊平成 stdout 文本。
fn unwrap_output(
    result: thread::Result<Result<crate::git_runner::GitOutput, AppError>>,
    command: &str,
) -> Result<String, AppError> {
    match result {
        Ok(Ok(out)) => {
            if out.ok() {
                Ok(out.stdout)
            } else {
                Err(GitRunner::failure(command, &out))
            }
        }
        Ok(Err(e)) => Err(e),
        Err(_) => Err(AppError::git_failed(format!("{command} 线程异常退出"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_hash_is_rejected() {
        let err = get_commit_detail("D:/tmp", "   ").expect_err("应失败");
        assert!(err.message.contains("hash"));
    }

    #[test]
    fn unknown_revision_reports_git_failure() {
        let dir = tempfile::tempdir().expect("tempdir");
        let err = read_commit(dir.path(), "0000000000000000000000000000000000000000").expect_err("应失败");
        // 非仓库目录会被分类成 NOT_A_REPO，仓库里找不到对象则是 GIT_FAILED
        assert!(matches!(
            err.code,
            crate::error::ErrCode::GitFailed | crate::error::ErrCode::NotARepo
        ));
    }

    /// 详情必须带回正文（v0.3.10）。
    ///
    /// 这条盯的是 `DETAIL_FORMAT` 的**列顺序**：正文是第 9 列，前面任何一列错位都会让
    /// 首行 / 作者 / 正文串到别的字段里 —— 只测 `parse_detail` 的字符串构造是发现不了的，
    /// 必须让真 git 吐一遍。
    #[test]
    fn detail_carries_commit_body() {
        use std::process::Command;

        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(
                out.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "t"]);
        run(&[
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "build:BDM_V00_01_77\n\n正文第一段\n\n正文第二段",
        ]);

        let path = repo.to_string_lossy().to_string();
        let detail = get_commit_detail(&path, "HEAD").expect("应读到详情");
        assert_eq!(detail.commit.msg, "build:BDM_V00_01_77");
        assert_eq!(detail.commit.author, "t");
        assert_eq!(detail.body, "正文第一段\n\n正文第二段");
    }
}
