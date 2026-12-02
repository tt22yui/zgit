//! T1 重置模式 / 撤销提交 / 强制更新的集成测试（v0.3.1）。
//!
//! 全部在 `tempfile` 临时仓库与临时 bare 远端里跑，**不碰**本仓库。
//! 「外部参照」断言用 `std::process::Command` 直接跑 git，不经过被测代码。
//!
//! 覆盖：
//! 1. `reset --mixed` 不动工作区、索引变化；
//! 2. `reset --hard` 丢弃改动但保留未跟踪文件（且不再被脏工作区拦住）；
//! 3. `undo_last_commit` → 改动进索引、工作区文件不变；
//! 4. 撤销初始提交 → 明确报错且 HEAD 不动；
//! 5. `prepare_force_update` 的计数正确（丢几个提交 / 落后几个 / 三类文件数）；
//! 6. `force_update` 对齐上游且保留未跟踪文件。

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

use zgit_lib::error::ErrCode;
use zgit_lib::models::ResetMode;
use zgit_lib::{history, sync};

/* ============================== 夹具 ============================== */

/// 跑一条 git 命令，断言成功并返回 stdout。
fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?} 失败（exit={:?}）：{}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

/// 一个临时仓库。
struct Repo {
    _holder: TempDir,
    root: PathBuf,
}

impl Repo {
    fn new() -> Self {
        let holder = tempfile::tempdir().expect("tempdir");
        let root = holder.path().join("repo");
        std::fs::create_dir_all(&root).expect("mkdir repo");
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.name", "寇豆码"]);
        git(&root, &["config", "user.email", "kou@example.com"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        git(&root, &["config", "core.autocrlf", "false"]);
        Self { _holder: holder, root }
    }

    fn path(&self) -> String {
        self.root.to_string_lossy().replace('\\', "/")
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.root, args)
    }

    fn write(&self, name: &str, content: &str) {
        let full = self.root.join(name);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("mkdir parent");
        }
        std::fs::write(full, content).expect("write file");
    }

    fn commit_all(&self, message: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", message]);
    }

    fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"]).trim().to_string()
    }

    /// `git status --porcelain` 的行数（0 = 干净）。
    fn dirty_count(&self) -> usize {
        self.git(&["status", "--porcelain=v1"]).lines().count()
    }

    /// `git diff --cached --name-only` 的文件清单。
    fn staged_names(&self) -> Vec<String> {
        self.git(&["diff", "--cached", "--name-only"])
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect()
    }
}

/// 一个临时 bare 远端。
struct Remote {
    _holder: TempDir,
    root: PathBuf,
}

impl Remote {
    fn new() -> Self {
        let holder = tempfile::tempdir().expect("tempdir");
        let root = holder.path().join("remote.git");
        std::fs::create_dir_all(&root).expect("mkdir remote");
        git(&root, &["init", "--bare", "-q", "-b", "main"]);
        Self { _holder: holder, root }
    }

    fn path(&self) -> String {
        self.root.to_string_lossy().replace('\\', "/")
    }

    fn head(&self) -> String {
        git(&self.root, &["rev-parse", "refs/heads/main"]).trim().to_string()
    }
}

