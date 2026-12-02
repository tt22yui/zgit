//! QA 独立验收：「变基更新」（`git pull --rebase`）后端行为的**真实仓库**集成测试。
//!
//! 与 `sync.rs` 里的单测不同，这里**不喂假 stderr**：每个用例都在 `tempfile` 里
//! 用真 git 造出裸远端 + 两份克隆，再让被测代码（`sync::pull_rebase`）去跑真正的
//! `git pull --rebase`。单测能证明「给定这段 stderr，判据选对了码」，只有真实仓库
//! 能证明「git 真的吐出这段 stderr，而且仓库真的停在 rebase 中间态」。
//!
//! 覆盖（对应验收清单）：
//! 1. 成功路径：本地提交被重放到远端最新之上（线性历史、hash 变化、计数正确）；
//! 2. **冲突路径**（最关键）：码是 `OPERATION_CONFLICT` 而不是 `GIT_FAILED`，
//!    文案带续做 / 放弃命令，detail 里能看到冲突文件名，且仓库真的停在 `rebase in progress`；
//! 3. 工作区脏：跟踪文件有改动 → `WORKTREE_DIRTY`，且仓库没被改动；
//! 4. 只有未跟踪文件：git 本体允许（实测），后端也允许 —— 前端预检的判据
//!    （「未跟踪」= `status == 'A' && !staged`）用**真实 status 流水线**单独验一遍；
//! 5. 已是最新 / 无 remote / 无 upstream / detached 的分支覆盖；
//! 6. 进度回调：`pull_rebase_with` 必须走带 `--progress` 的路径，否则一条 tick 都收不到。
//!
//! 用完即弃：所有目录都在 `tempfile::tempdir()` 下，进程退出自动回收，不碰本仓库。

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use tempfile::TempDir;

use zgit_lib::conflict;
use zgit_lib::error::ErrCode;
use zgit_lib::progress::ProgressTick;
use zgit_lib::sync;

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

/// 跑一条 git 命令，**不**断言成功，返回 (退出码, stdout+stderr)。
fn git_raw(dir: &Path, args: &[&str]) -> (i32, String) {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("spawn git");
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    (out.status.code().unwrap_or(-1), text)
}

