//! T3 写操作集成测试（架构文档 §B1 T3「完成判据」第 3 条 + team-lead 的错误码清单）。
//!
//! 硬约束：
//! - **全部在 `tempfile` 临时仓库 / 临时 bare 远端里构造**，绝不触碰被测真实仓库（仓库根）；
//! - 「外部参照」断言用 `std::process::Command` 直接跑 git，不经过被测代码，避免自己验证自己；
//! - 每条用例都 `println!` 关键数字，`cargo test --test write_ops -- --nocapture` 可读；
//! - 每例结束由 `TempDir` 自动递归删除，不留残留。
//!
//! 覆盖（20 例）：stage/unstage 往返、stage_all/unstage_all、
//! commit（只带已暂存 / 多行中文原样 / 空暂存 / 身份缺失）、create_branch 与校验、
//! stash push→pop 往返、stash pop 冲突（R-8）、push（首次 -u / 常规 / 非快进 / 无 remote）、
//! update_branch（不切分支 / 无 upstream）、update_all_branches、fetch、
//! status 行数（+N/-N / 未跟踪 / 二进制 null / 删除行）、写锁 BUSY、force_full 降级旁路。

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use tempfile::TempDir;

use zgit_lib::error::ErrCode;
use zgit_lib::state::{AppState, BusyKind};
use zgit_lib::{branch, log, ops, repo, stash, status, sync};

/* ============================== 夹具工具 ============================== */

/// 跑一条 git 命令，断言成功并返回 stdout（夹具构造 / 外部参照断言）。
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

/// 把 `-z` 输出切成条目（丢掉结尾空串）。
fn nul_items(text: &str) -> Vec<String> {
    text.split('\0')
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

/// 一个临时 git 仓库（`root` 是 `_holder` 下的子目录，便于「克隆到另一个目录」）。
struct Repo {
    _holder: TempDir,
    root: PathBuf,
}

impl Repo {
    /// 建一个空仓库（已配置提交身份；关掉 autocrlf/gpgsign，让行数断言稳定）。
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

    /// 空仓库，且**不写任何提交身份**（用于 R-6 身份缺失用例）。
    ///
    /// `user.useConfigOnly=true` 是关键，不是随手加的：
    /// 没有它时 git 会**自己猜**身份（`getpwuid` + `gethostname` 拼出 `user@host`），
    /// 而上游行为按平台不同 —— macOS / Linux 猜得出来，commit 直接成功；
    /// Windows 拼出 `...(none)` 才拒绝。也就是说「没有身份 → 提交失败」这条前提
    /// 本来只在 Windows 成立，mac CI 上必假红（实测：mac 上拿到了一个真提交 `c3ef9b8`）。
    /// `useConfigOnly` 是 git 官方开关，明确禁止自动推导，两个平台都稳定报
    /// `Author identity unknown` + `fatal: no email was given and auto-detection is disabled`，
    /// 正好落在 `error::is_identity_missing` 的认识范围里。
    fn without_identity() -> Self {
        let holder = tempfile::tempdir().expect("tempdir");
        let root = holder.path().join("repo");
        std::fs::create_dir_all(&root).expect("mkdir repo");
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        git(&root, &["config", "core.autocrlf", "false"]);
        git(&root, &["config", "user.useConfigOnly", "true"]);
        Self { _holder: holder, root }
    }

    /// 带一个初始提交（`a.txt` = `l1\n`）的仓库。
    fn with_initial_commit() -> Self {
        let repo = Self::new();
        repo.write("a.txt", "l1\n");
        repo.commit_all("chore: 初始提交");
        repo
    }

    fn root(&self) -> &Path {
        &self.root
    }

    /// 传给被测函数的路径（正斜杠、UTF-8 原样，与真实调用一致）。
    fn path(&self) -> String {
        repo::to_forward_slashes(&self.root.to_string_lossy())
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

    fn write_bytes(&self, name: &str, content: &[u8]) {
        let full = self.root.join(name);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("mkdir parent");
        }
        std::fs::write(full, content).expect("write bytes");
    }

    fn commit_all(&self, message: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", message]);
    }

    fn head_branch(&self) -> String {
        self.git(&["symbolic-ref", "--short", "HEAD"]).trim().to_string()
    }

    fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"]).trim().to_string()
    }

    /// `git diff --cached --name-only -z` 的文件清单（已暂存）。
    fn staged_names(&self) -> Vec<String> {
        nul_items(&self.git(&["diff", "--cached", "--name-only", "-z"]))
    }

    fn stash_count(&self) -> usize {
        self.git(&["stash", "list"]).lines().count()
    }

    /// 未合并（冲突）文件数（`git status --porcelain=v1` 里 `UU`/`AA` 等）。
    fn unmerged_count(&self) -> usize {
        self.git(&["status", "--porcelain=v1"])
            .lines()
            .filter(|line| line.starts_with("UU") || line.starts_with("AA") || line.starts_with("DD"))
            .count()
    }

    /// `git status --porcelain=v1` 的行数（0 = 工作区干净）。
    fn dirty_count(&self) -> usize {
        self.git(&["status", "--porcelain=v1"]).lines().count()
    }

    /// upstream 的 ahead/behind（`"ahead behind"`，空格分隔）。
    fn ahead_behind(&self) -> String {
        self.git(&["rev-list", "--left-right", "--count", "@{u}...HEAD"])
            .trim()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// 一个临时 bare 远端仓库。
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
        repo::to_forward_slashes(&self.root.to_string_lossy())
    }
}

/// 从 bare 远端克隆一份（模拟「另一台机器」），用于制造远端前进 / 分叉。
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

/* ==================== 1. stage → unstage 往返（R-9 路径） ==================== */