/// 从 bare 远端克隆一份（模拟「另一台机器」）。
fn clone_remote(remote: &Remote) -> Repo {
    let holder = tempfile::tempdir().expect("tempdir");
    let root = holder.path().join("clone");
    let target = root.to_string_lossy().to_string();
    git(holder.path(), &["clone", "-q", &remote.path(), &target]);
    git(&root, &["config", "user.name", "另一个克隆"]);
    git(&root, &["config", "user.email", "other@example.com"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    git(&root, &["config", "core.autocrlf", "false"]);
    Repo { _holder: holder, root }
}

/* ============================== reset ============================== */

/// `--mixed`：HEAD 与索引退回去，**工作区文件一个字节都不动**。
#[test]
fn reset_mixed_keeps_worktree_and_moves_index() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    let c1 = repo.head();
    repo.write("a.txt", "a2\n");
    repo.write("b.txt", "b\n");
    repo.commit_all("c2");

    history::reset_to(&repo.path(), &c1, ResetMode::Mixed).expect("混合重置应成功");

    println!(
        "[reset-mixed] head={} dirty={} staged={:?} a.txt={:?} b.txt={}",
        repo.git(&["rev-parse", "--short", "HEAD"]).trim(),
        repo.dirty_count(),
        repo.staged_names(),
        std::fs::read_to_string(repo.root.join("a.txt")).ok(),
        repo.root.join("b.txt").is_file()
    );
    assert_eq!(repo.head(), c1, "HEAD 应停在 c1");
    // 工作区内容还是 c2 的样子
    assert_eq!(std::fs::read_to_string(repo.root.join("a.txt")).expect("read"), "a2\n");
    assert!(repo.root.join("b.txt").is_file(), "b.txt 不该被删");
    // 索引退回到 c1 → 两个文件都成了「未暂存 / 未跟踪」的改动
    assert!(repo.staged_names().is_empty(), "索引应退回 c1（没有暂存内容）");
    assert!(repo.dirty_count() > 0, "改动变成工作区里的未暂存内容");
}

/// `--hard`：已跟踪改动被丢弃，未跟踪文件保留，脏工作区**不再**拦。
#[test]
fn reset_hard_discards_changes_but_keeps_untracked() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    let c1 = repo.head();
    repo.write("a.txt", "a2\n");
    repo.commit_all("c2");

    // 故意把工作区弄脏 + 放一个未跟踪文件
    repo.write("a.txt", "改了一半\n");
    repo.write("scratch.txt", "草稿\n");

    history::reset_to(&repo.path(), &c1, ResetMode::Hard).expect("硬重置不该被脏工作区拦住");

    println!(
        "[reset-hard] a.txt={:?} scratch={} dirty={}",
        std::fs::read_to_string(repo.root.join("a.txt")).ok(),
        repo.root.join("scratch.txt").is_file(),
        repo.dirty_count()
    );
    assert_eq!(repo.head(), c1);
    assert_eq!(
        std::fs::read_to_string(repo.root.join("a.txt")).expect("read"),
        "a1\n",
        "已跟踪文件的改动应被丢弃"
    );
    assert!(repo.root.join("scratch.txt").is_file(), "未跟踪文件必须保留");
    assert_eq!(repo.dirty_count(), 1, "只剩未跟踪的那个文件");
}

/* ============================== 撤销提交 ============================== */

/// `--soft`：改动退回暂存区，工作区文件不动。
#[test]
fn undo_last_commit_puts_changes_into_index() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    let c1 = repo.head();
    repo.write("a.txt", "a2\n");
    repo.write("新建/文件.txt", "n\n");
    repo.commit_all("c2");

    let result = history::undo_last_commit(&repo.path()).expect("撤销应成功");
    println!(
        "[undo] hash={} short={} subject={:?} newHead={} restored={} staged={:?}",
        &result.hash[..7],
        result.short_hash,
        result.subject,
        &result.new_head[..7],
        result.restored_files,
        repo.staged_names()
    );

    assert_eq!(result.new_head, c1, "HEAD 应退到父提交");
    assert_eq!(repo.head(), c1);
    assert_eq!(result.subject, "c2", "返回被撤销提交的首行信息");
    assert_eq!(result.restored_files, 2, "两个文件的改动退回暂存区");
    assert_eq!(repo.staged_names().len(), 2);
    // 工作区文件一个都没少、内容也没变
    assert_eq!(std::fs::read_to_string(repo.root.join("a.txt")).expect("read"), "a2\n");
    assert!(repo.root.join("新建/文件.txt").is_file());
    // 提交条数少了一条
    assert_eq!(repo.git(&["rev-list", "--count", "HEAD"]).trim(), "1");
}

/// 初始提交没有父提交 → 明确报错，HEAD 不动。
#[test]
fn undo_initial_commit_is_rejected() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a1\n");
    repo.commit_all("唯一的提交");
    let before = repo.head();

    let error = history::undo_last_commit(&repo.path()).expect_err("初始提交应失败");
    println!("[undo-initial] code={:?} message={:?}", error.code, error.message);
    assert_eq!(error.code, ErrCode::GitFailed);
    assert!(error.message.contains("初始提交"), "{}", error.message);
    assert_eq!(repo.head(), before, "失败不得移动 HEAD");
}

/* ============================== 强制更新 ============================== */

