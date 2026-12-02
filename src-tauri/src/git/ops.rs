//! 写操作：暂存区与提交（架构文档 §A3.1 #16~#20、§A5②、P0-7/P0-8/AC-2/AC-8）。
//!
//! 所有函数都在**已持有 `write_lock`** 的前提下被调用（`lib.rs` 里 `try_begin_write`）。
//! 暂存操作成功后就地复用 `status::snapshot()` 重拉 porcelain v2，只重绘 C/D/E/F（不重拉 log）。

use std::path::Path;

use crate::error::{is_identity_missing, is_nothing_to_commit, AppError, ErrCode};
use crate::git_runner::{GitRunner, GitOutput, LOCAL_TIMEOUT};
use crate::models::{CommitResult, StatusSnapshot};
use crate::paths::repo_dir;
use crate::status;

/// 校验文件路径参数非空。
fn require_file(file: &str) -> Result<&str, AppError> {
    let trimmed = file.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "文件路径不能为空"));
    }
    Ok(file)
}

/// 批量暂存 / 取消暂存时每批塞进一条命令行的路径数。
///
/// 不是性能旋钮（每批都是一次进程），是为了不撞 Windows 的 32767 字符命令行上限：
/// 这个仓库里的路径动辄上百字符，200 条已经接近 2 万字符，再往上加余量就没了。
const PATH_BATCH: usize = 200;

/* ====================== v0.3 共同约定：可读的失败文案 ====================== */

/// 把一次 git 失败翻译成用户能看懂的错误（**不新增 `ErrCode`**）。
///
/// `GitRunner::failure()` 走 `error::failed_command()`，`GIT_FAILED` 分支的 message
/// 恒为「git 命令执行失败」——对「放弃 / 忽略 / 克隆」这类动作太模糊。这里保留
/// stderr 分类（`AUTH_REQUIRED` / `NOT_A_REPO` / `NON_FAST_FORWARD`…），只把兜底的
/// `GIT_FAILED` 文案换成人话，stderr 原文仍进 `detail`。
pub(crate) fn readable_failure(action: &str, out: &GitOutput) -> AppError {
    let err = GitRunner::failure(action, out);
    if err.code == ErrCode::GitFailed {
        AppError::new(ErrCode::GitFailed, format!("{action}失败"))
            .or_detail(format!("git {action}\n{}", out.stderr))
    } else {
        err
    }
}

/// 把前端传来的路径列表清洗一遍：去空白、去空串、去绝对路径、去重。
///
/// 绝对路径一律拒绝（`git rm --cached -- C:/x` 会被 git 当成 pathspec 报错），
/// 空列表直接失败（`GIT_FAILED "没有选中任何文件"`）。
pub(crate) fn normalize_rel_paths(files: &[String]) -> Result<Vec<String>, AppError> {
    let mut out: Vec<String> = Vec::new();
    for raw in files {
        let trimmed = raw.trim().trim_start_matches("./");
        if trimmed.is_empty() {
            continue;
        }
        // Windows 盘符（`C:`）与 POSIX 绝对路径都不接受
        let is_absolute = trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.get(1..2) == Some(":");
        if is_absolute {
            continue;
        }
        let normalized = trimmed.replace('\\', "/");
        if !out.iter().any(|item| item == &normalized) {
            out.push(normalized);
        }
    }
    if out.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中任何文件"));
    }
    Ok(out)
}

