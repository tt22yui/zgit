//! 集成测试：第 31 条命令 `init_repo`（PRD R-2「在此处初始化仓库」）。
//!
//! **铁律**：所有用例只在 `tempfile::tempdir()` 里做写操作（`git init` / `git add` / `git commit`），
//! 绝不对被测真实仓库（仓库根）执行任何写命令。
//!
//! 覆盖：
//! 1. 空目录 → `init_repo` 生成 `.git`，快照是「unborn HEAD」（`headHash` 空、无 remote、非 detached）；
//! 2. 已存在的仓库 → **拒绝**（`ALREADY_REPO` + 引导「打开仓库文件夹」），且 `.git` 零副作用
//!    （不重建、mtime 不变、不套出嵌套仓库）；
//! 3. 不存在的路径 → `PATH_MISSING`（不碰 git）；
//! 4. init 之后 `open_repo` / `get_log` / `get_refs` / `get_status` 都能跑（空仓库不崩）。

mod common;

use std::path::{Path, PathBuf};

use zgit_lib::error::ErrCode;
use zgit_lib::{log, refs, repo, status};

/// 测试里传给后端的路径一律用正斜杠（与前端 `repo.path` 一致）。
fn as_param(path: &Path) -> String {
    repo::to_forward_slashes(&path.to_string_lossy())
}

