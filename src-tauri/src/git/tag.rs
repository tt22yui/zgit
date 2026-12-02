//! 标签操作（v0.6 侧栏右键）：检出 / 推送 / 删除本地 / 删除远端。
//!
//! 为什么放在独立模块：`refs.rs` 只读不写，`branch.rs` 只碰分支；
//! 标签的四个动作都是「短命令 + 明确的失败文案」，凑在一起比塞两处好读。
//!
//! 约定：
//! - 推送 / 删除远端走 [`NETWORK_TIMEOUT`]（120s），本地增删走 [`LOCAL_TIMEOUT`]；
//! - 删除远端用 `git push <remote> :refs/tags/<tag>`（等价于 push 一个空 ref），
//!   不用 `--delete`——它在旧 git 上对标签的支持不一致；
//! - 文案里的「远端」由调用方传进来的 remote 名决定（默认 `origin`）。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT, NETWORK_TIMEOUT};
use crate::paths::repo_dir;

/// 默认远端名。
pub const DEFAULT_REMOTE: &str = "origin";

/// 标签名不能为空，也不能以 `-` 开头（其余合法性由 git 自己判定，报错原文进 detail）。
///
/// 为什么要挡 `-`：名字是直接拼进 argv 的，`checkout_tag(repo, "-f")` 会变成
/// `git checkout -f` —— git 把它当选项，**当场丢弃工作区改动**；`git tag -d -f` 同理。
/// 合法的 ref 名本来就不允许以 `-` 开头（`git check-ref-format --branch` 也拒绝），
/// 所以这里挡掉不损失任何正常输入。
fn require_name(tag: &str) -> Result<&str, AppError> {
    let name = tag.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "标签名不能为空"));
    }
    if name.starts_with('-') {
        return Err(AppError::new(ErrCode::GitFailed, "标签名不能以 - 开头").with_detail(name));
    }
    Ok(name)
}