/// 一个临时工作仓库。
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
        Self::tune(&root);
        Self { _holder: holder, root }
    }

    /// 统一关掉签名 / 换行转换：CI 与开发机的默认配置不同，不钉死会出假失败。
    fn tune(root: &Path) {
        git(root, &["config", "user.name", "QA 严过关"]);
        git(root, &["config", "user.email", "qa@example.com"]);
        git(root, &["config", "commit.gpgsign", "false"]);
        git(root, &["config", "core.autocrlf", "false"]);
    }

    fn path(&self) -> String {
        self.root.to_string_lossy().replace('\\', "/")
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.root, args)
    }

    fn git_raw(&self, args: &[&str]) -> (i32, String) {
        git_raw(&self.root, args)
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

    fn head_subject(&self) -> String {
        self.git(&["log", "-1", "--pretty=%s"]).trim().to_string()
    }

    /// `git status --porcelain` 的行数（0 = 干净）。
    fn dirty_count(&self) -> usize {
        self.git(&["status", "--porcelain=v1"]).lines().count()
    }

    /// 仓库是否停在 rebase 中间态（合并后端与 apply 后端两条路径都认）。
    fn rebase_in_progress(&self) -> bool {
        let merge = self.root.join(".git/rebase-merge");
        let apply = self.root.join(".git/rebase-apply");
        merge.is_dir() || apply.is_dir()
    }

    /// `git status --porcelain=v1` 的文本（外部参照：不经过被测代码）。
    fn status_text(&self) -> String {
        self.git(&["status", "--porcelain=v1", "--branch"])
    }

    /// 人类可读的 `git status`（porcelain 模式**不打印** rebase 中间态那几行横幅，
    /// 要看「你在变基中」必须用默认格式）。
    fn status_long(&self) -> String {
        self.git(&["status"])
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
}

/// 从 bare 远端克隆一份（模拟「另一台机器」）。
fn clone_remote(remote: &Remote) -> Repo {
    let holder = tempfile::tempdir().expect("tempdir");
    let root = holder.path().join("clone");
    let target = root.to_string_lossy().to_string();
    git(holder.path(), &["clone", "-q", &remote.path(), &target]);
    Repo::tune(&root);
    Repo { _holder: holder, root }
}

/// 「本地 1 个提交 + 远端 1 个提交」的分叉夹具：这正是 `--ff-only` 做不到、
/// 只有变基能解的局面（本功能存在的理由）。
///
/// `same_line = true` 时两边改**同一行** → 变基必然冲突；
/// `false` 时改不同文件 → 变基干净成功。
fn diverged(same_line: bool) -> (Repo, Remote) {
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);

    repo.write("a.txt", "line1\nline2\nline3\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    // 远端前进（另一个克隆提交并推送）
    let other = clone_remote(&remote);
    if same_line {
        other.write("a.txt", "line1\nREMOTE-side\nline3\n");
        other.commit_all("feat: 远端改同一行");
    } else {
        other.write("remote.txt", "r\n");
        other.commit_all("feat: 远端前进");
    }
    other.git(&["push", "-q", "origin", "main"]);

    // 本地也提交一条（未推送）→ 分叉
    if same_line {
        repo.write("a.txt", "line1\nLOCAL-side\nline3\n");
        repo.commit_all("feat: 本地改同一行");
    } else {
        repo.write("local.txt", "l\n");
        repo.commit_all("feat: 本地未推送");
    }
    (repo, remote)
}

/* ========================= 1. 成功路径 ========================= */

/// 分叉且不冲突 → 本地提交被重放，历史线性，计数分开数（重放 1 / 新到 0）。
#[test]
fn rebase_pull_replays_local_commit_on_top_of_remote() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(false);
    let before = repo.head();
    // 先 fetch：`origin/main` 是本地引用，远端刚被另一个克隆推过，不 fetch 它还停在旧值。
    // 下面既要用它做「--ff-only 做不到」的外部参照，也要用它算线性历史的落点。
    repo.git(&["fetch", "-q", "origin"]);
    let remote_head = repo.git(&["rev-parse", "origin/main"]).trim().to_string();

    // 外部参照：`--ff-only` 确实做不到（否则这条用例证明不了本功能的价值）
    let ff = repo.git_raw(&["merge", "--ff-only", "origin/main"]);
    assert_ne!(ff.0, 0, "--ff-only 在分叉时必须失败，这是「变基更新」的存在理由");
    assert_eq!(repo.head(), before, "ff-only 拒绝后 HEAD 不许动（它做不到就是做不到）");

    let outcome = sync::pull_rebase(&repo.path()).expect("分叉但无冲突时应变基成功");
    let after = repo.head();

    println!(
        "[rebase-ok] before={} after={} remote={} updated={} commits={} msg={}",
        &before[..7],
        &after[..7],
        &remote_head[..7],
        outcome.updated_count,
        outcome.commit_count,
        outcome.message
    );

    // 1) 本地提交还在（内容层面没丢），但 hash 变了（重放的代价）
    assert_ne!(after, before, "变基后 HEAD 必须变（本地提交被重放成了副本）");
    assert_eq!(repo.head_subject(), "feat: 本地未推送", "重放的是本地那条提交");

    // 2) 线性历史：HEAD 的父就是远端最新，中间没有 merge commit
    let parent = repo.git(&["rev-parse", "HEAD^"]).trim().to_string();
    assert_eq!(parent, remote_head, "本地提交必须直接叠在远端最新之上（线性历史）");
    let merges = repo.git(&["rev-list", "--merges", "--count", "HEAD"]).trim().to_string();
    assert_eq!(merges, "0", "变基不产生 merge 提交");

    // 3) 远端那条新提交也确实进来了
    assert!(repo.root.join("remote.txt").is_file(), "远端新增文件应落地");

    // 4) 计数口径：HEAD 动过 → updatedCount=1；commitCount 只数**远端新到**的提交
    assert_eq!(outcome.updated_count, 1, "HEAD 动过 → updatedCount 为 1");
    assert_eq!(outcome.commit_count, 1, "远端新到了 1 条提交（本地那条是重放，不算「拉来」）");
    assert_eq!(outcome.kind, "pull", "kind 仍是 pull（前端靠它对上按钮）");
    assert!(!outcome.upstream_created);
    assert!(
        outcome.message.contains("重放") || outcome.message.contains("变基"),
        "文案要说明「发生了什么」：{}",
        outcome.message
    );
    assert_eq!(repo.dirty_count(), 0, "变基成功后工作区应干净");
    assert!(!repo.rebase_in_progress(), "成功后不该留下 rebase 中间态");
}