#[test]
fn stage_then_unstage_round_trip() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    repo.write("a.txt", "l1\nl2\n"); // 已跟踪文件被修改
    repo.write("子 目录/新 文件.txt", "x\ny\n"); // 未跟踪 + 中文/空格路径（R-9）

    let staged = ops::stage_file(&path, "子 目录/新 文件.txt").expect("git add -- <file> 应成功");
    let names_after_stage = repo.staged_names();
    println!(
        "[stage] stagedCount={} unstagedCount={} cachedNames={:?}",
        staged.staged_count, staged.unstaged_count, names_after_stage
    );
    assert_eq!(staged.staged_count, 1);
    assert_eq!(names_after_stage.len(), 1, "`git diff --cached --name-only` 应只有 1 条");
    let entry = staged
        .changes
        .iter()
        .find(|c| c.path == "子 目录/新 文件.txt")
        .expect("状态里应有该文件");
    assert!(entry.staged, "刚 add 的文件应标记为已暂存");
    assert_eq!(entry.add, Some(2), "未跟踪文件的行数应取到 2（不是 0）");
    assert_eq!(entry.del, Some(0));

    let cleared = ops::unstage_file(&path, "子 目录/新 文件.txt").expect("git restore --staged 应成功");
    let names_after_unstage = repo.staged_names();
    println!(
        "[unstage] stagedCount={} unstagedCount={} cachedNames={:?}",
        cleared.staged_count, cleared.unstaged_count, names_after_unstage
    );
    assert_eq!(cleared.staged_count, 0);
    assert!(names_after_unstage.is_empty(), "取消暂存后 `--cached --name-only` 应为空");
    assert_eq!(cleared.unstaged_count, 2, "两个文件都应回到未暂存");
}

/* ==================== 2. stage_all / unstage_all（AC-8） ==================== */

#[test]
fn stage_all_and_unstage_all() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    repo.write("a.txt", "l1 改\n");
    repo.write("b.txt", "b\n");
    repo.write("c.txt", "c\n");

    let staged = ops::stage_all(&path).expect("git add -A 应成功");
    let cached = repo.staged_names();
    println!("[stage_all] stagedCount={} cached={:?}", staged.staged_count, cached);
    assert_eq!(staged.staged_count, 3);
    assert_eq!(cached.len(), 3);
    assert_eq!(staged.unstaged_count, 0);

    let cleared = ops::unstage_all(&path).expect("git restore --staged . 应成功");
    println!(
        "[unstage_all] stagedCount={} unstagedCount={} cached={:?}",
        cleared.staged_count,
        cleared.unstaged_count,
        repo.staged_names()
    );
    assert_eq!(cleared.staged_count, 0);
    assert!(repo.staged_names().is_empty());
    assert_eq!(cleared.unstaged_count, 3);
    assert!(repo.root().join("b.txt").exists(), "取消暂存不得丢内容");
}

/* ============ 3. commit：只带已暂存文件 + 多行中文信息原样落库（AC-2） ============ */

#[test]
fn commit_only_staged_files_and_keeps_message_verbatim() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    repo.write("a.txt", "l1 本地改\n");
    repo.write("b.txt", "b 新增行\n");

    ops::stage_file(&path, "b.txt").expect("暂存 b.txt");
    let message = "feat: 提交信息保真\n\n第二段：中文、\"引号\"、& 符号、反斜杠 \\\n\n- 列表项一\n- 列表项二";
    let result = ops::commit(&path, message).expect("提交应成功");

    let body = repo.git(&["log", "-1", "--format=%B"]).trim_end().to_string();
    let committed_files = nul_items(&repo.git(&["show", "--name-only", "--format=", "-z", "HEAD"]));
    println!(
        "[commit] hash={} subject={:?} filesCommitted={} committedFiles={:?}",
        result.hash, result.subject, result.files_committed, committed_files
    );
    println!("[commit] 落库信息=\n{body}\n[/commit]");

    assert_eq!(result.files_committed, 1);
    assert_eq!(result.subject, "feat: 提交信息保真");
    assert_eq!(committed_files, vec!["b.txt".to_string()], "只应提交已暂存的 b.txt");
    assert_eq!(body, message, "提交信息应原样保留（多行 / 中文 / 引号 / 反斜杠）");
    assert!(!result.hash.is_empty());

    // 未暂存的 a.txt 仍然留在工作区且仍未暂存
    let snapshot = status::snapshot(repo.root(), false).expect("status");
    let a = snapshot.changes.iter().find(|c| c.path == "a.txt").expect("a.txt 应仍在变更列表");
    println!("[commit] a.txt staged={} status={} add={:?}", a.staged, a.status, a.add);
    assert!(!a.staged, "a.txt 没有被暂存，提交后仍是未暂存改动");
    assert_eq!(a.add, Some(1), "改一行 → +1");
    assert_eq!(a.del, Some(1), "改一行 → -1");
}

/* ============ 4. 没有暂存内容时 commit 返回 NOTHING_TO_COMMIT（AC-12） ============ */

#[test]
fn commit_without_staged_files_is_rejected() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    repo.write("a.txt", "改了但没暂存\n");
    let before = repo.head();

    let err = ops::commit(&path, "feat: 应该失败").expect_err("没有暂存内容应失败");
    println!("[commit-empty] code={:?} message={:?}", err.code, err.message);
    assert_eq!(err.code, ErrCode::NothingToCommit);
    assert_eq!(repo.head(), before, "失败时不得产生新提交");

    let empty_msg = ops::commit(&path, "   ").expect_err("空信息应失败");
    assert_eq!(empty_msg.code, ErrCode::NothingToCommit);
}

/* ============ 5. 提交身份缺失 → COMMIT_IDENTITY_MISSING（R-6） ============ */