/// `git ls-files -z -- <paths…>` 的已跟踪清单（路径按 `/` 分隔、NUL 分割）。
pub(crate) fn ls_files(repo: &Path, paths: &[String]) -> Vec<String> {
    let mut args: Vec<&str> = vec!["ls-files", "-z", "--"];
    for path in paths {
        args.push(path.as_str());
    }
    match GitRunner::run(repo, &args, None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out
            .stdout
            .split('\0')
            .filter(|item| !item.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

/// 一批路径里，哪些是 git 已知的（`ls-files` 里出现过，或它的子项出现过）。
pub(crate) fn split_tracked(paths: &[String], tracked: &[String]) -> (Vec<String>, Vec<String>) {
    let mut known: Vec<String> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    for path in paths {
        let prefix = format!("{path}/");
        let hit = tracked.iter().any(|item| item == path || item.starts_with(&prefix));
        if hit {
            known.push(path.clone());
        } else {
            unknown.push(path.clone());
        }
    }
    (known, unknown)
}

/// 放弃选中文件的更改（v0.3 新增命令 `restore_files`）。
///
/// 执行顺序**不能换**（架构文档 §3.1）：
/// 1. `ls-files -z` 分类出**已跟踪**；
/// 2. 已跟踪 → `git restore --source=HEAD --staged --worktree -- <tracked…>`（索引 + 工作区回 HEAD）；
///    空仓库（unborn HEAD，无 HEAD 可解析）退化为 `git rm --cached -r -f -- <tracked…>`（不动磁盘）；
/// 3. 未跟踪 → `git clean -f -d -- <untracked…>`（**必须带 pathspec**，绝不裸 `git clean`）。
pub fn restore_files(repo: &str, files: &[String]) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let paths = normalize_rel_paths(files)?;

    let tracked_all = ls_files(&dir, &paths);
    let (tracked, untracked) = split_tracked(&paths, &tracked_all);

    if !tracked.is_empty() {
        let mut args: Vec<&str> = vec![
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--",
        ];
        for path in &tracked {
            args.push(path.as_str());
        }
        let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            if !is_unborn_head(&out) {
                return Err(readable_failure("放弃更改", &out));
            }
            // 空仓库没有 HEAD：只把索引里的条目拿掉，磁盘文件保持原样
            let mut rm_args: Vec<&str> = vec!["rm", "--cached", "-r", "-f", "--"];
            for path in &tracked {
                rm_args.push(path.as_str());
            }
            let fallback = GitRunner::run_write(&dir, &rm_args, None, LOCAL_TIMEOUT)?;
            if !fallback.ok() {
                return Err(readable_failure("放弃更改", &fallback));
            }
        }
    }

    if !untracked.is_empty() {
        let mut args: Vec<&str> = vec!["clean", "-f", "-d", "--"];
        for path in &untracked {
            args.push(path.as_str());
        }
        let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            return Err(readable_failure("放弃更改", &out));
        }
    }

    status::snapshot(&dir)
}

/// 暂存单个文件：`git add -- <file>`。
pub fn stage_file(repo: &str, file: &str) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let rel = require_file(file)?;
    let out = GitRunner::run_write(&dir, &["add", "--", rel], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("add", &out));
    }
    status::snapshot(&dir)
}

/// 取消暂存单个文件：`git restore --staged -- <file>`。
///
/// 空仓库（unborn HEAD）时 `restore` 无法解析 HEAD，退化为 `git rm --cached`。
pub fn unstage_file(repo: &str, file: &str) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let rel = require_file(file)?;
    let out = GitRunner::run_write(&dir, &["restore", "--staged", "--", rel], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return status::snapshot(&dir);
    }
    if is_unborn_head(&out) {
        let fallback = GitRunner::run_write(&dir, &["rm", "--cached", "-r", "--", rel], None, LOCAL_TIMEOUT)?;
        if fallback.ok() {
            return status::snapshot(&dir);
        }
        return Err(GitRunner::failure("rm", &fallback));
    }
    Err(GitRunner::failure("restore", &out))
}

/// 批量暂存：`git add -- <p1> … <pN>`（必要时分批），末尾只重拉一次 status。
///
/// 为什么必须有这一条：前端「多选 / 目录右键暂存」原来是选中 N 个就串行调 N 次
/// `stage_file`，而每个 IPC 里都藏着 **一次 `git add` + 一次 `git status -uall`**。
/// 195 个改动的大仓库上单次 status 就在 100ms 量级，132 个文件 = 260 多个进程
/// （Windows 进程启动本身还要 50ms 起），用户看到的就是「点一下卡半分钟」。
/// 这里把 N 次 git 压到 1 次（命令行过长时分批，每批仍是一次 git），status 只跑一次。
pub fn stage_files(repo: &str, files: &[String]) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let paths = normalize_rel_paths(files)?;
    for chunk in paths.chunks(PATH_BATCH) {
        let mut args: Vec<&str> = vec!["add", "--"];
        for path in chunk {
            args.push(path.as_str());
        }
        let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            return Err(GitRunner::failure("add", &out));
        }
    }
    status::snapshot(&dir)
}