/// 对齐 `--ff-only` 的语义：纯快进（本地无提交、远端有新提交）也要能跑。
#[test]
fn rebase_pull_fast_forwards_when_no_local_commit() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    let other = clone_remote(&remote);
    other.write("r1.txt", "r\n");
    other.write("r2.txt", "r\n");
    other.commit_all("feat: 远端一条提交（两个文件）");
    other.git(&["push", "-q", "origin", "main"]);

    let outcome = sync::pull_rebase(&repo.path()).expect("快进应成功");
    println!(
        "[rebase-ff] updated={} commits={} msg={}",
        outcome.updated_count, outcome.commit_count, outcome.message
    );
    assert_eq!(outcome.commit_count, 1, "远端只多了一条提交");
    assert_eq!(outcome.updated_count, 1);
    assert!(outcome.message.contains("已拉取 1 个提交"), "{}", outcome.message);
    assert!(repo.root.join("r1.txt").is_file() && repo.root.join("r2.txt").is_file());
}

/// 已经是最新 → 0 / 0，且文案不是「已拉取 0 个提交」这种敷衍话。
#[test]
fn rebase_pull_up_to_date_is_zero_and_quiet() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    let outcome = sync::pull_rebase(&repo.path()).expect("已是最新不是错误");
    println!("[rebase-uptodate] {} / {} / {}", outcome.updated_count, outcome.commit_count, outcome.message);
    assert_eq!(outcome.updated_count, 0);
    assert_eq!(outcome.commit_count, 0);
    assert!(outcome.message.contains("已经是最新"), "{}", outcome.message);
}

/* ==================== 2. 冲突路径（最关键的一条） ==================== */