/// 制造「真机上没有提交身份」：把进程级 `GIT_CONFIG_GLOBAL` 指向空设备（`/dev/null`，
/// Git for Windows 下等价 NUL）。**不用临时文件**——临时文件在本进程内被占用时，
/// 并行跑的其它用例去读它会得到 `Permission denied: unknown error occurred while reading
/// the configuration files`（第一版实测踩过），空设备永远可读、不会被删。
#[test]
fn commit_without_identity_returns_commit_identity_missing() {
    common::setup_data_dir();
    let repo = Repo::without_identity();
    repo.write("a.txt", "a\n");
    repo.git(&["add", "-A"]);

    let previous_global = std::env::var("GIT_CONFIG_GLOBAL").ok();
    std::env::set_var("GIT_CONFIG_GLOBAL", "/dev/null");

    let result = ops::commit(&repo.path(), "feat: 无身份提交");

    match previous_global {
        Some(value) => std::env::set_var("GIT_CONFIG_GLOBAL", value),
        None => std::env::remove_var("GIT_CONFIG_GLOBAL"),
    }

    let err = result.expect_err("没有 user.name/user.email 应失败");
    println!("[commit-identity] code={:?} detail={:?}", err.code, err.detail);
    assert_eq!(err.code, ErrCode::CommitIdentityMissing);
    assert!(err.detail.is_some(), "应保留 git 原文供「查看详细输出」");
}

/* ============ 6. create_branch 后 HEAD 切到新分支（P0-2） ============ */

#[test]
fn create_branch_switches_head_and_validates_name() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    let before = repo.head_branch();

    branch::create_branch(&path, "feature/新分支", None).expect("新建分支应成功");
    let after = repo.head_branch();
    println!("[create_branch] HEAD {before} -> {after}");
    assert_eq!(before, "main");
    assert_eq!(after, "feature/新分支");
    assert_eq!(repo.head(), repo.git(&["rev-parse", "main"]).trim(), "新分支应基于 main");

    let dup = branch::create_branch(&path, "feature/新分支", None).expect_err("重名应失败");
    println!("[create_branch] 重名 code={:?}", dup.code);
    assert_eq!(dup.code, ErrCode::BranchExists);

    let spaced = branch::create_branch(&path, "带 空格", None).expect_err("含空格应失败");
    println!("[create_branch] 含空格 code={:?} message={:?}", spaced.code, spaced.message);
    assert_eq!(spaced.code, ErrCode::InvalidBranchName);

    let empty = branch::create_branch(&path, "   ", None).expect_err("空名应失败");
    assert_eq!(empty.code, ErrCode::InvalidBranchName);

    branch::checkout_branch(&path, "main").expect("切回 main 应成功");
    assert_eq!(repo.head_branch(), "main");
}

/* ============ 7. stash push → pop 往返（P0-11） ============ */

#[test]
fn stash_push_then_pop_round_trip() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();
    repo.write("a.txt", "l1 未提交\n");
    repo.write("新文件.txt", "u1\nu2\n");

    let pushed = stash::create_stash(&path, "贮藏：中文 说明").expect("stash push -u 应成功");
    println!(
        "[stash_push] index={} files={:?} stashCount={} dirty={}",
        pushed.stash_index,
        pushed.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>(),
        repo.stash_count(),
        repo.dirty_count()
    );
    assert_eq!(pushed.stash_index, 0);
    assert_eq!(pushed.files.len(), 2, "`-u` 贮藏应同时收走未跟踪文件：{:?}", pushed.files);
    assert_eq!(repo.stash_count(), 1, "`git stash list` 应有 1 条");
    assert_eq!(repo.dirty_count(), 0, "贮藏后工作区应干净（-u 也收走了未跟踪文件）");

    let listed = stash::get_stash_list(&path).expect("stash list");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].msg, "贮藏：中文 说明");
    assert_eq!(listed[0].file_count, 2, "列表里的文件数也要含未跟踪文件");

    let popped = stash::pop_stash(&path, 0).expect("stash pop 应成功");
    println!(
        "[stash_pop] files={:?} remaining={} stashCount={} dirty={}",
        popped.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>(),
        popped.remaining,
        repo.stash_count(),
        repo.dirty_count()
    );
    assert_eq!(popped.remaining, 0);
    assert_eq!(repo.stash_count(), 0, "`git stash list` 应少一条（变 0）");

    let snapshot = status::snapshot(repo.root(), false).expect("status");
    let modified = snapshot.changes.iter().find(|c| c.path == "a.txt").expect("a.txt 应回来");
    let untracked = snapshot.changes.iter().find(|c| c.path == "新文件.txt").expect("未跟踪文件应回来");
    println!(
        "[stash_pop] a.txt staged={} add={:?}/{:?} 新文件.txt staged={} add={:?}",
        modified.staged, modified.add, modified.del, untracked.staged, untracked.add
    );
    assert!(!modified.staged, "弹出后应回到未暂存");
    assert_eq!(modified.add, Some(1));
    assert_eq!(modified.del, Some(1));
    assert!(!untracked.staged);
    // v0.41：未跟踪文件不再逐个算行数（成本 >> 收益），前端按 `+?` 渲染
    assert!(untracked.add.is_none(), "未跟踪文件不给行数");
    assert!(untracked.del.is_none());
}

/* ============ 8. stash pop 冲突 → STASH_CONFLICT 且贮藏保留（R-8） ============ */

#[test]
fn stash_pop_conflict_returns_stash_conflict_and_keeps_stash() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let path = repo.path();

    // 改一行 → 贮藏
    repo.write("a.txt", "l1\nSTASHED\n");
    stash::create_stash(&path, "冲突用贮藏").expect("stash push");
    assert_eq!(repo.stash_count(), 1);

    // 同一个文件在同一位置再改一次并提交 → pop 必然冲突
    repo.write("a.txt", "l1\nCONFLICTING\n");
    repo.commit_all("chore: 冲突制造");

    let err = stash::pop_stash(&path, 0).expect_err("应报冲突");
    println!(
        "[stash-conflict] code={:?} message={:?} stashCount={} unmerged={}",
        err.code,
        err.message,
        repo.stash_count(),
        repo.unmerged_count()
    );
    assert_eq!(err.code, ErrCode::StashConflict);
    assert_eq!(repo.stash_count(), 1, "R-8：冲突时贮藏必须保留，不能自动删除");
    assert_eq!(repo.unmerged_count(), 1, "冲突文件应处于未合并状态（U）");

    // 冲突文件在未暂存框里以 U 出现（前端据此置顶展示）
    let snapshot = status::snapshot(repo.root(), false).expect("status");
    let conflicted = snapshot.changes.iter().find(|c| c.path == "a.txt").expect("a.txt");
    println!("[stash-conflict] status={} staged={}", conflicted.status, conflicted.staged);
    assert_eq!(conflicted.status, "U");
    assert!(!conflicted.staged);
}