/// 造一个「本地有 1 个未推送提交 + 远端有 1 个新提交 + 三类脏文件」的仓库。
fn diverged_fixture() -> (Repo, Remote) {
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    // 远端前进（另一个克隆提交并推送）
    let other = clone_remote(&remote);
    other.write("remote.txt", "r\n");
    other.commit_all("feat: 远端前进");
    other.git(&["push", "-q", "origin", "main"]);

    // 本地也提交一条（未推送）→ 分叉
    repo.write("local.txt", "l\n");
    repo.commit_all("feat: 本地未推送");
    // 三类脏文件：已跟踪改动 / 暂存的新增 / 未跟踪
    repo.write("a.txt", "改了一半\n");
    repo.write("staged.txt", "s\n");
    repo.git(&["add", "staged.txt"]);
    repo.write("scratch.txt", "草稿\n");
    (repo, remote)
}

/// `prepare_force_update` 的六个数字都要对得上 git 自己的口径。
#[test]
fn prepare_force_update_counts_what_will_be_lost() {
    common::setup_data_dir();
    let (repo, _remote) = diverged_fixture();

    // 外部参照：先自己 fetch 一次（`@{u}` 不刷新的话 behind 会算成 0，那是过时的 ref）
    repo.git(&["fetch", "-q", "--all", "--prune"]);
    let expected_discard = repo.git(&["rev-list", "--count", "@{u}..HEAD"]).trim().to_string();
    let expected_behind = repo.git(&["rev-list", "--count", "HEAD..@{u}"]).trim().to_string();
    let raw_status = repo.git(&["status", "--porcelain=v1"]);

    let plan = sync::prepare_force_update(&repo.path()).expect("算计划应成功");
    println!(
        "[prepare] branch={} upstream={} remote={} discard={} behind={} dirty={} staged={} untracked={}",
        plan.branch,
        plan.upstream,
        plan.remote,
        plan.discard_commits,
        plan.behind_commits,
        plan.dirty_files,
        plan.staged_files,
        plan.untracked_files
    );
    println!("[prepare] git status:\n{raw_status}");

    assert_eq!(plan.branch, "main");
    assert_eq!(plan.upstream, "origin/main");
    assert_eq!(plan.remote, "origin");
    assert_eq!(plan.discard_commits.to_string(), expected_discard, "要丢的本地提交数");
    assert_eq!(plan.behind_commits.to_string(), expected_behind, "落后的提交数");
    assert_eq!(plan.discard_commits, 1, "本地只有那一条未推送提交");
    assert_eq!(plan.behind_commits, 1, "远端只有那一条新提交");
    assert_eq!(plan.staged_files, 1, "暂存区有 1 个新增文件");
    assert_eq!(plan.dirty_files, 1, "已跟踪文件有 1 处未暂存改动");
    assert_eq!(plan.untracked_files, 1, "1 个未跟踪文件");
    assert_eq!(plan.local_head.len(), 40, "localHead 是完整 hash");
    assert_eq!(plan.upstream_head.len(), 40, "upstreamHead 是完整 hash");
    assert_ne!(plan.local_head, plan.upstream_head, "分叉状态两边 head 必须不同");
}

/// `force_update`：对齐上游、丢掉未推送提交，**未跟踪文件保留**。
#[test]
fn force_update_aligns_with_upstream_and_keeps_untracked() {
    common::setup_data_dir();
    let (repo, remote) = diverged_fixture();
    let local_unpushed = repo.head();

    let outcome = sync::force_update(&repo.path()).expect("强制更新应成功");
    let head_after = repo.head();
    println!(
        "[force] kind={} commitCount={} message={:?} head={} origin/main={} scratch={} localUnpushed={}",
        outcome.kind,
        outcome.commit_count,
        outcome.message,
        &head_after[..7],
        &remote.head()[..7],
        repo.root.join("scratch.txt").is_file(),
        &local_unpushed[..7]
    );

    assert_eq!(outcome.kind, "forceUpdate");
    assert_eq!(head_after, remote.head(), "HEAD 应等于远端 main");
    assert!(outcome.message.contains("origin/main"), "文案要写出对齐到哪：{}", outcome.message);
    assert_ne!(head_after, local_unpushed, "本地未推送的提交应被丢掉");
    assert!(repo.root.join("scratch.txt").is_file(), "未跟踪文件不会被删除");
    assert!(!repo.root.join("local.txt").exists(), "被丢掉提交带进来的文件应消失");
    // 工作区干净（除了未跟踪的那一个）
    assert_eq!(repo.dirty_count(), 1);
    // behind 归零
    let behind = repo.git(&["rev-list", "--count", "HEAD..@{u}"]).trim().to_string();
    assert_eq!(behind, "0");
}