/// 真实 rebase 冲突：
/// - 码必须是 `OPERATION_CONFLICT`（不能落回 `GIT_FAILED`）；
/// - 文案必须给出 `git rebase --continue` 与 `git rebase --abort`；
/// - detail 里要留 git 原文（前端「查看详细输出」要用）；
/// - **仓库必须真的停在 rebase 中间态**（这是与「普通失败」的本质区别）。
#[test]
fn rebase_pull_conflict_is_operation_conflict_and_leaves_repo_mid_rebase() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(true);

    let err = sync::pull_rebase(&repo.path()).expect_err("改同一行必然冲突");

    println!("[rebase-conflict] code={:?} message={}", err.code, err.message);
    println!("[rebase-conflict] detail={:?}", err.detail);
    println!("[rebase-conflict] status=\n{}", repo.status_text());

    // 1) 错误码：冲突 ≠ 笼统失败
    assert_eq!(
        err.code,
        ErrCode::OperationConflict,
        "冲突必须归到 OPERATION_CONFLICT，实际 {:?}（message={}）",
        err.code,
        err.message
    );
    assert_ne!(err.code, ErrCode::GitFailed, "不能落回 GIT_FAILED");

    // 2) 文案要能指导下一步（不是「git 命令执行失败」）
    assert!(err.message.contains("git rebase --continue"), "缺少续做指引：{}", err.message);
    assert!(err.message.contains("git rebase --abort"), "缺少放弃指引：{}", err.message);

    // 3) detail 里要有 git 原文，而且**必须能看见冲突文件名**
    //
    // 实测口径：git 把「哪个文件冲突了」这行
    // （`CONFLICT (content): Merge conflict in a.txt`）与 `Auto-merging a.txt`
    // 打在 **stdout**，stderr 只有 `error: could not apply …` + 三行 hint。
    // 所以 detail 必须把 stdout 与 stderr 都收进来 —— 只收 stderr 的那版
    // （`history.rs` 的冲突错误就是那个约定）展开详情后偏偏看不到用户最想知道的那条：
    // 该去改哪个文件。下面两条断言分别咬住两侧。
    let detail = err.detail.as_deref().unwrap_or("");
    assert!(
        detail.contains("could not apply"),
        "detail 应保留 stderr 原文（could not apply）：{detail}"
    );
    assert!(
        detail.to_lowercase().contains("conflict"),
        "detail 至少要让人看出「这是冲突」：{detail}"
    );
    assert!(
        detail.contains("a.txt"),
        "detail 必须带上冲突文件名（CONFLICT/Auto-merging 在 stdout，只收 stderr 就会漏掉）：{detail}"
    );

    // 4) 仓库真的停在半路（外部参照，不经过被测代码）
    assert!(repo.rebase_in_progress(), "仓库应停在 rebase 中间态（.git/rebase-merge）");
    let status_long = repo.status_long();
    assert!(
        status_long.contains("rebase in progress"),
        "git status 应显示 rebase in progress，实际：{status_long}"
    );
    // 冲突文件必须出现在未合并条目里，否则前端刷新后看不到「要去解决什么」
    let unmerged = repo.git(&["ls-files", "-u"]);
    assert!(unmerged.contains("a.txt"), "a.txt 应处于未合并状态：{unmerged}");
    // 冲突时工作区必然不干净（否则前端刷新后「变更」页是空的，用户无处下手）
    assert!(repo.dirty_count() >= 1, "冲突时工作区必然有未解决条目");
}

/// 冲突后再点一次（等价于用户不耐烦重试）：git 会拒绝，且**不能**把中间态搅坏。
///
/// 这条钉住两件事：
/// 1. 「不要自动 abort」的边界 —— 后端不该替用户丢掉现场；
/// 2. 回的话必须是「上一次变基还没收尾」而**不是**「当前不在任何分支上（detached）」。
///    变基中间态的 HEAD 确实是游离的，但把 detached 那句话甩给用户，会让人以为仓库坏了；
///    他真正该做的只有 `git rebase --continue` 或 `git rebase --abort`。
#[test]
fn rebase_pull_while_rebase_in_progress_does_not_destroy_the_scene() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(true);
    let _ = sync::pull_rebase(&repo.path()).expect_err("第一次必然冲突");
    let status_after_conflict = repo.status_text();
    // 前提确认：中间态下 HEAD 真的是游离的（否则下面的「别说 detached」就咬不住）
    let (code, _) = repo.git_raw(&["symbolic-ref", "--short", "-q", "HEAD"]);
    assert_ne!(code, 0, "变基中间态的 HEAD 应是游离的，否则这条用例没造出「既中间态又 detached」的局面");

    let second = sync::pull_rebase(&repo.path());
    println!(
        "[rebase-retry] second={:?}",
        second.as_ref().err().map(|e| (&e.code, &e.message))
    );
    let err = second.expect_err("rebase 中间态下再次变基必须失败");
    assert_eq!(err.code, ErrCode::OperationConflict, "应回 OPERATION_CONFLICT：{}", err.message);
    assert!(
        err.message.contains("还没收尾"),
        "要说清是「上一次变基没收尾」：{}",
        err.message
    );
    assert!(err.message.contains("git rebase --continue"), "{}", err.message);
    assert!(err.message.contains("git rebase --abort"), "{}", err.message);
    assert!(
        !err.message.to_lowercase().contains("detached"),
        "中间态不许回 detached HEAD（会把用户带偏）：{}",
        err.message
    );
    assert!(
        !err.message.contains("不在任何分支"),
        "中间态不许回「不在任何分支上」：{}",
        err.message
    );
    assert_eq!(
        repo.status_text(),
        status_after_conflict,
        "第二次尝试不许把现场改了（尤其不许自动 abort）"
    );
    assert!(repo.rebase_in_progress(), "中间态必须还在");
}