/* ============ 9. 无 upstream 的 push 自动 -u（R-5，team-lead 裁决方案 B） ============ */

#[test]
fn push_without_upstream_creates_upstream() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);

    let outcome = sync::push(&repo.path()).expect("无 upstream 的首次推送应自动 push -u");
    let upstream = repo
        .git(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .trim()
        .to_string();
    println!(
        "[push -u] upstreamCreated={} message={:?} upstream={} aheadBehind={}",
        outcome.upstream_created,
        outcome.message,
        upstream,
        repo.ahead_behind()
    );

    assert!(outcome.upstream_created, "首次推送应回包 upstreamCreated=true");
    assert_eq!(upstream, "origin/main");
    assert_eq!(repo.ahead_behind(), "0 0", "推送后 ahead 应为 0");
    assert_eq!(
        repo.git(&["rev-parse", "origin/main"]).trim(),
        repo.head(),
        "origin/main 应指向同一个提交"
    );
}

/* ============ 10. 常规 push：ahead 归零 + origin/<b> 指向新提交（AC-3） ============ */

#[test]
fn push_to_bare_remote_clears_ahead() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    sync::push(&repo.path()).expect("首次推送");

    repo.write("a.txt", "l1 第二次\n");
    repo.commit_all("feat: 第二个提交");
    let ahead_before = repo.git(&["rev-list", "--count", "@{u}..HEAD"]).trim().to_string();

    let outcome = sync::push(&repo.path()).expect("常规 push 应成功");
    let ahead_after = repo.ahead_behind();
    println!(
        "[push] aheadBefore={} commitCount={} upstreamCreated={} aheadAfter={} origin/main={} HEAD={}",
        ahead_before,
        outcome.commit_count,
        outcome.upstream_created,
        ahead_after,
        repo.git(&["rev-parse", "--short", "origin/main"]).trim(),
        repo.git(&["rev-parse", "--short", "HEAD"]).trim()
    );

    assert_eq!(ahead_before, "1");
    assert_eq!(outcome.commit_count, 1);
    assert!(!outcome.upstream_created, "已有 upstream 时不应再回包 upstreamCreated");
    assert_eq!(ahead_after, "0 0", "推送后 ahead 应归零");
    assert_eq!(
        repo.git(&["rev-parse", "origin/main"]).trim(),
        repo.head(),
        "origin/main 应指向新提交"
    );

    // 再推一次：没有需要推送的提交
    let again = sync::push(&repo.path()).expect("再推一次");
    println!("[push-again] commitCount={} message={:?}", again.commit_count, again.message);
    assert_eq!(again.commit_count, 0);
    assert!(again.message.contains("没有需要推送"));
}

/* ============ 11. 非快进 push → NON_FAST_FORWARD（R-7） ============ */

#[test]
fn push_non_fast_forward_is_classified() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    sync::push(&repo.path()).expect("首次推送");

    // 另一个克隆往同一个远端提交 → 远端前进
    let other = clone_remote(&remote);
    other.write("other.txt", "o\n");
    other.commit_all("feat: 克隆侧提交");
    other.git(&["push", "-q", "origin", "main"]);

    // 本地也提交（未 fetch）→ 分叉 → push 被拒
    repo.write("a.txt", "l1 本地提交\n");
    repo.commit_all("feat: 本地提交");

    let err = sync::push(&repo.path()).expect_err("分叉后的 push 应失败");
    println!("[push-non-ff] code={:?} message={:?}", err.code, err.message);
    if let Some(detail) = err.detail.as_deref() {
        println!("[push-non-ff] detail 前 200 字：{}", detail.chars().take(200).collect::<String>());
    }
    assert_eq!(err.code, ErrCode::NonFastForward);
    assert!(err.detail.is_some(), "detail 应保留 git 原文");
    let detail = err.detail.unwrap_or_default().to_lowercase();
    assert!(
        detail.contains("rejected") || detail.contains("non-fast-forward") || detail.contains("fetch first"),
        "detail 应含 rejected / non-fast-forward：{detail}"
    );

    // 远端没有被改动
    let bare_head = Command::new("git")
        .args(["rev-parse", "refs/heads/main"])
        .current_dir(remote.root.as_path())
        .output()
        .expect("spawn git");
    assert_eq!(
        String::from_utf8_lossy(&bare_head.stdout).trim(),
        other.head(),
        "被拒后远端不应变化"
    );
}

/* ============ 12. 没有 remote 时 push → NO_REMOTE（R-5） ============ */

#[test]
fn push_without_remote_returns_no_remote() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let err = sync::push(&repo.path()).expect_err("没有 remote 应失败");
    println!("[push-no-remote] code={:?} message={:?}", err.code, err.message);
    assert_eq!(err.code, ErrCode::NoRemote);

    let fetch_err = sync::fetch(&repo.path()).expect_err("fetch 也应报 NO_REMOTE");
    assert_eq!(fetch_err.code, ErrCode::NoRemote);
}

/* ============ 13. update_branch：不切换分支也快进（P0-10 / AC-4） ============ */