/// 检出标签：`git checkout <tag>`。
///
/// 结果必然是**游离 HEAD**（标签不能像分支那样跟着提交走），
/// 所以顺手关掉 git 的 detachedHead 长篇提示，改由前端弹自己的提示。
pub fn checkout_tag(repo: &str, tag: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_name(tag)?;
    let out = GitRunner::run_write(
        &dir,
        &["-c", "advice.detachedHead=false", "checkout", name],
        None,
        LOCAL_TIMEOUT,
    )?;
    if out.ok() {
        return Ok(());
    }
    let stderr = out.stderr.to_lowercase();
    let message = if stderr.contains("did not match any file") || stderr.contains("invalid reference") {
        "这个标签已经不存在了"
    } else if stderr.contains("would be overwritten") || stderr.contains("please commit your changes or stash") {
        "工作区有未提交的改动，会被切换覆盖；请先提交或贮藏"
    } else {
        "检出标签失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/// 推送标签：`git push <remote> refs/tags/<tag>`。
pub fn push_tag(repo: &str, tag: &str, remote: Option<&str>) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_name(tag)?;
    let remote = remote.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(DEFAULT_REMOTE);
    let reference = format!("refs/tags/{name}");
    let out = GitRunner::run_write(&dir, &["push", remote, reference.as_str()], None, NETWORK_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(ambiguous_failure(
        "push",
        &out,
        "远端已有同名标签且指向别的提交；先删掉远端那个再推",
    ))
}

/// 统计 `git push` 输出里 `[new tag]` 的行数。
///
/// **必须两路分开数再相加**：stdout 若非空且不以换行结尾，`format!("{stdout}{stderr}")`
/// 会把 stdout 的末行与 stderr 的首行黏成一行 —— 若这两行恰好都是 `[new tag]`，
/// 拼接后只剩一条，计数少 1（P2-4）。`lines()` 按已有内容切行，不以换行结尾的最后
/// 一行照样算一行，所以分开数才不受拼接影响。
pub(crate) fn count_new_tags(stdout: &str, stderr: &str) -> u32 {
    let count_in = |text: &str| text.lines().filter(|line| line.contains("[new tag]")).count();
    (count_in(stdout) + count_in(stderr)) as u32
}

/// 删除本地标签：`git tag -d <tag>`。
pub fn delete_tag(repo: &str, tag: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_name(tag)?;
    let out = GitRunner::run_write(&dir, &["tag", "-d", "--", name], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let message = if out.stderr.to_lowercase().contains("not found") {
        "这个标签已经不存在了"
    } else {
        "删除标签失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/// 删除远端标签：`git push <remote> :refs/tags/<tag>`。
pub fn delete_remote_tag(repo: &str, tag: &str, remote: Option<&str>) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_name(tag)?;
    let remote = remote.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(DEFAULT_REMOTE);
    let reference = format!(":refs/tags/{name}");
    let out = GitRunner::run_write(&dir, &["push", remote, reference.as_str()], None, NETWORK_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(ambiguous_failure("push", &out, "远端没有这个标签，或你没有删除权限"))
}

/// 远端失败兜底：网络类错误保持 `detail` 原样（分类交给 `error::classify_stderr`）。
fn ambiguous_failure(command: &str, out: &crate::git_runner::GitOutput, hint: &str) -> AppError {
    let base = GitRunner::failure(command, out);
    if base.code == ErrCode::GitFailed {
        // 不是认证 / 非快进这类已知错误，补一句「可能是什么情况」
        return AppError::new(base.code, format!("{hint}")).or_detail(out.stderr.clone());
    }
    base
}

/// 标签是否存在（`show-ref --verify --quiet refs/tags/<tag>`）。
pub fn tag_exists(repo: &Path, tag: &str) -> Result<bool, AppError> {
    let reference = format!("refs/tags/{tag}");
    let out = GitRunner::run(repo, &["show-ref", "--verify", "--quiet", reference.as_str()], None, LOCAL_TIMEOUT)?;
    Ok(out.ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个带一个提交 + 一个标签的临时仓库。
    fn fixture() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(output.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&output.stderr));
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);
        run(&["tag", "v1"]);
        let path = dir.path().to_string_lossy().to_string();
        (dir, path)
    }

    #[test]
    fn checkout_tag_enters_detached_head() {
        let (_dir, repo) = fixture();
        checkout_tag(&repo, "v1").expect("检出标签应成功");

        let out = std::process::Command::new("git")
            .args(["symbolic-ref", "-q", "--short", "HEAD"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        // 游离 HEAD 上 symbolic-ref 会失败（退出码非 0）
        assert!(!out.status.success(), "检出标签后应处于游离 HEAD");
    }

    #[test]
    fn checkout_missing_tag_is_reported() {
        let (_dir, repo) = fixture();
        let err = checkout_tag(&repo, "nope").expect_err("不存在的标签应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    #[test]
    fn delete_tag_removes_it_and_is_idempotent_on_error() {
        let (dir, repo) = fixture();
        let path = dir.path();
        assert!(tag_exists(path, "v1").expect("exists"));
        delete_tag(&repo, "v1").expect("删除应成功");
        assert!(!tag_exists(path, "v1").expect("exists"));

        let err = delete_tag(&repo, "v1").expect_err("再删应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("已经不存在"), "{}", err.message);
    }

    #[test]
    fn empty_tag_name_is_rejected() {
        let (_dir, repo) = fixture();
        assert_eq!(delete_tag(&repo, "  ").unwrap_err().code, ErrCode::GitFailed);
        assert_eq!(checkout_tag(&repo, "").unwrap_err().code, ErrCode::GitFailed);
    }

    /// 以 `-` 开头的名字会被 git 当成选项（`git checkout -f` 直接丢工作区改动），
    /// 必须在起进程之前挡掉 —— 四个入口共用 `require_name`，这里挑两条代表路径钉住。
    #[test]
    fn tag_names_that_look_like_options_are_rejected() {
        let (_dir, repo) = fixture();
        for name in ["-f", "--orphan", "-D"] {
            let err = checkout_tag(&repo, name).expect_err("选项式名字应被拦");
            assert_eq!(err.code, ErrCode::GitFailed);
            assert!(err.message.contains("不能以 - 开头"), "{}", err.message);
            assert!(delete_tag(&repo, name).is_err());
        }
        // 正常名字不受影响
        assert!(tag_exists(std::path::Path::new(&repo), "v1").expect("exists"));
    }

    #[test]
    fn push_and_delete_remote_tag_round_trip() {
        // 本地 bare 仓库当远端，避免依赖网络
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        let status = std::process::Command::new("git")
            .args(["init", "-q", "--bare", bare.to_str().expect("utf8")])
            .status()
            .expect("init bare");
        assert!(status.success());

        let (dir, repo) = fixture();
        std::process::Command::new("git")
            .args(["remote", "add", "origin", bare.to_str().expect("utf8")])
            .current_dir(&repo)
            .status()
            .expect("remote add");

        push_tag(&repo, "v1", None).expect("推送标签应成功");
        let listed = std::process::Command::new("git")
            .args(["tag", "-l"])
            .current_dir(&bare)
            .output()
            .expect("tag -l");
        assert!(String::from_utf8_lossy(&listed.stdout).contains("v1"));

        delete_remote_tag(&repo, "v1", None).expect("删除远端标签应成功");
        let after = std::process::Command::new("git")
            .args(["tag", "-l"])
            .current_dir(&bare)
            .output()
            .expect("tag -l");
        assert!(!String::from_utf8_lossy(&after.stdout).contains("v1"));
        drop(dir);
    }

    /// P2-4：stdout 末行不以换行结尾 + stderr 首行也是 `[new tag]` 时，
    /// 「拼接后再切行」会少计 1；分开数必须得 2。
    #[test]
    fn new_tag_count_does_not_glue_stdout_and_stderr() {
        assert_eq!(
            count_new_tags(
                " * [new tag]         v1 -> v1",
                " * [new tag]         v2 -> v2\n"
            ),
            2
        );
        // 常规形态：全在 stderr
        assert_eq!(
            count_new_tags("", " * [new tag] v1 -> v1\n * [new tag] v2 -> v2\n"),
            2
        );
        // 全在 stdout（未来的 git 版本改了输出流也一样数得对）
        assert_eq!(count_new_tags(" * [new tag] v1 -> v1\n", ""), 1);
        // 没有任何新标签
        assert_eq!(count_new_tags("", "Everything up-to-date\n"), 0);
        assert_eq!(count_new_tags("", ""), 0);
        // 同样的行出现在 stderr 里但**不是** new tag（rejected / 已存在），不计
        assert_eq!(count_new_tags("", " ! [rejected]        v1 -> v1 (already exists)\n"), 0);
    }
}