/* ==================== 3. 工作区脏 ==================== */

/// 跟踪文件有未暂存改动 → git 直接拒绝，仓库**一个字都没动** → `WORKTREE_DIRTY`。
#[test]
fn rebase_pull_with_modified_tracked_file_is_worktree_dirty() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(false);
    let before = repo.head();
    repo.write("a.txt", "line1\n本地改了一半\nline3\n");

    let err = sync::pull_rebase(&repo.path()).expect_err("脏工作区应被 git 拒绝");
    println!("[rebase-dirty] code={:?} message={}", err.code, err.message);
    assert_eq!(err.code, ErrCode::WorktreeDirty, "应回 WORKTREE_DIRTY");
    assert!(err.message.contains("先提交或贮藏"), "{}", err.message);
    assert!(!repo.rebase_in_progress(), "被拒绝时不该进入 rebase 中间态");
    assert_eq!(repo.head(), before, "被拒绝时 HEAD 不许动");
    assert!(repo.dirty_count() > 0, "用户自己的改动必须原样留着");
}

/* ============ 4. 只有未跟踪文件：git 允许，前端却拦（差异实测） ============ */

/// **git 本体允许**「只有未跟踪文件」时 `pull --rebase` —— 后端也允许。
///
/// 这条是为了把差异钉在「前端预检」这一侧：`store.syncPullRebase` 用
/// `status.changes.length > 0` 拦（未跟踪文件也在 `changes` 里），比 git 严。
#[test]
fn rebase_pull_allows_untracked_only_worktree_as_git_itself_does() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    let other = clone_remote(&remote);
    other.write("a.txt", "a2\n");
    other.write("b.txt", "b\n");
    other.commit_all("feat: 远端前进");
    other.git(&["push", "-q", "origin", "main"]);

    // 只留一个不与远端同名的未跟踪文件
    repo.write("scratch.txt", "草稿\n");

    // 外部参照：git 本体允许
    let (code, text) = repo.git_raw(&["status", "--porcelain=v1"]);
    assert_eq!(code, 0);
    assert!(text.contains("scratch.txt"));

    let outcome = sync::pull_rebase(&repo.path());
    println!(
        "[rebase-untracked] outcome={:?}",
        outcome.as_ref().map(|o| (&o.message, o.commit_count)).map_err(|e| (&e.code, &e.message))
    );
    let outcome = outcome.expect("git 允许只有未跟踪文件时变基，后端也应允许");
    assert!(outcome.message.contains("已拉取"), "{}", outcome.message);
    assert!(repo.root.join("scratch.txt").is_file(), "未跟踪文件必须原样保留");
    assert!(repo.root.join("b.txt").is_file(), "远端新文件应落地");
}

/* ======== 4b. 前端预检的判据：拿**真实 status 流水线**验，不靠手搓结构体 ======== */