#[test]
fn update_branch_fast_forwards_without_switching() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);
    repo.git(&["branch", "side"]);
    repo.git(&["push", "-q", "-u", "origin", "side"]);

    // 远端 side 前进（本地没有 fetch，update_branch 必须自己先 fetch）
    let other = clone_remote(&remote);
    other.git(&["switch", "-q", "-c", "side", "origin/side"]);
    other.write("side.txt", "s1\n");
    other.commit_all("feat: side 前进");
    other.git(&["push", "-q", "origin", "side"]);

    let current_before = repo.head_branch();
    let outcome = sync::update_branch(&repo.path(), "side").expect("应快进 side");
    let side = repo.git(&["rev-parse", "side"]).trim().to_string();
    let origin_side = repo.git(&["rev-parse", "origin/side"]).trim().to_string();
    println!(
        "[update_branch] current={} -> {} updatedCount={} commitCount={} side={} origin/side={}",
        current_before,
        repo.head_branch(),
        outcome.updated_count,
        outcome.commit_count,
        side.get(..7).unwrap_or(&side),
        origin_side.get(..7).unwrap_or(&origin_side)
    );

    assert_eq!(repo.head_branch(), current_before, "update_branch 绝不能切换分支");
    assert_eq!(outcome.commit_count, 1);
    assert_eq!(side, origin_side, "side 应被快进到 origin/side");
}

/* ============ 14. update_branch 对无 upstream 分支 → NO_UPSTREAM ============ */

#[test]
fn update_branch_without_upstream_returns_no_upstream() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    // 有 remote，避免走到「无法解析 remote」的歧路；但 main 没有 upstream
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);

    let err = sync::update_branch(&repo.path(), "main").expect_err("没有 upstream 应失败");
    println!("[update_branch-no-upstream] code={:?} message={:?}", err.code, err.message);
    assert_eq!(err.code, ErrCode::NoUpstream);
}

/* ============ 15. update_all_branches：逐分支结果 + 跳过当前分支（X-01） ============ */

#[test]
fn update_all_branches_reports_per_branch_results() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);
    repo.git(&["branch", "side"]);
    repo.git(&["push", "-q", "-u", "origin", "side"]);
    repo.git(&["branch", "local-only"]); // 没有上游 → skipped

    let main_before = repo.git(&["rev-parse", "main"]).trim().to_string();

    // 远端 main（= 当前分支）与 side 都前进
    let other = clone_remote(&remote);
    other.write("main2.txt", "m\n");
    other.commit_all("feat: 远端 main 前进");
    other.git(&["push", "-q", "origin", "main"]);
    other.git(&["switch", "-q", "-c", "side", "origin/side"]);
    other.write("side2.txt", "s\n");
    other.commit_all("feat: 远端 side 前进");
    other.git(&["push", "-q", "origin", "side"]);

    let report = sync::update_all_branches(&repo.path()).expect("更新其他分支应成功");
    let summary: Vec<String> = report
        .branches
        .iter()
        .map(|b| format!("{}={}(+{})", b.name, b.kind, b.commit_count))
        .collect();
    println!(
        "[update_all] updatedCount={} commitCount={} skipped={} branches={:?}",
        report.updated_count, report.commit_count, report.skipped, summary
    );

    // X-01：当前分支（main）跳过，只更新别的分支
    let main_entry = report
        .branches
        .iter()
        .find(|b| b.name == "main")
        .expect("main 应出现在结果里");
    assert_eq!(main_entry.kind, "skipped", "当前分支必须被跳过");
    assert_eq!(
        main_entry.detail.as_deref(),
        Some("当前分支请用「拉取」"),
        "跳过的原因要写清楚"
    );
    assert_eq!(
        repo.git(&["rev-parse", "main"]).trim(),
        main_before,
        "当前分支不得被「更新其他分支」移动"
    );

    assert!(report.updated_count >= 1, "side 应被快进");
    assert!(report.commit_count >= 1, "应至少快进 1 个提交");
    assert!(report.skipped >= 1, "local-only 没有上游，应计入 skipped");
    assert!(report.branches.iter().any(|b| b.name == "side" && b.kind == "updated"));
    assert!(report.branches.iter().any(|b| b.name == "local-only" && b.kind == "skipped"));
    assert_eq!(
        repo.git(&["rev-parse", "side"]).trim(),
        repo.git(&["rev-parse", "origin/side"]).trim(),
        "side 应快进到 origin/side"
    );
    // 当前分支的 behind 仍在（未被清零）
    let behind = repo.git(&["rev-list", "--count", "main..origin/main"]).trim().to_string();
    assert_ne!(behind, "0", "当前分支的 behind 不应被清零");
}

/* ============ 16. fetch 报告更新的远程引用数（P0-9） ============ */

#[test]
fn fetch_reports_updated_refs() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    let other = clone_remote(&remote);
    other.write("o.txt", "o\n");
    other.commit_all("feat: 远端前进");
    other.git(&["push", "-q", "origin", "main"]);

    let outcome = sync::fetch(&repo.path()).expect("fetch --all --prune 应成功");
    println!(
        "[fetch] kind={} updatedCount={} message={:?}",
        outcome.kind, outcome.updated_count, outcome.message
    );
    assert_eq!(outcome.kind, "fetch");
    assert!(outcome.updated_count >= 1, "应有至少 1 个远程引用被更新（git 把 `->` 行打在 stderr）");
    assert_eq!(outcome.commit_count, 0);
    assert!(!outcome.upstream_created);
    assert_eq!(
        repo.git(&["rev-parse", "origin/main"]).trim(),
        other.head(),
        "fetch 后 origin/main 应指向远端最新提交"
    );
}

/* ============ 17. status 行数：已跟踪 / 未跟踪 / 二进制（R-10、+? 规则） ============ */

