//! 分支切换与新建（架构文档 §A3.1 #26/#27、P0-2）。
//!
//! 分支名校验用**本地纯函数**实现 git `check-ref-format` 的核心规则：
//! 不额外起进程，报错文案可以更具体（`INVALID_BRANCH_NAME` 的唯一来源）。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::paths::repo_dir;

/// 切换分支：`git switch <branch>`。
pub fn checkout_branch(repo: &str, branch: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = branch.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "分支名不能为空"));
    }

    let out = GitRunner::run_write(&dir, &["switch", name], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }

    let stderr = out.stderr.to_lowercase();
    let message = if stderr.contains("did not match any file(s) known to git") || stderr.contains("invalid reference")
    {
        "这个分支已经不存在了"
    } else if stderr.contains("would be overwritten") || stderr.contains("please commit your changes or stash") {
        "工作区有未提交的改动，会被切换覆盖；请先提交或贮藏"
    } else if stderr.contains("already on") {
        "已经在这个分支上"
    } else {
        "切换分支失败"
    };

    let error = AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone());
    if stderr.contains("already on") {
        return Ok(());
    }
    Err(error)
}

/// 新建分支并切过去：`git switch -c <name> [base]`。
pub fn create_branch(repo: &str, name: &str, base: Option<&str>) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let branch = name.trim();
    validate_branch_name(branch)?;

    if branch_exists(&dir, branch)? {
        return Err(AppError::new(ErrCode::BranchExists, "同名分支已存在").with_detail(branch));
    }

    let base = base.map(str::trim).filter(|value| !value.is_empty());
    let out = match base {
        Some(base) => GitRunner::run_write(&dir, &["switch", "-c", branch, base], None, LOCAL_TIMEOUT)?,
        None => GitRunner::run_write(&dir, &["switch", "-c", branch], None, LOCAL_TIMEOUT)?,
    };

    if out.ok() {
        return Ok(());
    }
    if out.stderr.to_lowercase().contains("already exists") {
        return Err(AppError::new(ErrCode::BranchExists, "同名分支已存在").with_detail(out.stderr));
    }
    Err(GitRunner::failure("switch", &out))
}

/// 本地分支是否已存在（`show-ref --verify --quiet`）。
fn branch_exists(repo: &Path, name: &str) -> Result<bool, AppError> {
    let reference = format!("refs/heads/{name}");
    let out = GitRunner::run(
        repo,
        &["show-ref", "--verify", "--quiet", reference.as_str()],
        None,
        LOCAL_TIMEOUT,
    )?;
    Ok(out.ok())
}

/* ==================== v0.6 侧栏右键：改名 / 删除 / 检出远端 ==================== */

/// 重命名本地分支：`git branch -m <from> <to>`（不切换，当前分支也能改）。
pub fn rename_branch(repo: &str, from: &str, to: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let old = from.trim();
    let new = to.trim();
    if old.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "原分支名不能为空"));
    }
    validate_branch_name(new)?;
    if old == new {
        return Ok(());
    }
    if branch_exists(&dir, new)? {
        return Err(AppError::new(ErrCode::BranchExists, "同名分支已存在").with_detail(new));
    }

    let out = GitRunner::run_write(&dir, &["branch", "-m", old, new], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let stderr = out.stderr.to_lowercase();
    let message = if stderr.contains("already exists") {
        "同名分支已存在"
    } else if stderr.contains("no branch named") || stderr.contains("not found") {
        "这个分支已经不存在了"
    } else {
        "重命名分支失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/// 删除本地分支：`git branch -d|-D <name>`。
///
/// `force = false` 时 git 会拒绝「还没合并」的分支 —— 这是故意的：
/// 前端据此把「确认删除」讲清楚（有未合并提交要先选强制）。
pub fn delete_branch(repo: &str, name: &str, force: bool) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let branch = name.trim();
    if branch.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "分支名不能为空"));
    }

    let flag = if force { "-D" } else { "-d" };
    /*
     * `--` 之后才是名字：分支名由前端从 refs 列表传来，正常不会以 `-` 开头，
     * 但「名字被 git 当成选项」是这一层唯一的口子（`git branch -d -f` 会变成删错东西
     * 或删不掉），加上分隔符之后语义就只剩「删这个名字」。
     */
    let out = GitRunner::run_write(&dir, &["branch", flag, "--", branch], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let stderr = out.stderr.to_lowercase();
    let code = if stderr.contains("not fully merged") {
        ErrCode::BranchNotMerged
    } else {
        ErrCode::GitFailed
    };
    let message = if stderr.contains("checked out at") || stderr.contains("cannot delete branch") {
        "不能删除当前正在使用的分支，先切到别的分支"
    } else if code == ErrCode::BranchNotMerged {
        "这个分支还有没合并的提交；确认不要了就强制删除"
    } else if stderr.contains("not found") {
        "这个分支已经不存在了"
    } else {
        "删除分支失败"
    };
    Err(AppError::new(code, message).with_detail(out.stderr.clone()))
}

