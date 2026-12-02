//! QA 独立复核（v0.3）—— `ignore_paths` 的真实 git 语义 + `restore_files` 的 tracked/untracked 分流。
//!
//! 背景：工程报告在「不一致 #1」里承认 `ignore_paths` 与原型体验有偏差——被 `rm --cached`
//! 的文件不会从列表里消失，而是变成一条**待提交的删除（`D`）**。本文件用「外部参照」
//! （直接跑 `git status --porcelain=v2`）独立复现，不经过被测代码自证。
//!
//! 硬约束：
//! - 全部在 `tempfile` 临时仓库里构造，绝不触碰真实仓库；
//! - 断言只看**可观察结果**（磁盘文件、`.gitignore` 原文、git 自己的 status），不看内部实现；
//! - `core.autocrlf=false`，避免 Windows 上换行被改写导致字节比较失败。

mod common;

use std::path::Path;
use std::process::Command;

use tempfile::TempDir;

use zgit_lib::{ignore, ops};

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

/// 一个已有一个提交的临时仓库：`a.md`、`b.ts` 都已跟踪。
fn fixture() -> TempDir {
    let dir = tempfile::tempdir().expect("tempdir");
    git(dir.path(), &["init", "-q", "-b", "main"]);
    git(dir.path(), &["config", "user.name", "QA 复核"]);
    git(dir.path(), &["config", "user.email", "qa@example.com"]);
    git(dir.path(), &["config", "core.autocrlf", "false"]);
    std::fs::write(dir.path().join("a.md"), "文档\n").expect("write a.md");
    std::fs::write(dir.path().join("b.ts"), "代码\n").expect("write b.ts");
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "-q", "-m", "init"]);
    dir
}

fn read(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name)).unwrap_or_default()
}

fn gitignore(dir: &Path) -> String {
    read(dir, ".gitignore")
}

/// 直接问 git（外部参照）：某路径在 `git status --porcelain=v2` 里的那一行。
fn status_line(dir: &Path, path: &str) -> Option<String> {
    let text = git(dir, &["status", "--porcelain=v2", "--untracked-files=all"]);
    text.lines()
        .find(|line| line.ends_with(&format!("/{path}")) || line.ends_with(&format!(" {path}")))
        .map(str::to_string)
}

/* ==========================================================================
   1. `ignore_paths` 对**已跟踪**文件的真实语义：磁盘文件在、`.gitignore` 追加 `/<rel>`、
      文件变成一条 **staged 删除（D）**（因此列表里仍会看见它，只是状态是删除）。
   ========================================================================== */

#[test]
fn ignore_tracked_modified_file_leaves_a_staged_deletion() {
    common::setup_data_dir();
    let dir = fixture();
    let repo = dir.path().to_string_lossy().to_string();
    std::fs::write(dir.path().join("b.ts"), "改了\n").expect("modify b.ts");

    let after = ignore::ignore_paths(&repo, &["b.ts".to_string()], &[]).expect("ignore 应成功");

    // ① 磁盘文件确实还在（且内容没被动过）
    assert!(dir.path().join("b.ts").exists(), "磁盘文件必须保留");
    assert_eq!(read(dir.path(), "b.ts"), "改了\n", "磁盘内容不应被改写");

    // ② `.gitignore` 幂等追加了 `/b.ts`（前导 / 锚定仓库根）
    let ignore_text = gitignore(dir.path());
    assert!(ignore_text.contains("/b.ts"), ".gitignore={ignore_text:?}");
    assert_eq!(ignore_text.matches("/b.ts").count(), 1, "只应写一次");

    // ③ 那条记录：**是 staged 删除**，不是「从列表消失」
    let indexed = git(dir.path(), &["diff", "--cached", "--name-status"]);
    assert!(
        indexed.lines().any(|line| line.starts_with("D\t") && line.ends_with("b.ts")),
        "索引里应是一条删除：{indexed:?}"
    );
    let entry = after
        .changes
        .iter()
        .find(|item| item.path == "b.ts")
        .expect("b.ts 仍会出现在变更列表里（作为删除）");
    assert_eq!(entry.status, "D", "状态应是 D：{entry:?}");
    assert!(entry.staged, "并且已经暂存（staged）：{entry:?}");
    assert_eq!(after.staged_count, 1, "快照里应记 1 个已暂存文件");

    // 外部参照再确认一次（不经过 Shapshot 解析）
    let line = status_line(dir.path(), "b.ts").expect("git status 里应有 b.ts");
    assert!(line.starts_with("1 D."), "porcelain=v2 期望 `1 D. …`，实际 {line:?}");
}

