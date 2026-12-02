//! 工作区状态（架构文档 §A4、P0-7/R-10）。
//!
//! - 主命令：`git status --porcelain=v2 --branch -z`；
//! - 行数补全：并行再跑 `git diff --numstat --no-renames -z`（未暂存侧）与
//!   `git diff --cached --numstat --no-renames -z`（已暂存侧），按路径合并；
//! - 未跟踪文件不出现在任何 `git diff` 里，单独处理：优先
//!   `git diff --no-index --numstat -- /dev/null <path>`（Git for Windows 下 /dev/null 等价 NUL），
//!   不可用时退化为 Rust 直接读文件数行（**限 1MB 内**）；二进制/超限/读不到 → `None`；
//! - 未跟踪文件**永远逐条列出**（v0.4.11）：原来的「耗时 >3s 就降级成
//!   `--untracked-files=no`」会把新文件整批藏起来，用户只能回命令行 `git add`。
//!   现在由显示层兜住 —— 行数多时变更列表自动切树视图并全部收起（见 `ChangeList`）。

use std::collections::HashMap;
use std::path::Path;

use crate::error::AppError;
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::StatusSnapshot;
use crate::parse::porcelain_v2;

/// 单文件体积上限：超过它就不参与 `numstat` 统计（`add/del` 置 None → 前端 `+?`）。
///
/// 为什么按体积跳过：`git diff --numstat` 的耗时**与「改了几行」无关**，而与 blob
/// 大小成正比（要读全文做 Myers 对齐）。实测本机一个 22MB 的文本 sourcemap，
/// 单文件就要 ~340ms，最终只显示 `+167 -167` —— 为这个数字付的代价远超收益。
///
/// 判定只用 `fs::metadata`（0 个进程），命中后用 `:(exclude,literal)` pathspec 把它
/// 从 numstat 的入参里摘掉，**命令本身就不去 diff 它**（不是算完再丢）。
pub const NUMSTAT_SKIP_BYTES: u64 = 2 * 1024 * 1024;

/// 只读一次 status（不做计时决策）。
///
/// `-uall`：未跟踪文件**逐条列出**（不是折叠成 `? dir/`）。原因：
/// P0-7 的「未暂存」框要按文件行展示、按文件 `git add`，折叠的目录行既没有行数也不能
/// 单文件暂存，与原型截图 02 不一致。**没有降级分支**（v0.4.11）：慢就慢，
/// 藏文件会让「新建的文件在客户端里不存在」，代价比一次慢刷新大得多。
///
/// `add`/`del` 为 `None` 表示「二进制 / 超限 / 取不到」，前端渲染 `+?`。
pub fn snapshot(repo: &Path) -> Result<StatusSnapshot, AppError> {
    snapshot_with(repo, false)
}

/// `snapshot` 的完整版：`fast` 时**跳过行数统计**（v0.9 T05a，架构 09 §3.2 L3）。
///
/// 为什么值得单开一条路径：`enrich_counts` 要两次 `git diff --numstat`，未跟踪文件
/// 还要**逐个** `git diff --no-index`（N 个进程！）。`3+N` 个进程全部挤在「切标签」
/// 那条用户能感知的路径上，而它算出来的只是行数这种展示细节。
/// `fast` 时 `changes` 里 `add`/`del` 一律 `None`（前端显示 `+?`），并把
/// `counts_pending` 置 true，由调用方决定什么时候补一次 full。
pub fn snapshot_with(repo: &Path, fast: bool) -> Result<StatusSnapshot, AppError> {
    let args: Vec<&str> = vec!["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"];

    let out = GitRunner::run(repo, &args, None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("status", &out));
    }

    let parsed = porcelain_v2::parse(&out.stdout);
    let mut changes = parsed.changes;
    if !fast {
        enrich_counts(repo, &mut changes);
    }
    // fast 且**确实有改动**才需要补：没有改动时行数统计本来就是空的，没什么可补
    let counts_pending = fast && !changes.is_empty();

    let staged_count = changes.iter().filter(|c| c.staged).count() as u32;
    let unstaged_count = changes.iter().filter(|c| !c.staged).count() as u32;

    Ok(StatusSnapshot {
        changes,
        staged_count,
        unstaged_count,
        branch: branch_info(&parsed.header),
        counts_pending,
    })
}

