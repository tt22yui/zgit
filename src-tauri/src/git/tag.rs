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

use crate::error::{AppError, ErrCode, TagConflict};
use crate::git_runner::{GitOutput, GitRunner, LOCAL_TIMEOUT, NETWORK_TIMEOUT};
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
    Err(push_failure(&dir, remote, &out))
}

/* ------------------------------ 标签冲突解析 ------------------------------ */

/// 从 `git push` 的 stderr 里取出被拒的「远端已有同名标签」名字（按出现顺序、去重）。
///
/// 形如 `! [rejected]        v0.2.1 -> v0.2.1 (already exists)`；`--tags` 一次可能
/// 拒掉多个，这里全收。解析放在后端（git 输出本就是后端的领域），前端只看错误码。
fn rejected_existing_tags(stderr: &str) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    for line in stderr.lines() {
        if !line.contains("[rejected]") || !line.contains("already exists") {
            continue;
        }
        let Some(after) = line.split("[rejected]").nth(1) else { continue };
        let Some(left) = after.split("->").next() else { continue };
        let name = left.trim().trim_start_matches("refs/tags/");
        if !name.is_empty() && !tags.iter().any(|existing| existing == name) {
            tags.push(name.to_string());
        }
    }
    tags
}

/// 解析某个 ref / 标签展开后的提交哈希（失败返回 None）。
fn rev_parse_commit(dir: &Path, rev: &str) -> Option<String> {
    let out = GitRunner::run(dir, &["rev-parse", "--verify", "--quiet", rev], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text().trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 远端某个标签的对象信息：`object` 是 ref 直接指向的对象（注解标签是 tag 对象），
/// `commit` 是展开后的提交（轻量标签没有 `^{}` 行，展开即自身）。
struct RemoteTagObject {
    commit: String,
}

/// 查远端同名标签。`Ok(None)` = 远端没有这个标签；`Err` = 连不上 / 查不了。
fn ls_remote_tag(dir: &Path, remote: &str, tag: &str) -> Result<Option<RemoteTagObject>, AppError> {
    let reference = format!("refs/tags/{tag}");
    let peeled_ref = format!("{reference}^{{}}");
    let out = GitRunner::run(
        dir,
        &["ls-remote", remote, reference.as_str(), peeled_ref.as_str()],
        None,
        NETWORK_TIMEOUT,
    )?;
    if !out.ok() {
        return Err(
            AppError::new(ErrCode::GitFailed, "读取远端标签失败").with_detail(out.stderr.clone())
        );
    }
    let mut object = String::new();
    let mut peeled = String::new();
    for line in out.stdout.lines() {
        let mut parts = line.split_whitespace();
        let (Some(sha), Some(name)) = (parts.next(), parts.next()) else { continue };
        if name == peeled_ref.as_str() {
            peeled = sha.to_string();
        } else if name == reference.as_str() {
            object = sha.to_string();
        }
    }
    if object.is_empty() {
        return Ok(None);
    }
    let commit = if peeled.is_empty() { object } else { peeled };
    Ok(Some(RemoteTagObject { commit }))
}

/// 短哈希（只用于给人看的文案）。
fn short_hash(hash: &str) -> &str {
    &hash[..hash.len().min(7)]
}

/// 标签冲突的人话说明（弹窗标题由前端 `ERROR_INFO` 给，这里补具体标签与哈希）。
fn tag_conflict_message(tag: &str, local_commit: &str, remote_commit: &str, same_commit: bool, extra: usize) -> String {
    let tail = if extra > 0 { format!("（另有 {extra} 个同名标签冲突）") } else { String::new() };
    if same_commit {
        format!(
            "标签 {tag} 在本地和远端指向同一个提交 {}，只是标签对象不同（通常是本地删掉后重新打过）{tail}",
            short_hash(remote_commit)
        )
    } else if local_commit.is_empty() || remote_commit.is_empty() {
        format!("远端已有同名标签 {tag}，但暂时无法核对两边指向的提交{tail}")
    } else {
        format!(
            "标签 {tag} 在本地指向 {}，在远端指向 {}{tail}",
            short_hash(local_commit),
            short_hash(remote_commit)
        )
    }
}

/// 把 `git push` 的「远端已有同名标签」失败解析成带结构化载荷的错误。
///
/// 判断同提交 / 异提交要做一次 `ls-remote`（比较两边展开后的提交）；`ls-remote`
/// 失败时保守归到 `TagExistsOtherCommit`（不提供一键覆盖），文案说明无法核对。
/// 返回 `None` 表示 stderr 不是标签冲突。
pub fn tag_conflict_error(dir: &Path, remote: &str, out: &GitOutput) -> Option<AppError> {
    let tags = rejected_existing_tags(&out.stderr);
    let tag = tags.first()?;
    let reference = format!("refs/tags/{tag}");
    let local_commit = rev_parse_commit(dir, &format!("{reference}^{{commit}}")).unwrap_or_default();
    let remote_commit = ls_remote_tag(dir, remote, tag)
        .ok()
        .flatten()
        .map(|info| info.commit)
        .unwrap_or_default();
    let same_commit = !local_commit.is_empty() && !remote_commit.is_empty() && local_commit == remote_commit;
    let code = if same_commit { ErrCode::TagExistsSameCommit } else { ErrCode::TagExistsOtherCommit };
    let message = tag_conflict_message(tag, &local_commit, &remote_commit, same_commit, tags.len().saturating_sub(1));
    Some(
        AppError::new(code, message)
            .with_detail(format!("git push\n{}", out.stderr))
            .with_tag_conflict(TagConflict {
                tag: tag.clone(),
                remote: remote.to_string(),
                same_commit,
                local_commit,
                remote_commit,
            }),
    )
}

/// `git push` 失败的统一包装：先识别标签冲突（需结合远端核对），其余走通用分类。
pub fn push_failure(dir: &Path, remote: &str, out: &GitOutput) -> AppError {
    if let Some(err) = tag_conflict_error(dir, remote, out) {
        return err;
    }
    GitRunner::failure("push", out)
}

/// 用本地标签覆盖远端同名标签（`git push --force <remote> refs/tags/<tag>`）。
///
/// 只服务「两边指向同一提交、只是标签对象不同」的冲突：执行前**重新核对一次远端**，
/// 远端此时若已指向别的提交（或本地标签已被挪走），直接拒绝并回
/// `TagExistsOtherCommit` —— 覆盖一个指向不同提交的远端标签等于改写历史，
/// 不能靠一键按钮悄悄做掉。远端已没有这个标签时按普通推送处理。
pub fn override_tag(repo: &str, tag: &str, remote: Option<&str>) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_name(tag)?;
    let remote = remote.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(DEFAULT_REMOTE);
    let local_commit = rev_parse_commit(&dir, &format!("refs/tags/{name}^{{commit}}")).ok_or_else(|| {
        AppError::new(ErrCode::GitFailed, format!("本地没有标签 {name}"))
    })?;
    if let Some(info) = ls_remote_tag(&dir, remote, name)? {
        if info.commit != local_commit {
            let message = tag_conflict_message(name, &local_commit, &info.commit, false, 0);
            return Err(AppError::new(ErrCode::TagExistsOtherCommit, message).with_tag_conflict(
                TagConflict {
                    tag: name.to_string(),
                    remote: remote.to_string(),
                    same_commit: false,
                    local_commit,
                    remote_commit: info.commit,
                },
            ));
        }
    }
    let reference = format!("refs/tags/{name}");
    let out = GitRunner::run_write(
        &dir,
        &["push", "--force", remote, reference.as_str()],
        None,
        NETWORK_TIMEOUT,
    )?;
    if out.ok() {
        return Ok(());
    }
    Err(ambiguous_failure("push", &out, "覆盖远端标签失败"))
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

    /// 造「工作仓库 + 本地 bare 远端」：返回 (远端临时目录, 工作目录, remote 路径)。
    ///
    /// 与 `push_and_delete_remote_tag_round_trip` 同构，抽出来给标签冲突用例复用。
    fn repo_with_bare_remote() -> (tempfile::TempDir, tempfile::TempDir, String) {
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        let status = std::process::Command::new("git")
            .args(["init", "-q", "--bare", bare.to_str().expect("utf8")])
            .status()
            .expect("init bare");
        assert!(status.success());

        let work = tempfile::tempdir().expect("tempdir");
        let repo = work.path();
        let run = |args: &[&str], env: Option<(&str, &str)>| {
            let mut cmd = std::process::Command::new("git");
            cmd.args(args).current_dir(repo);
            if let Some((key, value)) = env {
                cmd.env(key, value);
            }
            let output = cmd.output().expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output
        };
        run(&["init", "-q", "-b", "main"], None);
        run(&["config", "user.name", "t"], None);
        run(&["config", "user.email", "t@e.com"], None);
        run(&["remote", "add", "origin", bare.to_str().expect("utf8")], None);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        run(&["add", "-A"], None);
        run(&["commit", "-qm", "init"], None);
        (remote_dir, work, bare.to_string_lossy().to_string())
    }

    /// 在工作仓库里重建同名注解标签（换一个 tagger 时间，保证对象 SHA 必变）。
    fn recreate_annotated_tag(repo: &std::path::Path, tag: &str, date: &str, target: &str) {
        // 先尽力删旧标签（首次创建时它还不存在，删失败不算错）
        let _ = std::process::Command::new("git")
            .args(["tag", "-d", tag])
            .current_dir(repo)
            .output();
        let mut cmd = std::process::Command::new("git");
        cmd.args(["tag", "-a", tag, "-m", "重建标签", target])
            .current_dir(repo)
            .env("GIT_COMMITTER_DATE", date);
        let output = cmd.output().expect("spawn git");
        assert!(
            output.status.success(),
            "git tag -a {tag} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn rev_parse(dir: &std::path::Path, rev: &str) -> String {
        let output = std::process::Command::new("git")
            .args(["rev-parse", "--verify", rev])
            .current_dir(dir)
            .output()
            .expect("spawn git");
        assert!(output.status.success(), "rev-parse {rev} 失败");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn parses_rejected_existing_tag_lines() {
        let stderr = "\
To https://github.com/tt22yui/zfook.git
 ! [rejected]        v0.2.1 -> v0.2.1 (already exists)
 ! [rejected]        v0.2.1 -> v0.2.1 (already exists)
error: failed to push some refs to 'https://github.com/tt22yui/zfook.git'";
        assert_eq!(rejected_existing_tags(stderr), vec!["v0.2.1".to_string()]);
        // 普通的 non-fast-forward 被拒不算标签冲突
        assert!(rejected_existing_tags(" ! [rejected] main -> main (non-fast-forward)").is_empty());
    }

    /// 本地删掉标签、在同一提交上重新打 —— 对象 SHA 不同但展开提交相同：
    /// 必须得到 `TagExistsSameCommit`，而不是「远端有本地没有的提交」。
    #[test]
    fn push_tag_reports_same_commit_tag_rebuild() {
        let (_remote, work, _bare) = repo_with_bare_remote();
        let repo = work.path().to_string_lossy().to_string();
        let path = work.path();
        let head = rev_parse(path, "HEAD");
        recreate_annotated_tag(path, "v1", "2026-01-01T00:00:00+0800", "HEAD");
        let original = rev_parse(path, "refs/tags/v1"); // annotated tag 对象 SHA
        push_tag(&repo, "v1", None).expect("首次推送标签应成功");

        // 同一提交重建（tagger 时间不同 → 新对象 SHA）
        recreate_annotated_tag(path, "v1", "2026-01-02T00:00:00+0800", "HEAD");
        let rebuilt = rev_parse(path, "refs/tags/v1");
        assert_ne!(original, rebuilt, "重建后的标签对象 SHA 应不同");
        assert_eq!(
            rev_parse(path, "refs/tags/v1^{commit}"),
            head,
            "重建只换标签对象、不换提交"
        );

        let err = push_tag(&repo, "v1", None).expect_err("同名标签冲突应失败");
        assert_eq!(err.code, ErrCode::TagExistsSameCommit);
        let conflict = err.tag_conflict.expect("应带结构化标签冲突");
        assert_eq!(conflict.tag, "v1");
        assert_eq!(conflict.remote, "origin");
        assert!(conflict.same_commit);
        assert_eq!(conflict.local_commit, conflict.remote_commit);
        assert_eq!(conflict.local_commit, rev_parse(path, "HEAD"));
        assert!(err.detail.unwrap_or_default().contains("already exists"));
    }

    /// 同名标签指向两个不同提交：必须得到 `TagExistsOtherCommit`，且 `override_tag`
    /// 拒绝覆盖（远端的指向不能被悄悄改写）。
    #[test]
    fn push_tag_reports_other_commit_conflict_and_override_refuses() {
        let (_remote, work, bare) = repo_with_bare_remote();
        let repo = work.path().to_string_lossy().to_string();
        let path = work.path();
        recreate_annotated_tag(path, "v2", "2026-01-01T00:00:00+0800", "HEAD");
        let first_object = rev_parse(path, "refs/tags/v2");
        push_tag(&repo, "v2", None).expect("首次推送标签应成功");

        // 再提交一个，把本地 v2 挪到新提交上
        std::fs::write(path.join("b.txt"), "b\n").expect("write");
        for args in [&["add", "-A"][..], &["commit", "-qm", "second"][..]] {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(path)
                .output()
                .expect("spawn git");
            assert!(output.status.success());
        }
        recreate_annotated_tag(path, "v2", "2026-01-02T00:00:00+0800", "HEAD");

        let err = push_tag(&repo, "v2", None).expect_err("异提交标签冲突应失败");
        assert_eq!(err.code, ErrCode::TagExistsOtherCommit);
        let conflict = err.tag_conflict.expect("应带结构化标签冲突");
        assert!(!conflict.same_commit);
        assert_ne!(conflict.local_commit, conflict.remote_commit);

        let refused = override_tag(&repo, "v2", None).expect_err("指向不同提交时不允许覆盖");
        assert_eq!(refused.code, ErrCode::TagExistsOtherCommit);
        // 远端仍是原来的对象，没有被 force 改写
        assert_eq!(first_object, rev_parse(std::path::Path::new(&bare), "refs/tags/v2"));
    }

    /// `override_tag`：同提交冲突时把远端标签换成本地对象，之后普通推送不再被拒。
    #[test]
    fn override_tag_replaces_same_commit_remote_tag() {
        let (_remote, work, bare) = repo_with_bare_remote();
        let repo = work.path().to_string_lossy().to_string();
        let path = work.path();
        recreate_annotated_tag(path, "v1", "2026-01-01T00:00:00+0800", "HEAD");
        let original = rev_parse(path, "refs/tags/v1");
        push_tag(&repo, "v1", None).expect("首次推送标签应成功");

        recreate_annotated_tag(path, "v1", "2026-01-02T00:00:00+0800", "HEAD");
        let rebuilt = rev_parse(path, "refs/tags/v1");
        assert_ne!(original, rebuilt);

        override_tag(&repo, "v1", None).expect("同提交覆盖应成功");
        // 在裸仓库里解析远端 ref：对象已换成本地重建后的那个
        assert_eq!(rebuilt, rev_parse(std::path::Path::new(&bare), "refs/tags/v1"));
        // 覆盖后普通推送回到成功
        push_tag(&repo, "v1", None).expect("覆盖后推送应成功");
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