#[test]
fn status_reports_line_counts_and_none_for_binary() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    // a.txt 初始是 "l1\n" → 这里变成 3 行：纯新增 2 行、0 删除
    repo.write("a.txt", "l1\nl2 新增\nl3 新增\n");
    repo.write("未跟踪.txt", "u1\nu2\nu3\n");
    repo.write_bytes("logo.bin", &[0x89, 0x00, 0x01, 0x02, 0x00]);

    let snapshot = status::snapshot(repo.root(), false).expect("status 应成功");
    for change in &snapshot.changes {
        println!(
            "[status] {} status={} staged={} add={:?} del={:?} binary={}",
            change.path, change.status, change.staged, change.add, change.del, change.binary
        );
    }

    // 外部参照：changes 条数必须与 `git status --porcelain=v2` 的非表头行数一致
    let raw = repo.git(&["status", "--porcelain=v2", "--branch", "--no-renames"]);
    let expected = raw.lines().filter(|line| !line.trim().is_empty() && !line.starts_with('#')).count();
    println!("[status] changes={} gitLines={}", snapshot.changes.len(), expected);
    assert_eq!(snapshot.changes.len(), expected);

    let tracked = snapshot.changes.iter().find(|c| c.path == "a.txt").expect("a.txt");
    assert_eq!(tracked.add, Some(2), "已跟踪文件应取到 numstat 的新增行数");
    assert_eq!(tracked.del, Some(0), "这个 fixture 没有删除行 → 必须是 Some(0)，不能是 null");
    assert!(!tracked.binary);

    let untracked = snapshot.changes.iter().find(|c| c.path == "未跟踪.txt").expect("未跟踪.txt");
    // v0.41：未跟踪文件不参与行数统计（逐个 `--no-index` / 读盘是巨大工作区的主因）
    assert!(untracked.add.is_none(), "未跟踪文件不给行数（前端 `+?`）");
    assert!(untracked.del.is_none());

    let binary = snapshot.changes.iter().find(|c| c.path == "logo.bin").expect("logo.bin");
    // v0.41：未跟踪文件既不数行数也不预判二进制（各自都要多一次读盘）；二进制性质由
    // 打开 diff 时 `get_diff` 读首 8KB 判定。这里只要求「不给出假数字」。
    assert!(!binary.binary, "未跟踪文件不做二进制预判");
    assert_eq!(binary.add, None, "取不到行数时必须是 None，绝不能是 0");
    assert_eq!(binary.del, None);

    // 任何改动都不允许出现「+0 -0」这种误导性组合（除非文件真的是空的）
    for change in &snapshot.changes {
        if change.path == "未跟踪.txt" {
            continue;
        }
        assert!(
            !(change.add == Some(0) && change.del == Some(0)),
            "{} 出现了 +0 -0",
            change.path
        );
    }
}

/* ============ 18. status 删除行：真正删掉一行必须得到 del = Some(1) ============ */

#[test]
fn status_deletion_reports_del_lines() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("two.txt", "keep\nremove-me\n");
    repo.commit_all("chore: 两行文件");
    // 删掉一行 → numstat 应为 +0 -1
    repo.write("two.txt", "keep\n");

    let snapshot = status::snapshot(repo.root(), false).expect("status");
    let entry = snapshot.changes.iter().find(|c| c.path == "two.txt").expect("two.txt");
    println!(
        "[status-del] {} status={} add={:?} del={:?}",
        entry.path, entry.status, entry.add, entry.del
    );
    assert_eq!(entry.add, Some(0));
    assert_eq!(entry.del, Some(1), "删一行必须是 Some(1)");
}

/* ============ 19. 写锁：第二次并发调用立即 BUSY，不排队（§A6-1） ============ */

#[test]
fn write_lock_second_call_is_busy_and_does_not_queue() {
    common::setup_data_dir();
    let state = AppState::new();

    let first = state.try_begin_write(BusyKind::Stage).expect("第一次应拿到写锁");
    let started = Instant::now();
    // WriteToken 不实现 Debug，因此不能用 expect_err
    let second = match state.try_begin_write(BusyKind::Commit) {
        Ok(_) => panic!("第二次并发写必须拒绝，却拿到了写锁"),
        Err(e) => e,
    };
    let waited = started.elapsed();
    println!(
        "[busy] secondCode={:?} waited={:?}（必须毫秒级返回，不能等第一次释放）",
        second.code, waited
    );
    assert_eq!(second.code, ErrCode::Busy);
    assert!(waited < Duration::from_millis(200), "BUSY 必须立即返回，不能排队：{waited:?}");

    drop(first);
    let third = state.try_begin_write(BusyKind::Commit).expect("释放后应能再拿到");
    drop(third);
}

/* ============ 20. force_full：未跟踪文件过多时降级，强制完整后恢复（R-10） ============ */

#[test]
fn force_full_bypasses_untracked_downgrade() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();
    // 200 个未跟踪文件，**放在仓库根**：`git status -u normal` 会把未跟踪目录折叠成一条
    // （`? bulk/`），只有根级文件才会逐条列出，这里要的正是逐条。
    for index in 0..200 {
        repo.write(&format!("bulk{index:03}.txt"), "a\nb\n");
    }

    // 正常一次 status：应当完整（200 条），untracked_hidden=false
    let full = status::snapshot(repo.root(), false).expect("完整 status");
    println!(
        "[force_full] full.changes={} untrackedHidden={}",
        full.changes.len(),
        full.untracked_hidden
    );
    assert!(!full.untracked_hidden);
    assert_eq!(full.changes.len(), 200, "200 个未跟踪文件应逐条出现在 changes 里");
    assert!(
        full.changes.iter().all(|c| c.add.is_none()),
        "未跟踪文件不再逐个算行数（v0.41：200 个文件就是 200 次读盘，换来的只是一个 +N）"
    );

    // 降级态（huge_worktree 标记生效后）：未跟踪文件被隐藏
    let downgraded = status::snapshot(repo.root(), true).expect("降级 status");
    println!(
        "[force_full] downgraded.changes={} untrackedHidden={}",
        downgraded.changes.len(),
        downgraded.untracked_hidden
    );
    assert!(downgraded.untracked_hidden);
    assert!(downgraded.changes.is_empty(), "`--untracked-files=no` 下应看不到未跟踪文件");

    // 标记 API：mark → true，clear（force_full 成功后调用）→ false
    let state = AppState::new();
    let path = repo.path();
    assert!(!state.is_huge(&path));
    state.mark_huge(&path);
    assert!(state.is_huge(&path), "mark_huge 后应置位");
    state.clear_huge(&path);
    assert!(!state.is_huge(&path), "force_full 成功后应清除标记");

    // 阈值可被环境变量覆盖（QA 用）：置 1ms 后任何一次 status 都算「慢」
    std::env::set_var("ZGIT_HUGE_STATUS_MS", "1");
    let slow = status::run(repo.root(), false).expect("status::run");
    std::env::remove_var("ZGIT_HUGE_STATUS_MS");
    println!("[force_full] slow flag with 1ms threshold = {}", slow.slow);
    assert!(slow.slow, "阈值调成 1ms 后应判定为慢，用于走降级路径");
}

