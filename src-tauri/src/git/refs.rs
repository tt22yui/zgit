//! 分支 / 远程分支 / 标签（架构文档 §A4、P0-2）。
//!
//! 一次 `for-each-ref` 进程覆盖三组 ref（禁止 `branch -vv` 逐条查询，见 §A7「大仓库 refs」）。

use std::path::Path;
use std::time::Duration;

use crate::error::AppError;
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{BranchSet, RemoteTagsResult};
use crate::parse::refs_fmt;

/// 读取全部 ref 并按三组分类。
pub fn get_refs(path: &str) -> Result<BranchSet, AppError> {
    let repo = Path::new(path);
    let format_arg = format!("--format={}", refs_fmt::REF_FORMAT);
    let out = GitRunner::run(
        repo,
        &["for-each-ref", format_arg.as_str(), "refs/heads", "refs/remotes", "refs/tags"],
        None,
        LOCAL_TIMEOUT,
    )?;
    if !out.ok() {
        return Err(GitRunner::failure("for-each-ref", &out));
    }

    let lines = refs_fmt::parse(&out.stdout);
    let (local, remote, tags) = refs_fmt::to_branch_set(&lines);
    Ok(BranchSet { local, remote, tags })
}

/// 当前分支名（`HEAD` 为 detached）；解析失败返回空串。
pub fn current_branch(repo: &Path) -> String {
    match GitRunner::run(repo, &["symbolic-ref", "--short", "-q", "HEAD"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().to_string(),
        _ => String::new(),
    }
}

/* ------------------------- 远端 tag 集合（仅查询，不落 refs） ------------------------- */

/// 查远端 tag 用的短超时：**5 秒**（不是 120s 的网络超时）。
///
/// 理由：这是「后台补充信息」，慢一点就该放弃 —— 用户只是想知道哪些 tag 只在本地，
/// 不值得为一个徽标把界面拖住，也不该在断网时卡 2 分钟。
pub const REMOTE_TAGS_TIMEOUT: Duration = Duration::from_secs(5);

/// 实际使用的超时：默认 [`REMOTE_TAGS_TIMEOUT`]，可用 `ZGIT_LS_REMOTE_MS` 覆盖。
///
/// 这个逃生口有两个用途（与 `ZGIT_HUGE_STATUS_MS` 同一约定）：
/// 1. 集成测试在 28 个 git 用例并发的机器上会被 CPU 抢占，本地 `ls-remote` 也可能超过 5s，
///    测试里设大一点就不会假红；
/// 2. 排障时想看看「慢慢等会不会成功」，可以临时放大。
pub fn remote_tags_timeout() -> Duration {
    match std::env::var("ZGIT_LS_REMOTE_MS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
    {
        Some(ms) if ms > 0 => Duration::from_millis(ms),
        _ => REMOTE_TAGS_TIMEOUT,
    }
}

/// 解析 `git ls-remote --tags --refs <remote>` 的输出：
/// 每行 `"<sha>\trefs/tags/<name>"`；顺手丢掉 `^{}`（peeled）条目。
pub fn parse_ls_remote_tags(stdout: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for line in stdout.lines() {
        let Some((_, reference)) = line.split_once('\t') else {
            continue;
        };
        let reference = reference.trim();
        let Some(name) = reference.strip_prefix("refs/tags/") else {
            continue;
        };
        if name.is_empty() || name.ends_with("^{}") {
            continue;
        }
        if !names.iter().any(|existing| existing == name) {
            names.push(name.to_string());
        }
    }
    names.sort();
    names
}

/// 远端 tag 名集合；**任何失败（无 remote / 离线 / 超时）都只是 `ok=false`，绝不抛错**。
///
/// 本函数不做缓存 —— 缓存由 `AppState` 负责（TTL + 写操作失效），
/// 这样「查一次」和「缓存多久」两件事各自可测。
pub fn get_remote_tags(repo: &str) -> RemoteTagsResult {
    let dir = Path::new(repo);
    if !dir.is_dir() {
        return RemoteTagsResult::default();
    }
    let remote_names = crate::sync::remotes(dir);
    let Some(remote) = crate::sync::pick_remote(&remote_names) else {
        // 没有 remote：`ok=false` 表示「未知」，前端因此一个徽标都不打
        return RemoteTagsResult::default();
    };
    let out = match GitRunner::run(
        dir,
        &["ls-remote", "--tags", "--refs", remote.as_str()],
        None,
        remote_tags_timeout(),
    ) {
        Ok(out) if out.ok() => out,
        Ok(out) => {
            // 常态失败（离线 / 超时 / 远端不可达）：只留一行日志，不抛错
            eprintln!("[zgit] ls-remote {remote} 失败：{}", out.stderr.trim());
            return RemoteTagsResult::default();
        }
        Err(e) => {
            eprintln!("[zgit] ls-remote {remote} 失败：{}", e.message);
            return RemoteTagsResult::default();
        }
    };
    RemoteTagsResult {
        names: parse_ls_remote_tags(&out.stdout),
        ok: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建一个带两个本地分支 + 一个标签的临时仓库。
    fn fixture_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?} 失败");
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "测试"]);
        run(&["config", "user.email", "t@example.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "feat: first"]);
        run(&["branch", "feature/x"]);
        run(&["tag", "v0.1"]);
        dir
    }

    #[test]
    fn reads_local_branches_and_tags() {
        let dir = fixture_repo();
        let path = dir.path().to_string_lossy().to_string();
        let set = get_refs(&path).expect("get_refs");
        assert_eq!(set.local.len(), 2, "local={:?}", set.local);
        assert_eq!(set.tags.len(), 1);
        assert_eq!(set.tags[0].name, "v0.1");
        let current = set.local.iter().find(|b| b.is_current).expect("应有当前分支");
        assert_eq!(current.name, "main");
        assert!(current.upstream.is_none());
        assert_eq!(current.ahead, 0);
        assert_eq!(current.behind, 0);
        assert!(!current.commit_hash.is_empty());
        assert!(set.remote.is_empty(), "没有 remote");
    }

    #[test]
    fn missing_repo_path_surfaces_as_error() {
        let err = get_refs("D:/definitely/not/a/repo").expect_err("应失败");
        // 目录不存在时进程在 spawn 阶段就失败（各平台 IO 错误不同），
        // GitRunner 统一按 PathMissing 上报，和 ops / sync / shell 的口径一致。
        assert_eq!(err.code, crate::error::ErrCode::PathMissing);
    }

    #[test]
    fn current_branch_reads_symbolic_ref() {
        let dir = fixture_repo();
        assert_eq!(current_branch(dir.path()), "main");
    }
}
