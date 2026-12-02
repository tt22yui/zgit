//! 贮藏读取（架构文档 §A3.1 #12/#13、P0-11）。
//!
//! 一期只做读侧（`get_stash_list` / `get_stash_detail`）；写侧（push / pop）在 T3。
//!
//! 两个格式细节：
//! - `%gd` 是 `stash@{n}`，序号从里面解析；
//! - `%gs` 有两种形态：无 `-m` 的 `WIP on <branch>: <hash> <subject>`，
//!   带 `-m` 的 `On <branch>: <msg>`（§B5-4）。

use std::path::Path;

use crate::error::{is_nothing_to_stash, AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{Stash, StashDetail, StashPopResult, StashPushResult};
use crate::parse::FIELD_SEP;
use crate::paths::repo_dir;

/// `stash list` 的格式串：序号 / reflog 主题 / 时间。
const STASH_LIST_FORMAT: &str = "%gd\x1f%gs\x1f%aI";
/// 单条贮藏详情用的格式串。
const STASH_DETAIL_FORMAT: &str = "%gs\x1f%aI";
/// 补文件数时的并发上限。
const FILE_COUNT_CHUNK: usize = 8;

/// 贮藏列表（含文件数；文件数按批并行补齐）。
pub fn get_stash_list(path: &str) -> Result<Vec<Stash>, AppError> {
    let repo = Path::new(path);
    let format_arg = format!("--format={STASH_LIST_FORMAT}");
    let out = GitRunner::run(repo, &["stash", "list", format_arg.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("stash", &out));
    }

    let mut stashes: Vec<Stash> = out.lines().filter_map(parse_stash_line).collect();
    fill_file_counts(repo, &mut stashes);
    Ok(stashes)
}

/// 单条贮藏详情（含文件清单）。
pub fn get_stash_detail(path: &str, index: u32) -> Result<StashDetail, AppError> {
    let repo = Path::new(path);
    let stash = read_stash(repo, index)?;
    let files = read_stash_files(repo, index);
    Ok(StashDetail { stash, files })
}

/// 解析一行 `stash list` 输出。
pub fn parse_stash_line(line: &str) -> Option<Stash> {
    let fields: Vec<&str> = line.split(FIELD_SEP).collect();
    let selector = fields.first().copied().unwrap_or("");
    let index = parse_stash_index(selector)?;
    let subject = fields.get(1).copied().unwrap_or("");
    let ts = fields.get(2).copied().unwrap_or("").trim().to_string();
    let (branch, base, msg) = parse_stash_subject(subject);
    Some(Stash { index, msg, branch, base, ts, file_count: 0 })
}

/// `stash@{12}` → `12`。
pub fn parse_stash_index(selector: &str) -> Option<u32> {
    let start = selector.find('{')? + 1;
    let end = selector.rfind('}')?;
    if end <= start {
        return None;
    }
    selector.get(start..end)?.trim().parse::<u32>().ok()
}

/// 解析 `%gs` → `(branch, base, msg)`。
///
/// git 的 refname 不允许含 `:`，所以按**第一个** `": "` 切分是安全的。
pub fn parse_stash_subject(subject: &str) -> (String, String, String) {
    let text = subject.trim();
    let (rest, with_hash) = if let Some(rest) = text.strip_prefix("WIP on ") {
        (rest, true)
    } else if let Some(rest) = text.strip_prefix("On ") {
        (rest, false)
    } else {
        return (String::new(), String::new(), text.to_string());
    };

    let (branch, tail) = match rest.find(": ") {
        Some(idx) => (
            rest.get(..idx).unwrap_or("").trim().to_string(),
            rest.get(idx + 2..).unwrap_or("").trim().to_string(),
        ),
        None => (String::new(), rest.trim().to_string()),
    };

    if !with_hash {
        return (branch, String::new(), tail);
    }

    // `WIP on main: 7a80c27 chore: xxx` → base = 7a80c27, msg = chore: xxx
    let mut parts = tail.splitn(2, ' ');
    let maybe_hash = parts.next().unwrap_or("");
    let rest = parts.next().unwrap_or("").trim();
    if looks_like_short_hash(maybe_hash) {
        (branch, maybe_hash.to_string(), rest.to_string())
    } else {
        (branch, String::new(), tail)
    }
}

/// 7~40 位十六进制（短 hash）。
fn looks_like_short_hash(text: &str) -> bool {
    (7..=40).contains(&text.len()) && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// `stash@{n}`。
fn stash_selector(index: u32) -> String {
    format!("stash@{{{index}}}")
}

/// 读单条贮藏（不取文件清单）。
fn read_stash(repo: &Path, index: u32) -> Result<Stash, AppError> {
    let selector = stash_selector(index);
    let format_arg = format!("--format={STASH_DETAIL_FORMAT}");
    let out = GitRunner::run(repo, &["log", "-1", format_arg.as_str(), &selector], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("log", &out));
    }

    let text = out.text().to_string();
    let mut fields = text.split(FIELD_SEP);
    let subject = fields.next().unwrap_or("");
    let ts = fields.next().unwrap_or("").trim().to_string();
    let (branch, base, msg) = parse_stash_subject(subject);
    let base = if base.is_empty() {
        short_parent(repo, &selector).unwrap_or_default()
    } else {
        base
    };

    Ok(Stash {
        index,
        msg,
        branch,
        base,
        ts,
        file_count: count_files(repo, index),
    })
}

/// `stash@{n}^` 的短 hash（`%gs` 里没有 base 时的兜底，§B5-4）。
fn short_parent(repo: &Path, selector: &str) -> Option<String> {
    let parent = format!("{selector}^");
    let out = GitRunner::run(
        repo,
        &["rev-parse", "--short", parent.as_str()],
        None,
        LOCAL_TIMEOUT,
    )
    .ok()?;
    if !out.ok() || out.text().is_empty() {
        return None;
    }
    Some(out.text().to_string())
}

/// 贮藏包含的文件数（`diff --name-only -z` 的 NUL 项计数）。
///
/// `-u` 贮藏把未跟踪文件放在第三个父提交里，需要额外数一次 `stash@{n}^3`，
/// 否则「带未跟踪文件的贮藏」会少算（P0-11 的文件数）。
fn count_files(repo: &Path, index: u32) -> u32 {
    let selector = stash_selector(index);
    let parent = format!("{selector}^");
    let mut total = name_only_count(repo, &["diff", "--name-only", "-z", parent.as_str(), selector.as_str()]);

    let untracked_ref = format!("{selector}^3");
    if ref_exists(repo, &untracked_ref) {
        total += name_only_count(repo, &["ls-tree", "-r", "--name-only", "-z", untracked_ref.as_str()]);
    }
    total
}

/// 跑一条输出 NUL 分隔路径列表的命令并计数。
fn name_only_count(repo: &Path, args: &[&str]) -> u32 {
    match GitRunner::run(repo, args, None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.stdout.split('\0').filter(|item| !item.is_empty()).count() as u32,
        _ => 0,
    }
}

/// 引用是否存在（`rev-parse --verify --quiet`）。
fn ref_exists(repo: &Path, reference: &str) -> bool {
    GitRunner::run(repo, &["rev-parse", "--verify", "--quiet", reference], None, LOCAL_TIMEOUT)
        .map(|out| out.ok())
        .unwrap_or(false)
}

/// 贮藏包含的文件清单（含 `-u` 贮藏里的未跟踪文件，状态记为 A）。
pub fn read_stash_files(repo: &Path, index: u32) -> Vec<crate::models::FileChange> {
    let selector = stash_selector(index);
    let mut files = crate::commit::read_files(repo, &selector).unwrap_or_default();

    let untracked_ref = format!("{selector}^3");
    if ref_exists(repo, &untracked_ref) {
        if let Ok(extra) = crate::commit::read_files(repo, &untracked_ref) {
            for mut item in extra {
                if files.iter().any(|existing| existing.path == item.path) {
                    continue;
                }
                item.status = "A".to_string();
                item.staged = false;
                files.push(item);
            }
        }
    }
    files
}

/* ------------------------------- 写侧（T3） ------------------------------- */

/// 新建贮藏：`git stash push -u -m <msg>`（P0-11）。无改动 → `NOTHING_TO_STASH`。
pub fn create_stash(repo: &str, message: &str) -> Result<StashPushResult, AppError> {
    let dir = repo_dir(repo)?;
    let text = message.trim();
    let text = if text.is_empty() { "ZGit 贮藏" } else { text };

    let out = GitRunner::run_write(&dir, &["stash", "push", "-u", "-m", text], None, LOCAL_TIMEOUT)?;
    // 干净工作区时 git 打印 "No local changes to save" 且**退出码为 0**
    let combined = format!("{}{}", out.stdout, out.stderr);
    if is_nothing_to_stash(&combined) {
        return Err(AppError::new(ErrCode::NothingToStash, "工作区没有改动").with_detail(combined));
    }
    if !out.ok() {
        return Err(GitRunner::failure("stash", &out));
    }

    // 新贮藏永远是 stash@{0}；文件清单含 `-u` 收进去的未跟踪文件
    let files = read_stash_files(&dir, 0);
    Ok(StashPushResult { files, stash_index: 0 })
}

/// 按路径新建贮藏（v0.3 新增命令 `stash_push_paths`）。
///
/// `git stash push -u -m <msg> -- <rel…>`：`-u` 让选中里的未跟踪文件也进贮藏。
/// 消息文案由**前端**拼（`WIP on <分支>: N 个选中文件`，与原型一致）。
pub fn create_stash_paths(
    repo: &str,
    files: &[String],
    message: &str,
) -> Result<StashPushResult, AppError> {
    let dir = repo_dir(repo)?;

    // 归一化路径（去空白 / 绝对路径 / 去重），空列表直接失败
    let mut paths: Vec<String> = Vec::new();
    for raw in files {
        let trimmed = raw.trim().trim_start_matches("./").replace('\\', "/");
        if trimmed.is_empty() {
            continue;
        }
        let is_absolute =
            trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.get(1..2) == Some(":");
        if is_absolute {
            continue;
        }
        if !paths.iter().any(|item| item == &trimmed) {
            paths.push(trimmed);
        }
    }
    if paths.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中任何文件"));
    }

    let text = message.trim();
    let text = if text.is_empty() { "ZGit 贮藏" } else { text };

    let mut args: Vec<&str> = vec!["stash", "push", "-u", "-m", text, "--"];
    for path in &paths {
        args.push(path.as_str());
    }
    let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;

    // 干净工作区时 git 打印 "No local changes to save" 且**退出码为 0**
    let combined = format!("{}{}", out.stdout, out.stderr);
    if is_nothing_to_stash(&combined) {
        return Err(AppError::new(ErrCode::NothingToStash, "工作区没有改动").with_detail(combined));
    }
    if !out.ok() {
        return Err(GitRunner::failure("stash", &out));
    }

    // 新贮藏永远是 stash@{0}；文件清单含 `-u` 收进去的未跟踪文件
    let files = read_stash_files(&dir, 0);
    Ok(StashPushResult { files, stash_index: 0 })
}