/// 复刻 `store.ts::syncPullRebase` 的预检判据：
/// `changes.filter((c) => c.status !== 'A' || c.staged)`。
///
/// 这里刻意走 `status::snapshot()`（真 git → `--porcelain=v2 -z` → `porcelain_v2::parse`），
/// 而不是手搓 `FileChange`。原因：前端拿到的 `status`/`staged` 两个字段**完全**由这条
/// 流水线决定，手搓一个「我以为长这样」的结构体，验的就只是我的想象。
fn frontend_tracked_changes(repo: &Repo) -> Vec<String> {
    let snapshot = zgit_lib::status::snapshot(&repo.root, false).expect("status 应能跑");
    snapshot
        .changes
        .into_iter()
        .filter(|change| change.status != "A" || change.staged)
        .map(|change| change.path)
        .collect()
}

/// 前端预检的**放行分支**：只有未跟踪文件时，「已跟踪改动」必须算成 0 条。
///
/// 判据为什么成立：`? <path>` 记录解析成 `FileChange::new(path, "A", false)`，
/// 而 `git add` 过的新文件走 `1 A. …`（X='A' ⇒ staged=true）。两者 status 都是 "A"，
/// 只能靠 `staged` 分开 —— 这也是这条用例存在的理由。
#[test]
fn frontend_precheck_treats_untracked_only_as_clean() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    repo.write("scratch.txt", "草稿\n");
    let changes = frontend_tracked_changes(&repo);
    println!("[precheck-untracked] tracked_changes={changes:?}");
    assert!(
        changes.is_empty(),
        "只有未跟踪文件时预检必须放行，但算出了已跟踪改动：{changes:?}"
    );
}

/// 前端预检的**拦截分支**：`git add` 过的新文件是「已跟踪的改动」，仍然要拦。
///
/// 这条是放行判据的反面 —— 少了它，「只算已跟踪改动」很容易被写成
/// 「status === 'A' 一律放过」，那样暂存区里的新文件就带脏过关了。
#[test]
fn frontend_precheck_blocks_staged_new_file() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    repo.write("new-file.ts", "export const a = 1;\n");
    repo.git(&["add", "new-file.ts"]);
    let changes = frontend_tracked_changes(&repo);
    println!("[precheck-staged-new] tracked_changes={changes:?}");
    assert_eq!(
        changes,
        vec!["new-file.ts".to_string()],
        "已暂存的新文件（A + staged）必须被算作已跟踪改动"
    );
}

/// 混合场景：未跟踪文件不许「带着」一条真实的已跟踪改动过关。
#[test]
fn frontend_precheck_blocks_tracked_change_even_with_untracked_present() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    repo.write("scratch.txt", "草稿\n"); // 未跟踪
    repo.write("a.txt", "a1 改了一半\n"); // 已跟踪、未暂存
    let changes = frontend_tracked_changes(&repo);
    println!("[precheck-mixed] tracked_changes={changes:?}");
    assert_eq!(
        changes,
        vec!["a.txt".to_string()],
        "已跟踪的改动必须仍被拦下，不受旁边那个未跟踪文件影响"
    );
}