/// `porcelain_v2::StatusHeader` → [`StatusBranchInfo`]。
///
/// 头信息**完全为空**时返回 `None`（而不是一个全零的壳）：`repo::snapshot` 用
/// `Option` 短路决定「要不要回落到旧的三条探测命令」，一个空壳会让它误判为可用，
/// 于是分支名变成 `HEAD`、ahead/behind 变成 0 —— 那是**错的值**，不是缺省值。
fn branch_info(header: &porcelain_v2::StatusHeader) -> Option<crate::models::StatusBranchInfo> {
    let empty = header.branch_oid.is_none()
        && header.branch_head.is_none()
        && header.branch_upstream.is_none()
        && header.ahead == 0
        && header.behind == 0;
    if empty {
        return None;
    }
    Some(crate::models::StatusBranchInfo {
        oid: header.branch_oid.clone(),
        head: header.branch_head.clone(),
        upstream: header.branch_upstream.clone(),
        ahead: header.ahead,
        behind: header.behind,
    })
}

/// 单条路径的行数统计。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LineCount {
    add: Option<u32>,
    del: Option<u32>,
    binary: bool,
}

/// 给 `changes` 补上 `add`/`del`/`binary`。
///
/// 两处「不算」是刻意的（v0.41，打开大仓库慢的主因）：
/// 1. **未跟踪文件不算行数**：每个文件要么一个 `git diff --no-index` 进程（≤64 个时，
///    8 并发、每进程 ~70ms），要么一次全量读盘 —— 换来的只是一个 `+N`，而它正是
///    「巨大工作区」降级的主要成本。保持 `None` → 前端 `+?`，展开 diff 时自然看到内容。
/// 2. **超过 [`NUMSTAT_SKIP_BYTES`] 的文件不进 numstat**：见该常量的说明。
fn enrich_counts(repo: &Path, changes: &mut [FileChangeRow]) {
    if changes.is_empty() {
        return;
    }

    // 未暂存侧的大文件：只用 metadata 判定，命中就从 numstat 的 pathspec 里排除。
    // 已暂存侧不筛（用户手工 `git add` 的文件通常不大，而查 index 里的 blob 大小
    // 得多起一个进程，收益不抵成本）。
    let skipped: Vec<String> = changes
        .iter()
        .filter(|change| !change.staged && change.status != "A")
        .filter(|change| exceeds_skip_limit(repo, &change.path))
        .map(|change| change.path.clone())
        .collect();

    let mut args: Vec<String> =
        vec!["diff".into(), "--numstat".into(), "--no-renames".into(), "-z".into()];
    if !skipped.is_empty() {
        args.push("--".into());
        args.push(".".into());
        for path in &skipped {
            // `literal` 必须有：路径里的 `*?[` 否则会被当 glob，排除规则就落空了
            args.push(format!(":(exclude,literal){path}"));
        }
    }
    let diff_args: Vec<&str> = args.iter().map(String::as_str).collect();

    // 已暂存侧与未暂存侧各跑一次 numstat（并行，路径分隔用 -z 防空格/中文截断）
    let (unstaged, staged) = std::thread::scope(|scope| {
        let unstaged_handle = scope.spawn(|| numstat_map(repo, &diff_args));
        let staged_handle = scope.spawn(|| {
            numstat_map(repo, &["diff", "--cached", "--numstat", "--no-renames", "-z"])
        });
        (
            unstaged_handle.join().unwrap_or_default(),
            staged_handle.join().unwrap_or_default(),
        )
    });

    for change in changes.iter_mut() {
        let map = if change.staged { &staged } else { &unstaged };
        if let Some(count) = map.get(&change.path) {
            change.add = count.add;
            change.del = count.del;
            change.binary = count.binary;
        }
        // 取不到就保持初始值 None（二进制 / 大文件 / 未跟踪），前端一律渲染 `+?`
    }
}

/// 工作区侧文件是否超过 numstat 的统计上限（删除的文件、读不到的文件都算「没超」）。
fn exceeds_skip_limit(repo: &Path, path: &str) -> bool {
    let full = repo.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::metadata(&full)
        .map(|meta| meta.is_file() && meta.len() > NUMSTAT_SKIP_BYTES)
        .unwrap_or(false)
}

/// 兼容旧名字：本模块内部只操作 `FileChange`。
type FileChangeRow = crate::models::FileChange;