/* ============ 21. 历史列表的「未推送」标记（Commit.unpushed） ============ */

/// 造一个「已推送 1 条 + 本地领先 2 条」的仓库，返回 (repo, remote, 两个本地提交的 hash)。
fn repo_ahead_of_upstream() -> (Repo, Remote, Vec<String>) {
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    repo.write("b.txt", "b\n");
    repo.commit_all("feat: 本地 1");
    let first = repo.head();
    repo.write("c.txt", "c\n");
    repo.commit_all("feat: 本地 2");
    let second = repo.head();
    (repo, remote, vec![first, second])
}

#[test]
fn log_marks_only_commits_ahead_of_upstream() {
    common::setup_data_dir();
    let (repo, _remote, local) = repo_ahead_of_upstream();

    let page = log::get_log(&repo.path(), 0, 50, None, None, None, None).expect("log 应成功");
    let flags: Vec<(String, bool)> = page
        .commits
        .iter()
        .map(|c| (c.msg.clone(), c.unpushed))
        .collect();
    println!("[unpushed] commits={flags:?}");

    assert_eq!(page.commits.len(), 3, "应有 3 条提交");
    // 最新两条是本地新增 → 未推送；初始提交已推送 → 不算
    assert!(page.commits[0].unpushed, "最新一条应标记未推送");
    assert!(page.commits[1].unpushed, "倒数第二条应标记未推送");
    assert!(!page.commits[2].unpushed, "已推送的初始提交不应标记");
    // 数量与 git 自己的算法一致（= 工具行 ↑N）
    let ahead = repo.git(&["rev-list", "--count", "@{u}..HEAD"]).trim().to_string();
    assert_eq!(ahead, "2");
    assert_eq!(page.commits.iter().filter(|c| c.unpushed).count(), 2);
    // 标记的正是 rev-list 给出的那两条
    let expected: Vec<String> = repo
        .git(&["rev-list", "HEAD", "--not", "@{u}"])
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    assert_eq!(expected.len(), 2);
    for commit in page.commits.iter().filter(|c| c.unpushed) {
        assert!(expected.contains(&commit.hash), "多标了 {}", commit.short_hash);
        assert!(local.contains(&commit.hash));
    }
}

#[test]
fn log_marks_nothing_without_upstream() {
    common::setup_data_dir();
    let repo = Repo::with_initial_commit();

    let page = log::get_log(&repo.path(), 0, 50, None, None, None, None).expect("无上游也要正常返回历史");
    println!(
        "[unpushed-no-upstream] count={} any={}",
        page.commits.len(),
        page.commits.iter().any(|c| c.unpushed)
    );
    assert_eq!(page.commits.len(), 1);
    assert!(page.commits.iter().all(|c| !c.unpushed), "无上游时不应有任何标记");
}

#[test]
fn log_clears_unpushed_after_push() {
    common::setup_data_dir();
    let (repo, _remote, _local) = repo_ahead_of_upstream();

    let before = log::get_log(&repo.path(), 0, 50, None, None, None, None).expect("log");
    let before_count = before.commits.iter().filter(|c| c.unpushed).count();
    assert_eq!(before_count, 2);

    repo.git(&["push", "-q", "origin", "main"]);

    let after = log::get_log(&repo.path(), 0, 50, None, None, None, None).expect("log");
    let after_count = after.commits.iter().filter(|c| c.unpushed).count();
    let ahead = repo.git(&["rev-list", "--count", "@{u}..HEAD"]).trim().to_string();
    println!("[unpushed-after-push] before={before_count} after={after_count} ahead={ahead}");
    assert_eq!(ahead, "0", "推送后 ↑ 应为 0");
    assert_eq!(after_count, 0, "推送后不应再有未推送标记");
}

#[test]
fn log_marks_by_viewed_ref_and_survives_detached_head() {
    common::setup_data_dir();
    let (repo, _remote, _local) = repo_ahead_of_upstream();
    // 另建一个已推送完的分支：按它筛选时不应有标记
    repo.git(&["branch", "side"]);
    repo.git(&["push", "-q", "-u", "origin", "side"]);

    let by_side = log::get_log(&repo.path(), 0, 50, Some("side"), None, None, None).expect("按分支筛选");
    println!(
        "[unpushed-by-ref] sideCount={} any={}",
        by_side.commits.len(),
        by_side.commits.iter().any(|c| c.unpushed)
    );
    assert!(by_side.commits.iter().all(|c| !c.unpushed), "side 已推送，不应有标记");

    // detached HEAD：拿不到当前分支 → 全部 false，且历史照常返回（降级不报错）
    repo.git(&["switch", "--detach", "-q", "HEAD"]);
    let detached = log::get_log(&repo.path(), 0, 50, None, None, None, None).expect("detached 也要能看历史");
    println!(
        "[unpushed-detached] count={} any={}",
        detached.commits.len(),
        detached.commits.iter().any(|c| c.unpushed)
    );
    assert!(detached.commits.len() >= 3);
    assert!(detached.commits.iter().all(|c| !c.unpushed), "detached 时不应打标");
}