/// 未跟踪文件与**远端新增文件同名**：这是「预检只算已跟踪改动」放开之后
/// 才可能走到 git 的一条路径（老版本在前端就被整片拦下了）。
///
/// git 会拒绝并停在**干净**状态（`The following untracked working tree files would
/// be overwritten by merge`），用户的草稿原样保留 —— 安全性没问题。
///
/// 但错误分类目前是笼统的 `GIT_FAILED`（文案「git 命令执行失败」），只有展开 detail
/// 才看到文件名。这条用例把**现状**钉住：安全性质必须成立；分类是否该更具体
/// （例如单独回一句「未跟踪文件 b.txt 会被覆盖，先把它挪开」）留给产品裁决。
#[test]
fn rebase_pull_untracked_file_colliding_with_remote_new_file_keeps_draft_safe() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);

    let other = clone_remote(&remote);
    other.write("b.txt", "remote version\n");
    other.commit_all("feat: 远端新增 b.txt");
    other.git(&["push", "-q", "origin", "main"]);

    // 本地同名的**未跟踪**文件（草稿）
    repo.write("b.txt", "my draft\n");
    let before = repo.head();

    let err = sync::pull_rebase(&repo.path()).expect_err("同名未跟踪文件必须被 git 拒绝");
    println!("[rebase-collide] code={:?} message={} detail={:?}", err.code, err.message, err.detail);

    // 安全性质：仓库没被搅动，草稿还在，也没进入变基中间态
    assert_eq!(repo.head(), before, "被拒绝时 HEAD 不许动");
    assert!(!repo.rebase_in_progress(), "被拒绝时不该进入 rebase 中间态");
    let draft = std::fs::read_to_string(repo.root.join("b.txt")).expect("草稿必须还在");
    assert_eq!(draft.trim(), "my draft", "用户的草稿文件必须原样保留");
    // detail 要能让用户看懂是哪个文件挡了路
    let detail = err.detail.as_deref().unwrap_or("");
    assert!(
        detail.contains("b.txt"),
        "detail 应指出挡住去路的未跟踪文件：{detail}"
    );
}
/* ============ 5. 前置条件：无 remote / 无 upstream / detached ============ */

#[test]
fn rebase_pull_without_remote_is_no_remote() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    let err = sync::pull_rebase(&repo.path()).expect_err("无 remote 应失败");
    println!("[rebase-noremote] {:?} {}", err.code, err.message);
    assert_eq!(err.code, ErrCode::NoRemote);
}

#[test]
fn rebase_pull_without_upstream_is_no_upstream() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    let err = sync::pull_rebase(&repo.path()).expect_err("无 upstream 应失败");
    println!("[rebase-noupstream] {:?} {}", err.code, err.message);
    assert_eq!(err.code, ErrCode::NoUpstream);
    assert!(err.message.contains("上游"), "{}", err.message);
}

/// **真** detached HEAD（不是变基中间态）→ 仍然要回「当前不在任何分支上」。
///
/// 与 `rebase_pull_while_rebase_in_progress_does_not_destroy_the_scene` 配成一对：
/// 「上一次变基没收尾」那个更具体的判断只该盖住变基中间态，不许把 detached 的
/// 正常文案一起吞掉（一刀切改法会在这里露馅）。
#[test]
fn rebase_pull_on_detached_head_is_rejected() {
    common::setup_data_dir();
    let repo = Repo::new();
    let remote = Remote::new();
    repo.git(&["remote", "add", "origin", &remote.path()]);
    repo.write("a.txt", "a1\n");
    repo.commit_all("c1");
    repo.git(&["push", "-q", "-u", "origin", "main"]);
    repo.git(&["checkout", "-q", "--detach", "HEAD"]);
    // 前提确认：这是纯 detached，没有 rebase 中间态
    assert!(!repo.rebase_in_progress(), "本用例不该带出 rebase 中间态");

    let err = sync::pull_rebase(&repo.path()).expect_err("detached 应失败");
    println!("[rebase-detached] {:?} {}", err.code, err.message);
    assert!(err.message.contains("detached"), "{}", err.message);
    assert!(
        err.message.contains("不在任何分支"),
        "真 detached 就该回「当前不在任何分支上」：{}",
        err.message
    );
    assert!(
        !err.message.contains("还没收尾"),
        "真 detached 不是变基中间态，不许误报「还没收尾」：{}",
        err.message
    );
}

/* ==================== 6. 进度回调 ==================== */