/// 弹出贮藏：`git stash pop stash@{n}`（P0-11）。
///
/// 冲突时 **不做任何补救**（git 本身也不会删除该贮藏），返回 `STASH_CONFLICT`；
/// 前端据此把界面切进冲突视图：`git stash pop` 撞车不写 `MERGE_HEAD`，那一态由
/// `conflict::get_op_state` 的 `unmerged` 判据认出来（见 `OpState::kind` 的注释）。
pub fn pop_stash(repo: &str, index: u32) -> Result<StashPopResult, AppError> {
    let dir = repo_dir(repo)?;
    let selector = stash_selector(index);

    // 先取文件清单：pop 成功后 stash@{n} 会移位，事后再取就取不到了
    let files = read_stash_files(&dir, index);

    let out = GitRunner::run_write(&dir, &["stash", "pop", selector.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        let combined = format!("{}{}", out.stdout, out.stderr);
        if combined.to_lowercase().contains("conflict") {
            return Err(AppError::new(
                ErrCode::StashConflict,
                "弹出时发生冲突，贮藏未删除，冲突文件已在冲突视图里打开",
            )
            .with_detail(combined));
        }
        return Err(GitRunner::failure("stash", &out));
    }

    Ok(StashPopResult { files, remaining: stash_count(&dir) })
}

/// 当前贮藏条数。
fn stash_count(repo: &Path) -> u32 {
    match GitRunner::run(repo, &["stash", "list"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.lines().count() as u32,
        _ => 0,
    }
}

/// 恢复贮藏但**保留**它：`git stash apply stash@{n}`。
///
/// 与 pop 只差「删不删」，冲突处理完全一致（不补救，与 `pop_stash` 同一条路，
/// 同样由冲突视图接管）。
pub fn apply_stash(repo: &str, index: u32) -> Result<StashPopResult, AppError> {
    let dir = repo_dir(repo)?;
    let selector = stash_selector(index);
    let files = read_stash_files(&dir, index);

    let out = GitRunner::run_write(&dir, &["stash", "apply", selector.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        let combined = format!("{}{}", out.stdout, out.stderr);
        if combined.to_lowercase().contains("conflict") {
            return Err(AppError::new(
                ErrCode::StashConflict,
                "恢复时发生冲突，贮藏保留着，冲突文件已在冲突视图里打开",
            )
            .with_detail(combined));
        }
        return Err(GitRunner::failure("stash", &out));
    }

    Ok(StashPopResult { files, remaining: stash_count(&dir) })
}

/// 删除单条贮藏：`git stash drop stash@{n}`。
pub fn drop_stash(repo: &str, index: u32) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let selector = stash_selector(index);
    let out = GitRunner::run_write(&dir, &["stash", "drop", selector.as_str()], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(GitRunner::failure("stash", &out))
}

/// 清空所有贮藏：`git stash clear`。
pub fn clear_stashes(repo: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let out = GitRunner::run_write(&dir, &["stash", "clear"], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(GitRunner::failure("stash", &out))
}

/// 重命名贮藏。
///
/// git 没有 rename stash 的命令：说明文字在 commit 对象里，改它只能重建一条。
/// 做法：读 tree + parents → `commit-tree` 重建 → `stash drop` 旧的 → `stash store` 新的。
///
/// ⚠️ **顺序会变**：`stash store` 永远把新条目插到最前面，所以重命名之后这条会变成
/// `stash@{0}`，原本在它上面的依次顺延。reflog 结构决定改不了单条记录的说明，
/// 前端要在 toast 里讲清楚，别让用户以为丢了。
pub fn rename_stash(repo: &str, index: u32, message: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = message.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "贮藏名称不能为空"));
    }
    let selector = stash_selector(index);

    let sha = run_text(&dir, &["rev-parse", selector.as_str()])?;
    let tree_arg = format!("{sha}^{{tree}}");
    let tree = run_text(&dir, &["rev-parse", tree_arg.as_str()])?;
    // 第 1 列是 commit 自己，后面是它的 parent（stash 是 merge commit，通常 2 个）
    let line = run_text(&dir, &["rev-list", "--parents", "-n", "1", sha.as_str()])?;
    let parents: Vec<&str> = line.split_whitespace().skip(1).collect();
    if parents.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "这条贮藏没有父提交，无法重建"));
    }

    let mut args: Vec<&str> = vec!["commit-tree", tree.as_str()];
    for parent in &parents {
        args.push("-p");
        args.push(parent);
    }
    args.push("-m");
    args.push(name);
    let built = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
    if !built.ok() {
        return Err(GitRunner::failure("commit-tree", &built));
    }
    let new_sha = built.text().to_string();

    let dropped = GitRunner::run_write(&dir, &["stash", "drop", selector.as_str()], None, LOCAL_TIMEOUT)?;
    if !dropped.ok() {
        return Err(GitRunner::failure("stash", &dropped));
    }
    let stored =
        GitRunner::run_write(&dir, &["stash", "store", "-m", name, new_sha.as_str()], None, LOCAL_TIMEOUT)?;
    if !stored.ok() {
        return Err(GitRunner::failure("stash", &stored));
    }
    Ok(())
}