/// 批量取消暂存：`git restore --staged -- <p1> … <pN>`（空仓库退化为 `git rm --cached`）。
pub fn unstage_files(repo: &str, files: &[String]) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let paths = normalize_rel_paths(files)?;
    for chunk in paths.chunks(PATH_BATCH) {
        let mut args: Vec<&str> = vec!["restore", "--staged", "--"];
        for path in chunk {
            args.push(path.as_str());
        }
        let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            if !is_unborn_head(&out) {
                return Err(GitRunner::failure("restore", &out));
            }
            let mut rm_args: Vec<&str> = vec!["rm", "--cached", "-r", "--"];
            for path in chunk {
                rm_args.push(path.as_str());
            }
            let fallback = GitRunner::run_write(&dir, &rm_args, None, LOCAL_TIMEOUT)?;
            if !fallback.ok() {
                return Err(GitRunner::failure("rm", &fallback));
            }
        }
    }
    status::snapshot(&dir)
}

/// 全部暂存：`git add -A`。
pub fn stage_all(repo: &str) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let out = GitRunner::run_write(&dir, &["add", "-A"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("add", &out));
    }
    status::snapshot(&dir)
}

/// 全部取消暂存：`git restore --staged -- .`（空仓库退化为 `git rm -r --cached .`）。
pub fn unstage_all(repo: &str) -> Result<StatusSnapshot, AppError> {
    let dir = repo_dir(repo)?;
    let out = GitRunner::run_write(&dir, &["restore", "--staged", "--", "."], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return status::snapshot(&dir);
    }
    if is_unborn_head(&out) {
        let fallback = GitRunner::run_write(&dir, &["rm", "-r", "--cached", "--", "."], None, LOCAL_TIMEOUT)?;
        if fallback.ok() {
            return status::snapshot(&dir);
        }
        return Err(GitRunner::failure("rm", &fallback));
    }
    Err(GitRunner::failure("restore", &out))
}

/// 提交已暂存内容：`git commit -F -`（信息走 stdin，多行/中文/引号原样保留）。
pub fn commit(repo: &str, message: &str) -> Result<CommitResult, AppError> {
    let dir = repo_dir(repo)?;
    let text = message.trim_end();
    if text.trim().is_empty() {
        return Err(AppError::new(ErrCode::NothingToCommit, "提交信息不能为空"));
    }

    // R-6：提交前检测身份，缺失时返回稳定错误码供前端渲染内联提示
    ensure_identity(&dir)?;

    let out = GitRunner::run_write(&dir, &["commit", "-F", "-"], Some(text), LOCAL_TIMEOUT)?;
    if !out.ok() {
        // 注意：`git commit` 的 "nothing to commit" 打在 **stdout**，身份报错在 stderr，
        // 因此分类必须用两路合并后的文本，detail 优先保留 stderr。
        let combined = format!("{}{}", out.stdout, out.stderr);
        if is_identity_missing(&combined) {
            return Err(identity_error(if out.stderr.trim().is_empty() { &combined } else { &out.stderr }));
        }
        if is_nothing_to_commit(&combined) {
            return Err(AppError::new(ErrCode::NothingToCommit, "暂存区为空，先暂存文件才能提交")
                .with_detail(combined));
        }
        return Err(GitRunner::failure("commit", &out));
    }

    let hash = short_head(&dir).unwrap_or_default();
    let subject = text.lines().next().unwrap_or("").trim().to_string();
    let files_committed = parse_files_changed(&out.stdout).unwrap_or(0);

    Ok(CommitResult { hash, subject, files_committed })
}