/* ==========================================================================
   2. 后缀模式：`*.md` 只写一次（幂等）、只影响已跟踪的 `.md`，别的后缀不动。
   ========================================================================== */

#[test]
fn ignore_extension_is_idempotent_and_scoped() {
    common::setup_data_dir();
    let dir = fixture();
    let repo = dir.path().to_string_lossy().to_string();

    ignore::ignore_paths(&repo, &[], &[".md".to_string()]).expect("首次 ignore 应成功");
    let first = gitignore(dir.path());
    assert!(first.contains("*.md"), ".gitignore={first:?}");

    ignore::ignore_paths(&repo, &[], &["MD".to_string()]).expect("重复 ignore 应成功（幂等）");
    let second = gitignore(dir.path());
    assert_eq!(second.matches("*.md").count(), 1, "`*.md` 只应出现一次：{second:?}");
    assert_eq!(first, second, "重复忽略不应改动文件内容");

    // 只有已跟踪的 a.md 被停止跟踪；b.ts 完全不受影响
    let indexed = git(dir.path(), &["diff", "--cached", "--name-status"]);
    assert!(
        indexed.lines().any(|line| line == "D\ta.md"),
        "a.md 应停止跟踪：{indexed:?}"
    );
    assert!(!indexed.contains("b.ts"), "b.ts 不应被波及：{indexed:?}");
    assert!(dir.path().join("a.md").exists(), "a.md 仍在磁盘上");
}

/* ==========================================================================
   3. 已暂存改动的文件也能被忽略（`rm --cached` 需要 `-f`，否则会拒绝）。
   ========================================================================== */

#[test]
fn ignore_file_with_staged_change_does_not_fail() {
    common::setup_data_dir();
    let dir = fixture();
    let repo = dir.path().to_string_lossy().to_string();
    std::fs::write(dir.path().join("b.ts"), "已暂存的改动\n").expect("modify");
    git(dir.path(), &["add", "b.ts"]);

    let result = ignore::ignore_paths(&repo, &["b.ts".to_string()], &[]);
    assert!(
        result.is_ok(),
        "已暂存改动的文件也要能忽略（`-f` 生效）：{:?}",
        result.err()
    );
    assert!(dir.path().join("b.ts").exists(), "磁盘文件仍在");
}

/* ==========================================================================
   4. `restore_files` 的 tracked / untracked 分流：
      「一个 tracked 改动 + 一个未跟踪新文件」同时放弃时，
      tracked 走 `restore --source=HEAD`（内容回 HEAD），未跟踪走 `clean`（从磁盘消失），
      不会因为混在一起而「一半回滚」或把 tracked 文件从磁盘删掉。
   ========================================================================== */

#[test]
fn restore_files_splits_tracked_and_untracked() {
    common::setup_data_dir();
    let dir = fixture();
    let repo = dir.path().to_string_lossy().to_string();

    // tracked：内容改了 + 也暂存了（最容易被 `clean` / `restore` 之一漏掉的形态）
    std::fs::write(dir.path().join("b.ts"), "改坏了\n").expect("modify b.ts");
    git(dir.path(), &["add", "b.ts"]);
    std::fs::write(dir.path().join("b.ts"), "改坏了（再改一次）\n").expect("modify again");
    // untracked：全新文件
    std::fs::write(dir.path().join("new.ts"), "临时文件\n").expect("write new.ts");

    let before = zgit_lib::status::snapshot(dir.path(), false).expect("status");
    assert_eq!(before.changes.len(), 2, "应有两处改动：{:?}", before.changes);

    let after = ops::restore_files(&repo, &["b.ts".to_string(), "new.ts".to_string()])
        .expect("放弃更改应成功");

    // tracked：内容回到 HEAD，文件**仍在磁盘**
    assert!(dir.path().join("b.ts").exists(), "tracked 文件不得被 clean 掉");
    assert_eq!(read(dir.path(), "b.ts"), "代码\n", "tracked 文件内容应回到 HEAD");
    // untracked：从磁盘消失
    assert!(!dir.path().join("new.ts").exists(), "未跟踪文件应被 clean 掉");
    // 快照：干干净净，且暂存区已清空（不会留下「一半回滚」的中间态）
    assert!(after.changes.is_empty(), "changes 应变空：{:?}", after.changes);
    assert_eq!(after.staged_count, 0, "暂存区应清空");
    assert_eq!(git(dir.path(), &["diff", "--cached", "--name-status"]).trim(), "");
}