/// 用系统 git 跑一条命令（作为「外部参照」，不经过被测代码）。
fn git_stdout(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} 失败：{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// 在临时目录里造一个「已有一次提交」的仓库。
fn committed_repo(root: &Path) -> PathBuf {
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(root)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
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
    run(&["config", "core.autocrlf", "false"]);
    std::fs::write(root.join("a.txt"), "line1\nline2\n").expect("write");
    run(&["add", "-A"]);
    run(&["commit", "-qm", "feat: 初始提交"]);
    root.to_path_buf()
}

/* ============================ 1. 空目录 → init ============================ */

#[test]
fn init_repo_creates_git_dir_in_empty_folder() {
    common::setup_data_dir();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    // 前置：一开始确实不是仓库
    let before = repo::snapshot(&as_param(root), false, "git version test");
    assert_eq!(
        before.expect_err("空目录不该是仓库").code,
        ErrCode::NotARepo,
        "前置条件：空目录必须判定为 NOT_A_REPO"
    );

    let snapshot = repo::init_repo(&as_param(root), "git version test").expect("init 应成功");

    // `.git` 真的建出来了（isGitRepo = true）
    let git_dir = root.join(".git");
    assert!(git_dir.is_dir(), ".git 目录应存在：{}", git_dir.display());

    // 比较前两边都要归一化：CI 的 `%TEMP%` 是 8.3 短名（`RUNNER~1`），
    // 而 git 回的 toplevel 是展开后的长名（`runneradmin`）——见 `common::normalize_path`。
    assert_eq!(
        common::normalize_path(&snapshot.path),
        common::normalize_path(&as_param(root)),
        "快照 path 应是该目录（toplevel）：snapshot={:?} 目录={:?}",
        snapshot.path,
        as_param(root)
    );
    assert!(!snapshot.detached, "新仓库不应是游离 HEAD");
    assert!(snapshot.head_hash.is_empty(), "空仓库 headHash 应为空（unborn），实际={:?}", snapshot.head_hash);
    assert!(!snapshot.has_remote, "新仓库没有 remote");
    assert!(snapshot.remotes.is_empty());
    assert_eq!(snapshot.ahead, Some(0), "unborn HEAD 的 ahead 应为 0");
    assert_eq!(snapshot.behind, Some(0), "unborn HEAD 的 behind 应为 0");
    assert!(snapshot.last_fetch_at.is_none(), "新仓库没有 FETCH_HEAD");
    assert!(snapshot.worktree_clean, "空目录 init 后工作区干净");
    assert_eq!(snapshot.change_count, 0);

    // currentBranch 应等于 git 自己给出的 symbolic-ref（尊重 init.defaultBranch，不硬编码 main）
    let branch = git_stdout(root, &["symbolic-ref", "--short", "HEAD"]);
    assert!(!branch.is_empty(), "symbolic-ref 应给出分支名");
    assert_eq!(snapshot.current_branch, branch, "currentBranch 应与 symbolic-ref 一致");

    eprintln!(
        "[init_repo 空目录] isGitRepo={} branch={} headHash={:?} ahead={:?} behind={:?} hasRemote={}",
        git_dir.is_dir(),
        snapshot.current_branch,
        snapshot.head_hash,
        snapshot.ahead,
        snapshot.behind,
        snapshot.has_remote
    );
}

/* ============ 2. 已存在的仓库 → 拒绝，且 .git 零副作用 ============ */

#[test]
fn init_repo_rejects_existing_repo_without_touching_git() {
    common::setup_data_dir();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = committed_repo(dir.path());

    // 人造标记：如果 `.git` 被重建（例如又跑了一次 git init 且路径被换掉），这个文件会消失
    let marker = root.join(".git").join("zgit-init-marker");
    std::fs::write(&marker, "keep me").expect("写标记文件");
    let config = root.join(".git").join("config");
    let config_mtime = std::fs::metadata(&config).expect("读 .git/config").modified().expect("mtime");

    /*
     * 产品语义（v0.15 起）：在已有仓库上再 init **不是幂等成功**，而是**拒绝**。
     *
     * 点「新建」的意图是「这里还没有仓库」，能走到这里说明选错了目录；
     * 正确做法是把这件事**说出来**并引导用户换入口（「打开仓库文件夹」），
     * 而不是默默替他改成另一个操作。所以这里断言的是「报错 + 引导」，
     * 而不是「返回一个与 open_repo 一致的快照」。
     */
    let err = repo::init_repo(&as_param(&root), "git version test").expect_err("已有仓库上 init 应被拒绝");
    assert_eq!(err.code, ErrCode::AlreadyRepo, "应报 ALREADY_REPO，实际={:?}", err.code);

    // 引导文案是这次拒绝的**一半**语义：只说「已经是仓库」而不给出入口，用户仍然卡住。
    let detail = err.detail.as_deref().unwrap_or("");
    assert!(
        detail.contains("打开仓库文件夹"),
        "detail 应引导用户改用「打开仓库文件夹」入口，实际={detail:?}"
    );

    /*
     * 拒绝且**零副作用**：`.git` 没被重建 ——
     * 不是「说不行但偷偷 init 了一半」，而是压根没碰。
     * 三条证据互相独立：标记文件（是否被清空）、config mtime（是否被重写）、
     * toplevel（是否在子目录里套出第二个仓库）。
     */
    assert!(marker.is_file(), "`.git` 目录被重建了（人造标记文件消失）");
    let after_mtime = std::fs::metadata(&config).expect("读 .git/config").modified().expect("mtime");
    assert_eq!(after_mtime, config_mtime, "`.git/config` 的 mtime 变了，说明 .git 被重建");

    // 也没在这个目录里套出第二个仓库：toplevel 仍是它自己
    let top = git_stdout(&root, &["rev-parse", "--show-toplevel"]);
    assert_eq!(
        common::normalize_path(&top),
        common::normalize_path(&as_param(&root)),
        "toplevel 应仍是该目录（没有嵌套仓库）：git={top:?} 目录={:?}",
        as_param(&root)
    );

    eprintln!(
        "[init_repo 拒绝已有仓库] code={:?} detail={:?} markerKept={} configMtimeUnchanged={}",
        err.code,
        err.detail,
        marker.is_file(),
        after_mtime == config_mtime
    );
}

/* ========================== 3. 不存在的路径 ========================== */

#[test]
fn init_repo_reports_path_missing_for_nonexistent_path() {
    common::setup_data_dir();
    let missing = "D:/definitely/not/a/dir/zgit-init-test";
    let err = repo::init_repo(missing, "git version test").expect_err("不存在的路径应失败");
    assert_eq!(err.code, ErrCode::PathMissing, "应报 PATH_MISSING，实际={:?}", err.code);
    assert_eq!(err.detail.as_deref(), Some(missing), "detail 应回显传入的路径");
    eprintln!("[init_repo 不存在路径] code={:?} detail={:?}", err.code, err.detail);
}

/* ============ 4. init 之后 open_repo / get_log 都能跑（空仓库不崩） ============ */

#[test]
fn opened_empty_repo_after_init_has_empty_log() {
    common::setup_data_dir();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    let path = as_param(root);

    let created = repo::init_repo(&path, "git version test").expect("init 应成功");
    // 同一条路径再走 open_repo 的装配路径
    let opened = repo::snapshot(&path, true, "git version test").expect("open_repo 应成功");

    assert_eq!(opened.path, created.path);
    assert_eq!(opened.current_branch, created.current_branch);
    assert!(opened.head_hash.is_empty());
    assert!(opened.worktree_clean);
    assert_eq!(opened.change_count, 0);

    // 空仓库历史：返回空页而不是报错
    let page = log::get_log(&path, 0, 50, None, None, None, None).expect("空仓库 get_log 不应报错");
    assert!(page.commits.is_empty(), "空仓库不应有提交");
    assert_eq!(page.total_loaded, 0);
    assert!(!page.has_more);

    // 空仓库 refs：本地 / 远程 / 标签都为空（HEAD 还没指向任何提交）
    let set = refs::get_refs(&path).expect("空仓库 get_refs 不应报错");
    assert!(set.local.is_empty(), "unborn HEAD 不该有本地分支，实际={:?}", set.local);
    assert!(set.remote.is_empty());
    assert!(set.tags.is_empty());

    // 空仓库 status：0 个改动
    let st = status::snapshot(Path::new(&path), false).expect("空仓库 status 不应报错");
    assert!(st.changes.is_empty(), "空目录 init 后不该有改动");

    eprintln!(
        "[init 后 open] branch={} log={} refs={} changes={}",
        opened.current_branch,
        page.commits.len(),
        set.local.len(),
        st.changes.len()
    );
}