/// 删除分支前的判据：这条分支上有几个提交**还没进当前 HEAD**。
///
/// 为什么单独一条命令，而不是塞进 `get_refs` 的 `Branch`：
/// `for-each-ref` 一次进程拿不到「相对 HEAD 的未合并数」，逐分支 `rev-list` 会让侧栏
/// 在 30 个分支的仓库里多起 30 个进程（架构文档 §A7 明确禁止）。而这个判据只在
/// 「打开删除弹窗」时用一次 —— 按需查，代价只有一次进程。
///
/// `merged` 就是 `git branch -d` 会不会放行：它的判据与上游无关，
/// 只看「分支 tip 是不是 HEAD 的祖先」，所以这里也不能拿 `ahead`（相对上游）来代替。
pub fn delete_preview(repo: &str, name: &str) -> Result<crate::models::BranchDeletePreview, AppError> {
    let dir = repo_dir(repo)?;
    let branch = name.trim();
    if branch.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "分支名不能为空"));
    }
    if !branch_exists(&dir, branch)? {
        return Err(AppError::new(ErrCode::GitFailed, "这个分支已经不存在了").with_detail(branch));
    }

    // `HEAD..<branch>` = 分支里有、HEAD 里没有的提交数。已合并时就是 0。
    let out = GitRunner::run(
        &dir,
        &["rev-list", "--count", "HEAD..", &format!("refs/heads/{branch}")],
        None,
        LOCAL_TIMEOUT,
    )?;
    if !out.ok() {
        return Err(GitRunner::failure("rev-list --count", &out));
    }
    let unmerged = out.text().trim().parse::<u32>().unwrap_or(0);
    Ok(crate::models::BranchDeletePreview {
        unmerged,
        merged: unmerged == 0,
    })
}