/// 跑一条只读 git 命令并返回 stdout（已 trim）。
fn run_text(repo: &Path, args: &[&str]) -> Result<String, AppError> {
    let out = GitRunner::run(repo, args, None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure(args.first().copied().unwrap_or("git"), &out));
    }
    Ok(out.text().to_string())
}

/// 按批并行补齐 `file_count`。
fn fill_file_counts(repo: &Path, stashes: &mut [Stash]) {
    let total = stashes.len();
    if total == 0 {
        return;
    }
    let mut counts: Vec<u32> = vec![0; total];
    let mut start = 0usize;
    while start < total {
        let end = (start + FILE_COUNT_CHUNK).min(total);
        let indices: Vec<u32> = stashes
            .get(start..end)
            .unwrap_or(&[])
            .iter()
            .map(|stash| stash.index)
            .collect();
        std::thread::scope(|scope| {
            let handles: Vec<_> = indices
                .iter()
                .map(|&index| scope.spawn(move || count_files(repo, index)))
                .collect();
            for (offset, handle) in handles.into_iter().enumerate() {
                if let Ok(count) = handle.join() {
                    if let Some(slot) = counts.get_mut(start + offset) {
                        *slot = count;
                    }
                }
            }
        });
        start = end;
    }
    for (stash, count) in stashes.iter_mut().zip(counts) {
        stash.file_count = count;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wip_subject_with_chinese_message() {
        let (branch, base, msg) = parse_stash_subject("WIP on main: 7a80c27 chore: rename & binary");
        assert_eq!(branch, "main");
        assert_eq!(base, "7a80c27");
        assert_eq!(msg, "chore: rename & binary");
    }

    #[test]
    fn parses_named_stash_subject() {
        let (branch, base, msg) = parse_stash_subject("On feature/x: 侧栏改动收进贮藏");
        assert_eq!(branch, "feature/x");
        assert_eq!(base, "", "带 -m 的贮藏没有 base hash，需要 rev-parse 兜底");
        assert_eq!(msg, "侧栏改动收进贮藏");
    }

    #[test]
    fn parses_branch_with_slash_and_subject_containing_colon() {
        let (branch, base, msg) =
            parse_stash_subject("WIP on feature/prototype: 4f2a1c9 feat: 双栏 diff 窗口");
        assert_eq!(branch, "feature/prototype");
        assert_eq!(base, "4f2a1c9");
        assert_eq!(msg, "feat: 双栏 diff 窗口");
    }

    #[test]
    fn unknown_subject_form_keeps_text_as_message() {
        let (branch, base, msg) = parse_stash_subject("奇怪的主题");
        assert_eq!(branch, "");
        assert_eq!(base, "");
        assert_eq!(msg, "奇怪的主题");
    }

    #[test]
    fn parses_stash_index() {
        assert_eq!(parse_stash_index("stash@{0}"), Some(0));
        assert_eq!(parse_stash_index("stash@{12}"), Some(12));
        assert_eq!(parse_stash_index("nope"), None);
        assert_eq!(parse_stash_index("stash@{}"), None);
    }

    #[test]
    fn parses_full_stash_line() {
        let line = "stash@{1}\x1fWIP on main: 7a80c27 chore: rename\x1f2026-10-28T19:55:42+08:00";
        let stash = parse_stash_line(line).expect("应解析");
        assert_eq!(stash.index, 1);
        assert_eq!(stash.branch, "main");
        assert_eq!(stash.base, "7a80c27");
        assert_eq!(stash.msg, "chore: rename");
        assert_eq!(stash.ts, "2026-10-28T19:55:42+08:00");
    }

    #[test]
    fn short_hash_detection() {
        assert!(looks_like_short_hash("7a80c27"));
        assert!(looks_like_short_hash("9b43b16ad2728186f9e71289a0c3ae0fbbcdc061"));
        assert!(!looks_like_short_hash("7a80c2"));
        assert!(!looks_like_short_hash("chore"));
    }

    /* ------------------- v0.3：按路径贮藏（三例） ------------------- */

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
        run_in(dir.path(), &["init", "-q", "-b", "main"]);
        run_in(dir.path(), &["config", "user.name", "测试 用户"]);
        run_in(dir.path(), &["config", "user.email", "t@example.com"]);
        std::fs::write(dir.path().join("a.txt"), "a1\n").expect("write");
        std::fs::write(dir.path().join("b.txt"), "b1\n").expect("write");
        run_in(dir.path(), &["add", "-A"]);
        run_in(dir.path(), &["commit", "-q", "-m", "init"]);
        dir
    }

    /// 两个改动文件只 stash 一个 → 贮藏 1 条且 `file_count == 1`，另一个仍在 `changes`。
    #[test]
    fn stash_push_paths_takes_only_selected_files() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "a2\n").expect("write a");
        std::fs::write(dir.path().join("b.txt"), "b2\n").expect("write b");

        let result = create_stash_paths(&repo, &["a.txt".to_string()], "WIP on main: 1 个选中文件")
            .expect("stash 应成功");
        assert_eq!(result.stash_index, 0);
        assert_eq!(result.files.len(), 1, "files={:?}", result.files);

        let list = get_stash_list(&repo).expect("stash list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].file_count, 1);

        let snapshot = crate::status::snapshot(dir.path()).expect("status");
        assert!(
            snapshot.changes.iter().any(|item| item.path == "b.txt"),
            "未选中的 b.txt 应仍在工作区：{:?}",
            snapshot.changes
        );
        assert!(!snapshot.changes.iter().any(|item| item.path == "a.txt"));
    }

    /// 空 paths → `GIT_FAILED`。
    #[test]
    fn stash_push_paths_requires_paths() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "a2\n").expect("write");
        let err = create_stash_paths(&repo, &[], "msg").expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("没有选中任何文件"));
    }

    /// 工作区干净 → `NOTHING_TO_STASH`。
    #[test]
    fn stash_push_paths_clean_worktree_reports_nothing_to_stash() {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        let err = create_stash_paths(&repo, &["a.txt".to_string()], "msg").expect_err("应失败");
        assert_eq!(err.code, ErrCode::NothingToStash, "detail={:?}", err.detail);
    }

    /* ------------------- v0.1.6：贮藏右键菜单的四个动作 ------------------- */

    /// 造一个「有一个改动文件」的仓库并贮藏成一条。
    fn repo_with_one_stash(msg: &str) -> (tempfile::TempDir, String) {
        let dir = fixture_repo();
        let repo = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "a2\n").expect("write");
        create_stash(&repo, msg).expect("stash 应成功");
        (dir, repo)
    }

    /// `apply` 把改动放回工作区，但**不删**贮藏（与 pop 的唯一区别）。
    #[test]
    fn apply_stash_restores_changes_but_keeps_the_entry() {
        let (dir, repo) = repo_with_one_stash("我要保留");

        let result = apply_stash(&repo, 0).expect("apply 应成功");
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.remaining, 1, "apply 不删贮藏");
        assert_eq!(get_stash_list(&repo).expect("list").len(), 1, "贮藏还在");
        assert!(
            GitRunner::run(dir.path(), &["status", "--porcelain"], None, LOCAL_TIMEOUT)
                .expect("status")
                .text()
                .contains("a.txt"),
            "改动应回到工作区"
        );
    }

    /// `drop` 只删那一条。
    #[test]
    fn drop_stash_removes_only_that_entry() {
        let (dir, repo) = repo_with_one_stash("要被删掉");
        std::fs::write(dir.path().join("a.txt"), "a3\n").expect("write");
        create_stash(&repo, "留着的那条").expect("第二条 stash");
        assert_eq!(get_stash_list(&repo).expect("list").len(), 2);

        drop_stash(&repo, 1).expect("drop 应成功");

        let list = get_stash_list(&repo).expect("list");
        assert_eq!(list.len(), 1, "只删一条");
        assert!(list[0].msg.contains("留着的那条"), "剩下的是另一条：{:?}", list[0].msg);
        let _ = dir;
    }

    /// `clear` 清空全部。
    #[test]
    fn clear_stashes_empties_the_list() {
        let (dir, repo) = repo_with_one_stash("第一条");
        std::fs::write(dir.path().join("a.txt"), "a3\n").expect("write");
        create_stash(&repo, "第二条").expect("第二条 stash");

        clear_stashes(&repo).expect("clear 应成功");

        assert!(get_stash_list(&repo).expect("list").is_empty());
        let _ = dir;
    }

    /// 重命名：名字变了、条数不变、内容没丢。
    ///
    /// ⚠️ `stash store` 的语义是「插到最前面」，所以这条会被挪到 `stash@{0}` ——
    /// 那是 git reflog 的结构限制，不是实现 bug。这里把行为钉住。
    #[test]
    fn rename_stash_changes_message_and_keeps_content() {
        let (dir, repo) = repo_with_one_stash("旧名字");

        rename_stash(&repo, 0, "新名字").expect("rename 应成功");

        let list = get_stash_list(&repo).expect("list");
        assert_eq!(list.len(), 1, "条数不变");
        assert!(list[0].msg.contains("新名字"), "message={:?}", list[0].msg);
        // 内容（tree）没丢：apply 之后改动还在
        apply_stash(&repo, 0).expect("apply 应成功");
        assert!(
            GitRunner::run(dir.path(), &["status", "--porcelain"], None, LOCAL_TIMEOUT)
                .expect("status")
                .text()
                .contains("a.txt")
        );
    }

    /// 空名字要被挡掉（否则会得到一条空说明的贮藏）。
    #[test]
    fn rename_stash_rejects_empty_message() {
        let (_dir, repo) = repo_with_one_stash("旧名字");
        let err = rename_stash(&repo, 0, "   ").expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }
}