/// `pull_rebase_with` 必须走**带 `--progress`** 的那条路。
///
/// 判据很硬：git 在管道（非 tty）下不加 `--progress` 就一条进度都不打，
/// 所以「收到了 tick」⟺「`--progress` 真的被拼上去了」。同时验明 `pull_rebase`
/// 本身不传回调也能跑（回归保护）。
#[test]
fn rebase_pull_with_callback_emits_progress_ticks() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(false);

    let ticks: Arc<Mutex<Vec<ProgressTick>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = ticks.clone();
    let on_tick: sync::TickFn = Arc::new(move |tick: ProgressTick| {
        sink.lock().expect("lock").push(tick);
    });

    let outcome = sync::pull_rebase_with(&repo.path(), Some(on_tick)).expect("带回调应同样成功");
    let collected = ticks.lock().expect("lock").clone();
    println!(
        "[rebase-progress] ticks={} phases={:?} msg={}",
        collected.len(),
        collected.iter().map(|t| t.phase.clone()).collect::<Vec<_>>(),
        outcome.message
    );

    assert!(
        !collected.is_empty(),
        "一条 tick 都没收到 → 说明没走 run_sync_command / 没拼 --progress（进度条会永远不动）"
    );
    // 阶段名必须是界面能显示的中文（空串表示解析失败，等于白上报）
    assert!(
        collected.iter().all(|t| !t.phase.is_empty()),
        "上报的阶段名不该为空：{:?}",
        collected
    );
    assert!(
        collected.iter().any(|t| t.phase.contains("对象") || t.phase.contains("文件")),
        "应至少收到 fetch 侧（对象/文件）的阶段：{:?}",
        collected
    );
    assert_eq!(repo.head_subject(), "feat: 本地未推送", "带回调也要真的把变基做完");
}

/* ============== 7. 冲突解决后的「继续变基」（v0.3.16 回归） ============== */

/// 把冲突解决完、`git add` 之后，点「继续变基」必须真的把变基收尾。
///
/// 这条钉住的是一次线上翻车：`git rebase --continue` **会调起提交编辑器**（merge 后端
/// 要让用户确认被重放那条提交的信息），而 `GitRunner` 的 stdin 是 null、`GIT_EDITOR`
/// 也没设。从终端启动时 `TERM` 还在，git 只会报「Terminal is dumb」；从 GUI 启动时
/// `TERM` 压根没有，git 一路退到 `vim`：
///
/// ```text
/// error: cannot spawn vim: No such file or directory
/// error: unable to start editor 'vim'
/// error: could not commit staged changes.
/// ```
///
/// 于是用户在冲突视图里把冲突全解决了，「继续变基」却只回一句「git 命令执行失败」，
/// 仓库原地不动 —— 进度其实只差这一次提交。修法是收尾时带上 `-c core.editor=true`。
///
/// 本用例故意不设 `GIT_EDITOR` / `TERM`（子进程本来也继承不到），一旦有人把那两个参数
/// 摘掉，它会立刻红。
#[test]
fn rebase_continue_finishes_after_conflicts_are_resolved() {
    common::setup_data_dir();
    let (repo, _remote) = diverged(true);
    let _ = sync::pull_rebase(&repo.path()).expect_err("改同一行必然冲突");
    assert!(repo.rebase_in_progress(), "前置：仓库应停在 rebase 中间态");

    // 用户解冲突：两边都留（拼成一段），再 `git add`（等价于界面里「标记为已解决」）
    repo.write("a.txt", "line1\nLOCAL-side\nREMOTE-side\nline3\n");
    repo.git(&["add", "a.txt"]);

    let state = conflict::continue_op(Path::new(&repo.path())).expect("解决完冲突后继续变基必须成功");
    println!("[rebase-continue] kind={} step={:?}", state.kind, state.step);

    assert_eq!(state.kind, "idle", "变基应已收尾，不该还停在中间态");
    assert!(!repo.rebase_in_progress(), "成功后不该留下 rebase 中间态");
    assert_eq!(repo.head_subject(), "feat: 本地改同一行", "重放的是本地那条提交");
    assert_eq!(repo.dirty_count(), 0, "收尾后工作区应干净");
    let body = repo.git(&["log", "-1", "--pretty=%B"]);
    assert!(
        !body.contains("Terminal is dumb") && !body.contains("editor"),
        "提交信息不该被编辑器报错污染：{body}"
    );
}