/// 删除远端分支：`git push <remote> :refs/heads/<branch>`。
///
/// **调用方必须先删本地、再调这条**：反过来的话，远端没了而本地还在，
/// 用户看到的是一个「删了一半」的分支，比单纯失败更难解释（见 DeleteBranchModal）。
pub fn delete_remote_branch(repo: &str, remote: &str, branch: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = branch.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "分支名不能为空"));
    }
    let remote = remote.trim();
    if remote.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有指定远端"));
    }

    let refspec = format!(":refs/heads/{name}");
    let out = GitRunner::run_write(
        &dir,
        &["push", remote, refspec.as_str()],
        None,
        crate::git_runner::NETWORK_TIMEOUT,
    )?;
    if out.ok() {
        return Ok(());
    }

    let stderr = out.stderr.to_lowercase();
    /*
     * 保护分支 / pre-receive hook 是最常见的「删不掉」：stderr 里只有 hook 名，
     * 必须翻译成中文下一步。其余（认证、网络）交给 `GitRunner::failure` 的分类。
     *
     * 不单独处理「远端本来就没有这条分支」：git 2.55 对删除不存在的 ref 只打一行
     * `warning: deleting a non-existent ref` 并返回 0（已实测），本来就是个幂等操作。
     */
    let message = if stderr.contains("pre-receive hook declined")
        || stderr.contains("protected branch")
        || stderr.contains("cannot delete")
    {
        "远端拒绝了这次删除：多半是保护分支，或这个账号没有删除权限"
    } else {
        "删除远端分支失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/// 检出远程分支：本地没有就 `git switch -c <short> --track <remote/branch>`，
/// 已有同名本地分支就直接切过去（不覆盖、不重建）。
pub fn checkout_remote_branch(repo: &str, remote_ref: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let full = remote_ref.trim();
    if full.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "远程分支名不能为空"));
    }
    // `origin/feature/x` → `feature/x`（只切第一个 `/`，远端名本身不含 `/`）
    let short = full.split_once('/').map(|(_, rest)| rest).unwrap_or(full);

    if branch_exists(&dir, short)? {
        return checkout_branch(repo, short);
    }

    let out = GitRunner::run_write(&dir, &["switch", "-c", short, "--track", full], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let stderr = out.stderr.to_lowercase();
    let message = if stderr.contains("already exists") {
        "同名本地分支已存在"
    } else if stderr.contains("invalid reference") || stderr.contains("not a valid") {
        "这个远程分支已经不存在了，先 fetch 一下"
    } else if stderr.contains("would be overwritten") || stderr.contains("please commit your changes or stash") {
        "工作区有未提交的改动，会被切换覆盖；请先提交或贮藏"
    } else {
        "检出远程分支失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/// 分支名校验（对齐 `git check-ref-format`）：
/// 空 / 空白 / 控制字符 / `~ ^ : ? * [ \` / `..` / `@{` / 单独 `@` /
/// 首字符 `-` 或 `.` / 结尾 `/` 或 `.` 或 `.lock` / 连续 `//` → 非法。
pub fn validate_branch_name(name: &str) -> Result<(), AppError> {
    let invalid = |reason: &str| {
        Err(AppError::new(ErrCode::InvalidBranchName, format!("分支名不合法：{reason}")))
    };

    if name.is_empty() {
        return invalid("不能为空");
    }
    if name.trim() != name {
        return invalid("首尾不能有空格");
    }
    if name == "@" {
        return invalid("不能只有一个 @");
    }
    if name.starts_with('-') {
        return invalid("不能以 - 开头");
    }
    if name.starts_with('.') || name.ends_with('.') {
        return invalid("不能以 . 开头或结尾");
    }
    if name.ends_with('/') {
        return invalid("不能以 / 结尾");
    }
    if name.ends_with(".lock") {
        return invalid("不能以 .lock 结尾");
    }
    if name.contains("..") {
        return invalid("不能包含 ..");
    }
    if name.contains("//") {
        return invalid("不能包含连续的 //");
    }
    if name.contains("@{") {
        return invalid("不能包含 @{");
    }
    if name.chars().any(|c| c.is_control() || c == ' ') {
        return invalid("不能包含空格或控制字符");
    }
    if name.chars().any(|c| matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')) {
        return invalid("不能包含 ~ ^ : ? * [ \\ 中的字符");
    }
    // 每个以 . 开头的组件都不合法（与 git 一致）
    if name.split('/').any(|part| part.starts_with('.')) {
        return invalid("路径段不能以 . 开头");
    }
    if name.split('/').any(str::is_empty) {
        return invalid("路径段不能为空");
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_normal_branch_names() {
        for name in ["main", "feature/x", "fix-123", "release/v0.1.0", "中文分支", "a_b.c"] {
            assert!(validate_branch_name(name).is_ok(), "{name} 应合法");
        }
    }

    #[test]
    fn rejects_empty_and_whitespace() {
        assert_eq!(validate_branch_name("").expect_err("空").code, ErrCode::InvalidBranchName);
        assert_eq!(validate_branch_name(" x").unwrap_err().code, ErrCode::InvalidBranchName);
        assert!(validate_branch_name("a b").is_err());
    }

    #[test]
    fn rejects_forbidden_characters() {
        for name in ["a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b"] {
            assert!(validate_branch_name(name).is_err(), "{name} 应非法");
        }
    }

    #[test]
    fn rejects_dot_rules() {
        assert!(validate_branch_name("..").is_err());
        assert!(validate_branch_name("a..b").is_err());
        assert!(validate_branch_name(".hidden").is_err());
        assert!(validate_branch_name("a/.hidden").is_err());
        assert!(validate_branch_name("a.").is_err());
    }

    #[test]
    fn rejects_slash_and_lock_rules() {
        assert!(validate_branch_name("a/").is_err());
        assert!(validate_branch_name("a//b").is_err());
        assert!(validate_branch_name("a.lock").is_err());
        assert!(validate_branch_name("-x").is_err());
        assert!(validate_branch_name("@").is_err());
        assert!(validate_branch_name("a@{b").is_err());
    }

    #[test]
    fn create_and_checkout_in_temp_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(output.status.success(), "git {args:?} 失败");
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);

        let path = dir.path().to_string_lossy().to_string();
        create_branch(&path, "feature/新分支", None).expect("新建分支应成功");

        let head = std::process::Command::new("git")
            .args(["symbolic-ref", "--short", "HEAD"])
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "feature/新分支");

        // 重名 → BRANCH_EXISTS
        let err = create_branch(&path, "feature/新分支", None).expect_err("重名应失败");
        assert_eq!(err.code, ErrCode::BranchExists);

        // 非法名 → INVALID_BRANCH_NAME
        let err = create_branch(&path, "bad name", None).expect_err("非法名应失败");
        assert_eq!(err.code, ErrCode::InvalidBranchName);

        // 切回 main
        checkout_branch(&path, "main").expect("切回应成功");
        let head = std::process::Command::new("git")
            .args(["symbolic-ref", "--short", "HEAD"])
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "main");
    }

    /// 造一个已提交一次的仓库，返回 (临时目录, 仓库路径字符串)。
    fn fixture() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(output.status.success(), "git {args:?} 失败");
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);
        let path = dir.path().to_string_lossy().to_string();
        (dir, path)
    }

    #[test]
    fn rename_branch_moves_it_and_keeps_head() {
        let (_dir, repo) = fixture();
        create_branch(&repo, "feat", None).expect("新建");
        rename_branch(&repo, "feat", "feat2").expect("改名应成功");

        let out = std::process::Command::new("git")
            .args(["branch", "--list"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(text.contains("feat2"), "{text}");
        assert!(!text.contains(" feat\n"), "{text}");

        // 改成已存在的名字 → BRANCH_EXISTS
        let err = rename_branch(&repo, "feat2", "main").expect_err("重名应失败");
        assert_eq!(err.code, ErrCode::BranchExists);

        // 非法名 → INVALID_BRANCH_NAME
        let err = rename_branch(&repo, "feat2", "bad name").expect_err("非法名应失败");
        assert_eq!(err.code, ErrCode::InvalidBranchName);
    }

    #[test]
    fn delete_branch_refuses_current_and_reports_unmerged() {
        let (_dir, repo) = fixture();
        create_branch(&repo, "feat", None).expect("新建");
        // 当前在 feat 上 → 拒绝
        let err = delete_branch(&repo, "feat", false).expect_err("不能删当前分支");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("正在使用"), "{}", err.message);

        checkout_branch(&repo, "main").expect("切回 main");

        // 未合并的提交：-d 拒绝、-D 通过
        std::process::Command::new("git")
            .args(["switch", "feat"])
            .current_dir(&repo)
            .status()
            .expect("switch");
        std::fs::write(std::path::Path::new(&repo).join("b.txt"), "b\n").expect("write");
        for args in [vec!["add", "-A"], vec!["commit", "-qm", "unmerged"]] {
            std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .expect("git");
        }
        std::process::Command::new("git")
            .args(["switch", "main"])
            .current_dir(&repo)
            .status()
            .expect("switch");

        let err = delete_branch(&repo, "feat", false).expect_err("-d 应拒绝未合并");
        assert_eq!(err.code, ErrCode::BranchNotMerged);
        assert!(err.message.contains("没合并"), "{}", err.message);
        delete_branch(&repo, "feat", true).expect("-D 应成功");
    }

    #[test]
    fn delete_preview_counts_commits_missing_from_head() {
        let (_dir, repo) = fixture();
        create_branch(&repo, "feat", None).expect("新建");

        // 刚建出来的分支和 main 同点 → 已合并，-d 会放行
        let preview = delete_preview(&repo, "feat").expect("预览");
        assert_eq!(preview.unmerged, 0);
        assert!(preview.merged);

        // 在 feat 上加一个提交 → 未合并 1，-d 会拒
        std::process::Command::new("git")
            .args(["switch", "feat"])
            .current_dir(&repo)
            .status()
            .expect("switch");
        std::fs::write(std::path::Path::new(&repo).join("b.txt"), "b\n").expect("write");
        for args in [vec!["add", "-A"], vec!["commit", "-qm", "unmerged"]] {
            std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .expect("git");
        }
        std::process::Command::new("git")
            .args(["switch", "main"])
            .current_dir(&repo)
            .status()
            .expect("switch");

        let preview = delete_preview(&repo, "feat").expect("预览");
        assert_eq!(preview.unmerged, 1, "feat 上有 1 个提交不在 main 里");
        assert!(!preview.merged);

        // 分支不存在 → 报「已经不存在了」，不是 0（0 会被界面读成「安全可删」）
        let err = delete_preview(&repo, "nope").expect_err("应失败");
        assert!(err.message.contains("不存在"), "{}", err.message);
    }

    #[test]
    fn delete_remote_branch_round_trip() {
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        assert!(std::process::Command::new("git")
            .args(["init", "-q", "--bare", bare.to_str().expect("utf8")])
            .status()
            .expect("init bare")
            .success());

        let (_dir, repo) = fixture();
        create_branch(&repo, "feat", None).expect("新建");
        for args in [
            vec!["remote", "add", "origin", bare.to_str().expect("utf8")],
            vec!["push", "-q", "origin", "main", "feat"],
        ] {
            assert!(std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .expect("git")
                .success());
        }

        delete_remote_branch(&repo, "origin", "feat").expect("删远端分支应成功");

        // 远端确实没有了；本地那条还在（这条命令只管远端）
        let out = std::process::Command::new("git")
            .args(["ls-remote", "--heads", "origin"])
            .current_dir(&repo)
            .output()
            .expect("ls-remote");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(!text.contains("refs/heads/feat"), "{text}");
        assert!(text.contains("refs/heads/main"), "{text}");
        assert!(branch_exists(std::path::Path::new(&repo), "feat").expect("exists"));

        // 再删一次：git 2.55 对「删一个不存在的 ref」返回 0（只打 warning），
        // 这就是幂等，不该报错。哪天要兼容旧 git 的 `remote ref does not exist`，再说。
        delete_remote_branch(&repo, "origin", "feat").expect("重复删应当幂等成功");
    }

    #[test]
    fn checkout_remote_branch_creates_local_tracking_branch() {
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        assert!(std::process::Command::new("git")
            .args(["init", "-q", "--bare", bare.to_str().expect("utf8")])
            .status()
            .expect("init bare")
            .success());

        let (_dir, repo) = fixture();
        for args in [
            vec!["remote", "add", "origin", bare.to_str().expect("utf8")],
            vec!["push", "-q", "origin", "main"],
        ] {
            assert!(std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .expect("git")
                .success());
        }
        // 让本地知道 origin/main
        assert!(std::process::Command::new("git")
            .args(["fetch", "-q", "origin"])
            .current_dir(&repo)
            .status()
            .expect("fetch")
            .success());

        // 先往远端推一个「本地没有」的分支：feat
        std::process::Command::new("git")
            .args(["switch", "-q", "-c", "feat"])
            .current_dir(&repo)
            .status()
            .expect("switch -c");
        assert!(std::process::Command::new("git")
            .args(["push", "-q", "origin", "feat"])
            .current_dir(&repo)
            .status()
            .expect("push")
            .success());
        checkout_branch(&repo, "main").expect("切回 main");
        // 本地删掉 feat，只留 origin/feat
        assert!(std::process::Command::new("git")
            .args(["branch", "-D", "feat"])
            .current_dir(&repo)
            .status()
            .expect("branch -D")
            .success());
        assert!(std::process::Command::new("git")
            .args(["fetch", "-q", "origin"])
            .current_dir(&repo)
            .status()
            .expect("fetch")
            .success());

        checkout_remote_branch(&repo, "origin/feat").expect("检出远程分支应成功");
        let out = std::process::Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "origin/feat");

        // 本地已有同名分支时只切换，不重建（upstream 不该被改）
        checkout_remote_branch(&repo, "origin/feat").expect("再次检出应成功");
        let head = std::process::Command::new("git")
            .args(["symbolic-ref", "--short", "HEAD"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "feat");
    }
}