/// `git var GIT_AUTHOR_IDENT`：身份可解析即通过（比分别读 user.name/email 更准）。
fn ensure_identity(repo: &Path) -> Result<(), AppError> {
    let out = GitRunner::run(repo, &["var", "GIT_AUTHOR_IDENT"], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    if is_identity_missing(&out.stderr) {
        return Err(identity_error(&out.stderr));
    }
    // 其它原因不在这里拦，交给真正的 commit 去报
    Ok(())
}

/// R-6 的统一错误。
fn identity_error(stderr: &str) -> AppError {
    AppError::new(ErrCode::CommitIdentityMissing, "请先配置 Git 用户名与邮箱").with_detail(stderr)
}

/// 空仓库（还没有提交）时 `git restore --staged` 的特征报错。
fn is_unborn_head(out: &GitOutput) -> bool {
    // 真实 stderr 形如：`fatal: could not resolve 'HEAD'`（带引号），
    // 因此不能用 `contains("could not resolve head")` 直接匹配。
    let text = out.stderr.to_lowercase();
    let mentions_head = text.contains("head");
    (mentions_head && text.contains("could not resolve"))
        || (mentions_head && text.contains("ambiguous argument"))
        || (mentions_head && text.contains("bad revision"))
        || (mentions_head && text.contains("unknown revision"))
}

/// 当前 HEAD 短 hash。
fn short_head(repo: &Path) -> Option<String> {
    let out = GitRunner::run(repo, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() || out.text().is_empty() {
        return None;
    }
    Some(out.text().to_string())
}

/// 从 `git commit` 的 stdout 里取 "N files changed" 的 N。
fn parse_files_changed(stdout: &str) -> Option<u32> {
    let lower = stdout.to_lowercase();
    for marker in ["files changed", "file changed"] {
        let Some(pos) = lower.find(marker) else {
            continue;
        };
        let head = lower.get(..pos)?;
        let digits: String = head
            .trim_end()
            .chars()
            .rev()
            .take_while(|c| c.is_ascii_digit())
            .collect::<Vec<char>>()
            .into_iter()
            .rev()
            .collect();
        if let Ok(value) = digits.parse::<u32>() {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 在指定目录跑一条 git 命令（测试夹具用，失败即 panic）。
    fn run_in(repo: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn fixture_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "测试 用户"]);
        run(&["config", "user.email", "t@example.com"]);
        dir
    }

    #[test]
    fn stage_then_unstage_round_trip() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write");

        let staged = stage_file(&repo, "a.txt").expect("add 应成功");
        assert_eq!(staged.staged_count, 1);
        assert_eq!(staged.unstaged_count, 0);
        assert_eq!(staged.changes[0].add, Some(1), "新文件应有行数");

        let unstaged = unstage_file(&repo, "a.txt").expect("restore --staged 应成功");
        assert_eq!(unstaged.staged_count, 0);
        assert_eq!(unstaged.unstaged_count, 1, "空仓库无 HEAD 也要能取消暂存");
    }

    #[test]
    fn empty_file_path_is_rejected() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = stage_file(&repo, "  ").expect_err("应失败");
        assert!(err.message.contains("文件路径"));
    }

    /// 批量暂存：一次调用把整批都标成已暂存，且只返回一份 status。
    ///
    /// 这条守的是性能契约（前端不再逐个 `stage_file`）：少一个文件就是真机上
    /// 「一次 `git add` + 一次 `git status`」白跑，195 个改动的仓库里就是几十秒。
    #[test]
    fn stage_files_stages_the_whole_batch() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let files = vec!["a.txt".to_string(), "b.txt".to_string(), "c.txt".to_string()];
        for name in &files {
            std::fs::write(dir.path().join(name), "hello\n").expect("write");
        }

        let snapshot = stage_files(&repo, &files).expect("批量 add 应成功");
        assert_eq!(snapshot.staged_count, 3);
        assert_eq!(snapshot.unstaged_count, 0);

        let cleared = unstage_files(&repo, &files).expect("批量 restore --staged 应成功");
        assert_eq!(cleared.staged_count, 0, "空仓库无 HEAD 也要能批量取消暂存");
        assert_eq!(cleared.unstaged_count, 3);
    }

    #[test]
    fn stage_files_rejects_empty_list() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = stage_files(&repo, &[]).expect_err("空列表应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    #[test]
    fn commit_requires_message() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = commit(&repo, "   ").expect_err("应失败");
        assert_eq!(err.code, ErrCode::NothingToCommit);
    }

    #[test]
    fn commit_without_staged_content_reports_nothing_to_commit() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = commit(&repo, "feat: 空提交").expect_err("应失败");
        assert_eq!(err.code, ErrCode::NothingToCommit, "detail={:?}", err.detail);
    }

    #[test]
    fn parses_files_changed_line() {
        assert_eq!(parse_files_changed("[main abc] msg\n 2 files changed, 4 insertions(+)"), Some(2));
        assert_eq!(parse_files_changed("[main abc] msg\n 1 file changed, 1 insertion(+)"), Some(1));
        assert_eq!(parse_files_changed("nothing here"), None);
    }

    #[test]
    fn missing_repo_dir_is_path_missing() {
        let err = stage_all("D:/definitely/not/a/repo").expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    /* ---------------------- v0.3：restore_files 四例 ---------------------- */

    /// ① 改已跟踪文件 → restore 后内容回 HEAD、changes 变空。
    #[test]
    fn restore_tracked_file_goes_back_to_head() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "第一版\n").expect("write");
        run_in(dir.path(), &["add", "a.txt"]);
        run_in(dir.path(), &["commit", "-q", "-m", "init"]);

        std::fs::write(dir.path().join("a.txt"), "改坏了\n").expect("write again");
        let before = status::snapshot(dir.path()).expect("status");
        assert_eq!(before.changes.len(), 1, "应有一处改动");

        let after = restore_files(&repo, &["a.txt".to_string()]).expect("restore 应成功");
        assert!(after.changes.is_empty(), "changes 应变空：{:?}", after.changes);
        let text = std::fs::read_to_string(dir.path().join("a.txt")).expect("read");
        // 不同机器的 `core.autocrlf` 可能把换行写成 CRLF，比较时统一掉
        assert_eq!(text.replace("\r\n", "\n"), "第一版\n", "内容应回到 HEAD");
    }

    /// ② 新建未跟踪文件 → restore 后文件从磁盘消失。
    #[test]
    fn restore_untracked_file_removes_it_from_disk() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("new.txt"), "临时内容\n").expect("write");

        let after = restore_files(&repo, &["new.txt".to_string()]).expect("restore 应成功");
        assert!(after.changes.is_empty(), "changes 应变空：{:?}", after.changes);
        assert!(!dir.path().join("new.txt").exists(), "未跟踪文件应被 clean 掉");
    }

    /// ③ 空仓库（无 HEAD）暂存后 restore → 文件仍在磁盘、索引清空。
    #[test]
    fn restore_in_unborn_repo_keeps_file_on_disk() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("first.txt"), "第一个文件\n").expect("write");
        run_in(dir.path(), &["add", "first.txt"]);

        let after = restore_files(&repo, &["first.txt".to_string()]).expect("restore 应成功");
        assert_eq!(after.staged_count, 0, "索引应清空");
        assert!(dir.path().join("first.txt").exists(), "空仓库不得删磁盘文件");
    }

    /// ④ 空 `files` 返回 `GIT_FAILED`。
    #[test]
    fn restore_requires_at_least_one_file() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = restore_files(&repo, &[]).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("没有选中任何文件"), "message={}", err.message);
        // 全是空串 / 绝对路径也一样
        let err = restore_files(&repo, &["  ".to_string(), "D:/x/y.txt".to_string()]).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    #[test]
    fn normalize_rel_paths_filters_noise() {
        let out = normalize_rel_paths(&[
            "  src/a.ts ".to_string(),
            "".to_string(),
            "C:/x.txt".to_string(),
            "/abs.txt".to_string(),
            "src\\b.ts".to_string(),
            "src/a.ts".to_string(),
        ])
        .expect("应通过");
        assert_eq!(out, vec!["src/a.ts".to_string(), "src/b.ts".to_string()]);
    }

    #[test]
    fn split_tracked_recognizes_directory_prefix() {
        let tracked = vec!["src/a.ts".to_string(), "src/b.ts".to_string()];
        let paths = vec!["src".to_string(), "docs".to_string()];
        let (known, unknown) = split_tracked(&paths, &tracked);
        assert_eq!(known, vec!["src".to_string()]);
        assert_eq!(unknown, vec!["docs".to_string()]);
    }

    #[test]
    fn stage_all_marks_every_change_staged() {        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "a\n").expect("write");
        std::fs::write(dir.path().join("b.txt"), "b\n").expect("write");

        let snapshot = stage_all(&repo).expect("add -A 应成功");
        assert_eq!(snapshot.staged_count, 2);
        assert_eq!(snapshot.unstaged_count, 0);

        let cleared = unstage_all(&repo).expect("restore --staged 应成功");
        assert_eq!(cleared.staged_count, 0);
        assert_eq!(cleared.unstaged_count, 2);
    }
}