/// `git diff --numstat` → `路径 → 行数`。
fn numstat_map(repo: &Path, args: &[&str]) -> HashMap<String, LineCount> {
    let mut map: HashMap<String, LineCount> = HashMap::new();
    let out = match GitRunner::run(repo, args, None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out,
        _ => return map,
    };

    for token in out.stdout.split('\0') {
        if token.is_empty() || !token.contains('\t') {
            continue;
        }
        let mut parts = token.splitn(3, '\t');
        let add_raw = parts.next().unwrap_or("");
        let del_raw = parts.next().unwrap_or("");
        let path = parts.next().unwrap_or("");
        if path.is_empty() {
            continue;
        }
        let binary = add_raw == "-" || del_raw == "-";
        let (add, del) = if binary {
            (None, None)
        } else {
            (add_raw.parse::<u32>().ok(), del_raw.parse::<u32>().ok())
        };
        map.insert(path.to_string(), LineCount { add, del, binary });
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_directory_is_reported() {
        // 目录不存在时进程在 spawn 阶段就失败（各平台 IO 错误不同），
        // GitRunner 统一按 PathMissing 上报，和 ops / sync / shell 的口径一致。
        let err = snapshot(Path::new("D:/definitely/not/a/repo")).expect_err("应失败");
        assert_eq!(err.code, crate::error::ErrCode::PathMissing);
    }

    #[test]
    fn parse_numstat_tokens_into_map() {
        // 通过一个临时仓库验证 numstat_map 的解析（不依赖真实仓库）
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(
                status.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&status.stderr)
            );
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "1\n2\n3\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);
        std::fs::write(repo.join("a.txt"), "1\n2\n3\n4\n").expect("write");

        let map = numstat_map(repo, &["diff", "--numstat", "--no-renames", "-z"]);
        let entry = map.get("a.txt").expect("应有 a.txt");
        assert_eq!(entry.add, Some(1));
        assert_eq!(entry.del, Some(0));
        assert!(!entry.binary);
    }

    /// 在指定仓库跑一条 git 命令（fixture 用，失败即 panic）。
    fn run_git(repo: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
    }

    /// 造一个「小改动 + 3MB 大文件改动 + 未跟踪文件」的仓库。
    fn repo_with_oversize_change() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        run_git(repo, &["init", "-q", "-b", "main"]);
        run_git(repo, &["config", "user.name", "t"]);
        run_git(repo, &["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "1\n").expect("write");
        let big = "0123456789abcdef\n".repeat(200_000); // ≈3.4MB > NUMSTAT_SKIP_BYTES
        std::fs::write(repo.join("big.map"), &big).expect("write");
        run_git(repo, &["add", "-A"]);
        run_git(repo, &["commit", "-qm", "init"]);

        std::fs::write(repo.join("a.txt"), "1\n2\n").expect("write");
        // 等长替换：改完仍要 > NUMSTAT_SKIP_BYTES（否则测的就不是「大文件」了）
        std::fs::write(repo.join("big.map"), big.replace("0123456789abcdef\n", "fedcba9876543210\n"))
            .expect("write");
        std::fs::write(repo.join("new.txt"), "x\ny\n").expect("write");
        dir
    }

    #[test]
    fn untracked_files_have_no_line_counts() {
        // 未跟踪文件不再逐个 `--no-index` / 读盘：几百个文件就是几百次进程或全量读盘，
        // 换来的只是一个 `+N`。保持 None（前端 `+?`）才是诚实的展示。
        let dir = repo_with_changes();
        let snap = snapshot(dir.path()).expect("status");
        let untracked = snap.changes.iter().find(|c| c.path == "new.txt").expect("new.txt");
        assert!(untracked.add.is_none(), "未跟踪文件不参与行数统计");
        assert!(untracked.del.is_none());
    }

    #[test]
    fn oversize_tracked_file_is_excluded_from_numstat() {
        let dir = repo_with_oversize_change();
        let snap = snapshot(dir.path()).expect("status");

        let small = snap.changes.iter().find(|c| c.path == "a.txt").expect("a.txt");
        assert_eq!(small.add, Some(1), "小文件照常算行数");
        assert_eq!(small.del, Some(0));

        let big = snap.changes.iter().find(|c| c.path == "big.map").expect("big.map");
        assert_eq!(big.add, None, "超过 NUMSTAT_SKIP_BYTES 的文件不该进 numstat");
        assert_eq!(big.del, None);
        assert!(!big.binary, "跳过统计 ≠ 二进制");
    }

    /* ---------------------- v0.9 T05a：fast 模式 ---------------------- */

    /// 造一个「1 个已跟踪改动 + 1 个未跟踪文件」的仓库。
    fn repo_with_changes() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "1\n2\n3\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);
        std::fs::write(repo.join("a.txt"), "1\n2\n3\n4\n").expect("write");
        std::fs::write(repo.join("new.txt"), "x\ny\n").expect("write");
        dir
    }

    #[test]
    fn fast_mode_skips_line_counts_and_marks_pending() {
        let dir = repo_with_changes();
        let fast = snapshot_with(dir.path(), true).expect("fast status");
        assert!(fast.counts_pending, "fast 模式必须告诉调用方「行数还没算」");
        assert!(!fast.changes.is_empty(), "改动本身照常列出来");
        assert!(
            fast.changes.iter().all(|c| c.add.is_none() && c.del.is_none()),
            "fast 模式不该算行数"
        );

        // 同一条路径非 fast：行数算出来，且不再标记 pending
        let full = snapshot_with(dir.path(), false).expect("full status");
        assert!(!full.counts_pending);
        let tracked = full.changes.iter().find(|c| c.path == "a.txt").expect("应有 a.txt");
        assert_eq!(tracked.add, Some(1));
        assert_eq!(tracked.del, Some(0));
        let untracked = full.changes.iter().find(|c| c.path == "new.txt").expect("应有 new.txt");
        assert!(untracked.add.is_none(), "未跟踪文件即使非 fast 也不算行数（见 enrich_counts 注释）");
        assert!(untracked.del.is_none());
    }

    #[test]
    fn fast_mode_on_clean_repo_does_not_flag_pending() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.name", "t"]);
        run(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "1\n").expect("write");
        run(&["add", "-A"]);
        run(&["commit", "-qm", "init"]);

        let fast = snapshot_with(repo, true).expect("fast status");
        assert!(fast.changes.is_empty());
        // 没有改动就没什么可补的 → 不必让前端再拉一次 full
        assert!(!fast.counts_pending);
    }

    /* ------------------- v0.9 T05a：branch.* 头 ------------------- */

    /// 造一个「有 upstream、领先 1 个提交」的仓库（bare 上游 + clone）。
    fn repo_with_upstream() -> (tempfile::TempDir, tempfile::TempDir) {
        let bare_dir = tempfile::tempdir().expect("bare");
        let bare = bare_dir.path();
        let git_in = |cwd: &Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(cwd)
                .output()
                .expect("spawn git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
            out
        };
        git_in(bare, &["init", "-q", "--bare", "-b", "main"]);

        let work_dir = tempfile::tempdir().expect("work");
        let work = work_dir.path().join("repo");
        git_in(
            bare,
            &["clone", "-q", bare.to_string_lossy().as_ref(), work.to_string_lossy().as_ref()],
        );
        git_in(&work, &["config", "user.name", "t"]);
        git_in(&work, &["config", "user.email", "t@e.com"]);
        std::fs::write(work.join("a.txt"), "1\n").expect("write");
        git_in(&work, &["add", "-A"]);
        git_in(&work, &["commit", "-qm", "c1"]);
        git_in(&work, &["push", "-q", "-u", "origin", "main"]); // 建立 upstream
        // 再本地提交一个 → ahead 1
        std::fs::write(work.join("b.txt"), "2\n").expect("write");
        git_in(&work, &["add", "-A"]);
        git_in(&work, &["commit", "-qm", "c2"]);
        (bare_dir, work_dir)
    }

    #[test]
    fn branch_header_reports_oid_head_upstream_and_ab() {
        let (_bare, work) = repo_with_upstream();
        let repo = work.path().join("repo");
        let status = snapshot(&repo).expect("status");
        let branch = status.branch.expect("应有 branch 头");

        assert_eq!(branch.head.as_deref(), Some("main"));
        assert_eq!(branch.upstream.as_deref(), Some("origin/main"));
        assert!(branch.oid.as_deref().is_some_and(|oid| oid.len() >= 7), "oid 应是完整 hash");
        assert_eq!(branch.ahead, 1, "本地领先上游 1 个提交");
        assert_eq!(branch.behind, 0);
    }

    #[test]
    fn branch_header_is_detached_after_checkout_detach() {
        let (_bare, work) = repo_with_upstream();
        let repo = work.path().join("repo");
        let out = std::process::Command::new("git")
            .args(["checkout", "-q", "--detach", "HEAD"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));

        let status = snapshot(&repo).expect("status");
        let branch = status.branch.expect("detached 也应带分支头");
        assert_eq!(branch.head.as_deref(), Some("(detached)"));
        assert!(branch.upstream.is_none(), "detached 没有上游");
    }

    #[test]
    fn branch_header_on_unborn_repo_has_no_oid() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let out = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(out.status.success());

        let status = snapshot(repo).expect("status");
        let branch = status.branch.expect("空仓库也有 head");
        assert!(branch.oid.is_none(), "unborn HEAD 没有 oid");
        assert_eq!(branch.head.as_deref(), Some("main"));
        assert!(branch.upstream.is_none());
    }
}