#[test]
fn log_marks_unpushed_across_pages() {
    common::setup_data_dir();
    // 已推送 1 条 + 本地 4 条未推送；每页 2 条 → 第 2 页也必须带标记
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["push", "-q", "-u", "origin", "main"]);
    for index in 0..4 {
        repo.write(&format!("local{index}.txt"), "x\n");
        repo.commit_all(&format!("feat: 本地第 {} 条", index + 1));
    }

    let page1 = log::get_log(&repo.path(), 0, 2, None, None, None, None).expect("第 1 页");
    let page2 = log::get_log(&repo.path(), 2, 2, None, None, None, None).expect("第 2 页");
    let marks1 = page1.commits.iter().filter(|c| c.unpushed).count();
    let marks2 = page2.commits.iter().filter(|c| c.unpushed).count();
    println!(
        "[unpushed-paging] page1={} page2={} (每页 2 条，共 4 条未推送)",
        marks1, marks2
    );
    assert_eq!(page1.commits.len(), 2);
    assert_eq!(page2.commits.len(), 2);
    assert_eq!(marks1, 2, "第 1 页两条都应标记");
    assert_eq!(marks2, 2, "第 2 页两条也应标记（未超过页大小时同样不能漏）");
    // 第 3 页只剩已推送的初始提交
    let page3 = log::get_log(&repo.path(), 4, 2, None, None, None, None).expect("第 3 页");
    assert!(page3.commits.iter().all(|c| !c.unpushed));
}

/* ============ 22. 远端 tag 集合（侧栏「本地」徽标的数据源） ============ */

/// 远端 tag 用例的护栏：把 `ls-remote` 超时放宽到 30s（进程内一次）。
///
/// 默认 5s 是**产品口径**（网络慢就该放弃、不打徽标）；但本文件的 28 个用例是并发的，
/// 它们各自狂拉 git 进程时，本地 bare 仓库的 `ls-remote` 也可能被 CPU 抢占到 >5s，
/// 于是「本应成功」的用例假红。放宽超时只影响测试进程，不改产品行为。
fn relax_ls_remote_timeout() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| std::env::set_var("ZGIT_LS_REMOTE_MS", "30000"));
}



#[test]
fn remote_tags_reports_only_tags_present_on_remote() {
    common::setup_data_dir();
    relax_ls_remote_timeout();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);

    // 远端有 v1；本地多打一个 v2（没推）→ 只有 v2 是「仅本地」
    repo.git(&["tag", "v1"]);
    repo.git(&["push", "-q", "origin", "v1"]);
    repo.git(&["tag", "v2"]);

    let result = zgit_lib::refs::get_remote_tags(&repo.path());
    println!("[remote-tags] ok={} names={:?}", result.ok, result.names);
    assert!(result.ok, "有 remote 且命令成功时 ok 必须为 true");
    assert!(result.names.iter().any(|name| name == "v1"), "远端有 v1");
    assert!(!result.names.iter().any(|name| name == "v2"), "v2 只在本地，不应出现在远端集合");
    // peeled（`^{}`）条目不能被当成一个 tag
    assert!(result.names.iter().all(|name| !name.ends_with("^{}")));
}

#[test]
fn remote_tags_is_unknown_without_remote() {
    common::setup_data_dir();
    relax_ls_remote_timeout();
    let repo = Repo::with_initial_commit();
    repo.git(&["tag", "v1"]);

    let result = zgit_lib::refs::get_remote_tags(&repo.path());
    println!("[remote-tags-no-remote] ok={} names={:?}", result.ok, result.names);
    assert!(!result.ok, "没有 remote 时必须是 ok=false（未知，而不是「一个都没有」）");
    assert!(result.names.is_empty());
}

#[test]
fn remote_tags_cache_hits_and_invalidates() {
    common::setup_data_dir();
    relax_ls_remote_timeout();
    let repo = Repo::with_initial_commit();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.git(&["tag", "v1"]);
    repo.git(&["push", "-q", "origin", "v1"]);

    let state = AppState::new();
    let store = |names: &[String]| state.store_remote_tags(&repo.path(), names);

    // 未缓存
    assert!(state.cached_remote_tags(&repo.path()).is_none());
    store(&["v1".to_string()]);
    // 命中
    assert_eq!(state.cached_remote_tags(&repo.path()), Some(vec!["v1".to_string()]));

    // 失效后不再命中
    state.invalidate_remote_tags(&repo.path());
    assert!(state.cached_remote_tags(&repo.path()).is_none());

    // 失效只影响该仓库：别的路径仍可各自缓存
    store(&["v1".to_string()]);
    state.invalidate_remote_tags("D:/some/other/repo");
    assert_eq!(state.cached_remote_tags(&repo.path()), Some(vec!["v1".to_string()]));

    // 推送 v2 后，远端集合真的变了 —— 由失效逻辑保证下次会重新查
    repo.git(&["tag", "v2"]);
    repo.git(&["push", "-q", "origin", "v2"]);
    state.invalidate_remote_tags(&repo.path());
    let fresh = zgit_lib::refs::get_remote_tags(&repo.path());
    println!("[remote-tags-after-push] names={:?}", fresh.names);
    assert!(fresh.names.iter().any(|name| name == "v2"), "推送后远端应含 v2");
}

#[test]
fn ls_remote_output_is_parsed_without_peeled_refs() {
    let stdout = "a1b2c3\trefs/tags/v1\n\
                  d4e5f6\trefs/tags/v1^{}\n\
                  a1b2c3\trefs/tags/v2.0\n\
                  999999\trefs/heads/main\n";
    let names = zgit_lib::refs::parse_ls_remote_tags(stdout);
    println!("[parse-ls-remote] {names:?}");
    assert_eq!(names, vec!["v1".to_string(), "v2.0".to_string()]);
}
