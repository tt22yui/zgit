//! 集成测试：对**真实仓库**跑只读命令（默认**仓库根**，可用 `ZGIT_TEST_REPO` 覆盖）。
//!
//! 全部是只读操作，不会修改被测试仓库的任何状态；需要写仓库的用例一律在
//! `tempfile::tempdir()` 里另建一个临时仓库。

mod common;

use std::path::{Path, PathBuf};

use zgit_lib::diff;
use zgit_lib::models::{DiffSource, DiffWindowRequest};
use zgit_lib::{commit, log, refs, repo, stash, status};

/// 被测真实仓库路径：默认 **仓库根**（`src-tauri/` 的父目录），`ZGIT_TEST_REPO` 可覆盖。
fn target_repo() -> PathBuf {
    match std::env::var("ZGIT_TEST_REPO") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
        _ => Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".")),
    }
}

fn repo_path_string() -> String {
    repo::to_forward_slashes(&target_repo().to_string_lossy())
}

/// 用 `git` 直接跑一条只读命令（作为「外部参照」，不经过被测代码）。
fn git_stdout(repo: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(repo)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} 失败：{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

fn skip_if_missing() -> bool {
    let path = target_repo();
    if !path.is_dir() {
        eprintln!("[skip] 仓库 {} 不存在", path.display());
        return true;
    }
    false
}

/* ------------------------------ open_repo ------------------------------ */

#[test]
fn open_repo_returns_real_snapshot() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let snapshot = repo::snapshot(&path, false, "git version test").expect("open_repo 应成功");

    // 路径只比语义不比字面：CI 的 checkout 路径可能是 8.3 短名（见 `common::normalize_path`）
    assert_eq!(
        common::normalize_path(&snapshot.path),
        common::normalize_path(&path),
        "toplevel 应与传入路径一致：snapshot={:?} 传入={path:?}",
        snapshot.path
    );
    assert!(!snapshot.name.is_empty());

    /*
     * **不能假设这份工作区是「附着的正常克隆」**：GHA 的 PR checkout 检的是
     * `refs/pull/N/merge`，落地就是 detached HEAD（本地一条分支都没有）。
     * 所以分两路断言：附着的克隆比分支名，detached 的比 `repo.rs` 的回落值 `HEAD`。
     *
     * 口径用 `rev-parse --abbrev-ref HEAD`（两种情况都 exit 0），
     * 不用 `symbolic-ref -q`（detached 时 exit 1，参照命令自己先挂）。
     */
    let git_head = git_stdout(&target_repo(), &["rev-parse", "--abbrev-ref", "HEAD"])
        .trim()
        .to_string();
    let attached = git_head != "HEAD";
    assert_eq!(
        snapshot.detached, !attached,
        "detached 应与 git 一致（rev-parse --abbrev-ref HEAD={git_head}）"
    );
    if attached {
        assert_eq!(snapshot.current_branch, git_head);
    } else {
        assert_eq!(snapshot.current_branch, "HEAD", "detached 时 currentBranch 应回落成 HEAD");
    }

    assert!(!snapshot.head_hash.is_empty(), "应有 HEAD 短 hash");
    let git_hash = git_stdout(&target_repo(), &["rev-parse", "--short", "HEAD"])
        .trim()
        .to_string();
    assert_eq!(snapshot.head_hash, git_hash);

    // remote 数量也按 git 自己数：CI 的 checkout 只有 origin，甚至可能一个都没有
    let git_remotes: Vec<String> = git_stdout(&target_repo(), &["remote"])
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    assert_eq!(snapshot.remotes, git_remotes, "remote 列表应与 `git remote` 一致");
    assert_eq!(snapshot.has_remote, !git_remotes.is_empty());

    eprintln!(
        "[open_repo] branch={} head={} ahead={:?} behind={:?} remotes={:?} lastFetch={:?} userConfigured={}",
        snapshot.current_branch,
        snapshot.head_hash,
        snapshot.ahead,
        snapshot.behind,
        snapshot.remotes,
        snapshot.last_fetch_at,
        snapshot.user_configured
    );
}

#[test]
fn refresh_repo_fills_change_count() {
    common::setup_data_dir();
    /*
     * 不能在被测仓库上断言「必须有改动」——那等于要求开发者工作区是脏的，
     * 只要把改动提交完（比如发版前）这条就必然红，红的原因还与被测代码无关。
     * 自己造一个带改动的临时仓库，断言才是对 `repo::snapshot` 本身有效的。
     */
    let (dir, path) = fixture_repo();
    std::fs::write(dir.path().join("a.txt"), "line1\nline2 changed\nline3\n").expect("write");
    std::fs::write(dir.path().join("untracked.txt"), "new file\n").expect("write");

    let snapshot = repo::snapshot(&path, true, "git version test").expect("refresh_repo 应成功");
    assert!(
        snapshot.change_count >= 2,
        "临时仓库有 1 个改动 + 1 个未跟踪，changeCount 至少为 2，实际 {}",
        snapshot.change_count
    );
    assert!(!snapshot.worktree_clean, "有改动时不应报告干净");
    eprintln!("[refresh_repo] changeCount={}", snapshot.change_count);
}

/* -------------------------------- get_log -------------------------------- */

#[test]
fn get_log_returns_commits_and_paging() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let page = log::get_log(&path, 0, 50, None, None, None, None).expect("get_log 应成功");
    assert!(!page.commits.is_empty(), "commits 不应为空");
    assert_eq!(page.total_loaded as usize, page.commits.len());

    let first = page.commits.first().expect("至少一条提交");
    assert_eq!(first.hash.len(), 40, "hash 应是完整 40 位");
    assert!(!first.short_hash.is_empty());
    assert!(!first.ts.is_empty(), "ts 应是 ISO 8601");
    assert!(first.parents.len() <= 2);

    // 总数应与 rev-list --count --all 一致
    let total: u32 = git_stdout(&target_repo(), &["rev-list", "--count", "--all"])
        .trim()
        .parse()
        .unwrap_or(0);
    // 取 total + 1 条：取不满一页 → `has_more` 为 false（现在是「取满即假定还有」，不再计数）
    let full = log::get_log(&path, 0, total + 1, None, None, None, None).expect("get_log 全量");
    assert_eq!(full.commits.len() as u32, total, "全量页应覆盖所有提交");
    assert!(!full.has_more, "未取满一页时不应报告还有更多");

    // 第二页（skip）不应重复
    if total > 2 {
        let second = log::get_log(&path, 1, 1, None, None, None, None).expect("get_log 第二页");
        assert_eq!(second.commits.len(), 1);
        assert_eq!(second.commits[0].hash, full.commits[1].hash, "skip=1 应取到第二条");
    }

    eprintln!(
        "[get_log] total={total} firstPage={} head={} msg={} author={}",
        page.commits.len(),
        first.short_hash,
        first.msg,
        first.author
    );
}

#[test]
fn get_log_filters_by_query() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let all = log::get_log(&path, 0, 200, None, None, None, None).expect("get_log");
    let word = all
        .commits
        .iter()
        .find(|c| c.msg.split_whitespace().count() >= 1 && c.msg.len() >= 4)
        .map(|c| c.msg.chars().take(4).collect::<String>())
        .unwrap_or_else(|| "feat".to_string());

    let filtered = log::get_log(&path, 0, 50, None, Some(&word), None, None).expect("get_log with q");

    // `git log --grep` 搜的是**整条提交信息（含正文）**，而 `Commit.msg` 只有首行 `%s`。
    // 所以「首行 / 作者里看不到这个词」不代表不该命中 —— 正文里出现也算（例如提交说明里
    // 写了 `cargo test 213 passed`，用 "test" 搜索时它会命中）。
    // 这里用 git 自己算一遍「正文命中集合」作为外部参照，避免把正确行为判成 bug。
    let body_hits: Vec<String> = git_stdout(
        &target_repo(),
        &[
            "log",
            "--all",
            "--date-order",
            "--grep",
            word.as_str(),
            "--fixed-strings",
            "--regexp-ignore-case",
            "--format=%H",
        ],
    )
    .lines()
    .map(str::trim)
    .filter(|line| !line.is_empty())
    .map(str::to_string)
    .collect();

    assert!(
        filtered.commits.iter().all(|c| {
            c.msg.to_lowercase().contains(&word.to_lowercase())
                || c.author.to_lowercase().contains(&word.to_lowercase())
                || body_hits.iter().any(|hash| hash == &c.hash)
        }),
        "搜索结果必须命中信息（首行或正文）或作者"
    );
    assert!(
        !filtered.commits.is_empty(),
        "搜索 {word:?} 应当至少命中一条（首行/正文/作者任一）"
    );
    eprintln!(
        "[get_log q={word:?}] matched={} bodyHits={}",
        filtered.commits.len(),
        body_hits.len()
    );
}

/* ------------------------------- get_status ------------------------------- */

#[test]
fn get_status_matches_git_porcelain_v2_line_count() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let snapshot = status::snapshot(Path::new(&path)).expect("status 应成功");

    /*
     * 外部参照必须与实现**同口径**：`status::snapshot` 传的是
     * `["status", "--porcelain=v2", "--branch", "-z", --untracked-files=all]`，
     * **不传** `--no-renames`，所以参照命令也不能传。
     *
     * 别再往这里加 `--no-renames`：`-z` 并**不**隐含禁用重命名检测，实现保留
     * git 的默认行为（输出 `2 <xy> …` 的重命名行）。一旦工作区存在 staged 重命名，
     * `--no-renames` 会把**一条**重命名展开成「删除 + 新增」**两条**，参照行数翻倍，
     * 而实现仍按一条计 —— 本用例就会假红，且红的理由与被测代码无关。
     * `--untracked-files=all` 则必须保留，与 status.rs 一致（否则未跟踪目录会被折叠成 1 行）。
     */
    let raw = git_stdout(
        &target_repo(),
        &["status", "--porcelain=v2", "--branch", "--untracked-files=all"],
    );
    let expected = raw
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .count();

    // 本用例的前提就是「被测仓库与参照命令同口径」：两边参数一旦分叉，这里必假红。
    assert_eq!(
        snapshot.changes.len(),
        expected,
        "changes 条数必须与 git status 一致（raw={} 行）",
        raw.lines().count()
    );
    assert_eq!(
        snapshot.staged_count + snapshot.unstaged_count,
        snapshot.changes.len() as u32,
        "两个计数之和应等于改动总数"
    );
    // 未跟踪文件必须逐条出现在 changes 里（v0.4.11 起没有「藏起来」的降级分支，
    // 原来的 `untracked_hidden` 字段已随该机制一起删除）。上面那条
    // 「changes 条数与 git status 一致」的断言已经覆盖了这一点。

    eprintln!(
        "[get_status] changes={} staged={} unstaged={}",
        snapshot.changes.len(),
        snapshot.staged_count,
        snapshot.unstaged_count
    );
}

/* --------------------------------- get_refs --------------------------------- */

#[test]
fn get_refs_lists_current_branch() {
    common::setup_data_dir();

    /*
     * **不在被测仓库上断言「必须有本地分支」**：CI 的 PR checkout 是 detached HEAD，
     * 本地分支一条都没有，断言 runner 的当前状态就会在那里假红
     * （与 `refresh_repo_fills_change_count` 同一类错，见 ai/02-lessons.md）。
     *
     * 自己造一个「带上游、带远程分支、带标签」的临时仓库：
     * 断言对象变成 `refs::get_refs` 的输出本身，任何机器上都成立。
     */
    let holder = tempfile::tempdir().expect("tempdir");
    let bare = holder.path().join("remote.git");
    let work = holder.path().join("repo");
    git_stdout(holder.path(), &["init", "--bare", "-q", "remote.git"]);
    std::fs::create_dir(&work).expect("建 repo 目录");
    git_stdout(&work, &["init", "-q", "-b", "main"]);
    git_stdout(&work, &["config", "user.name", "测试 用户"]);
    git_stdout(&work, &["config", "user.email", "t@example.com"]);
    git_stdout(&work, &["config", "core.autocrlf", "false"]);
    std::fs::write(work.join("a.txt"), "line1\n").expect("write");
    git_stdout(&work, &["add", "-A"]);
    git_stdout(&work, &["commit", "-qm", "feat: 初始提交"]);
    let bare_text = bare.to_string_lossy().to_string();
    git_stdout(&work, &["remote", "add", "origin", bare_text.as_str()]);
    git_stdout(&work, &["push", "-qu", "origin", "main"]);
    git_stdout(&work, &["tag", "v1"]);

    let path = repo::to_forward_slashes(&work.to_string_lossy());
    let set = refs::get_refs(&path).expect("get_refs 应成功");

    // 本地：一条 main，带 is_current 与上游
    assert_eq!(set.local.len(), 1, "应只有一条本地分支，实际={:?}", set.local);
    let current = set.local.iter().find(|b| b.is_current).expect("当前分支应有 is_current 标记");
    assert_eq!(current.name, "main");
    assert_eq!(current.commit_hash.len(), 40, "refs 用完整 hash 便于挂 chip");
    assert_eq!(current.upstream.as_deref(), Some("origin/main"), "push -u 应记下上游");

    // 远程：只有 origin/main（`origin/HEAD` 是符号引用，展示层必须丢掉）
    assert_eq!(set.remote.len(), 1, "应只有 origin/main，实际={:?}", set.remote);
    assert_eq!(set.remote[0].name, "origin/main");
    assert!(set.remote[0].is_remote);
    assert!(!set.remote[0].is_current, "远程分支不该被标成当前分支");

    // 标签
    assert_eq!(set.tags.len(), 1, "应只有一个标签，实际={:?}", set.tags);
    assert_eq!(set.tags[0].name, "v1");

    eprintln!(
        "[get_refs] local={} remote={} tags={} current={}",
        set.local.len(),
        set.remote.len(),
        set.tags.len(),
        current.name
    );
}

/* ---------------------------- get_commit_detail ---------------------------- */

#[test]
fn get_commit_detail_matches_git_show_numstat() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let page = log::get_log(&path, 0, 5, None, None, None, None).expect("get_log");
    let first = page.commits.first().expect("至少一条提交");

    let detail = commit::get_commit_detail(&path, &first.hash).expect("commit detail 应成功");
    assert_eq!(detail.commit.hash, first.hash);
    assert_eq!(detail.commit.msg, first.msg);

    // 外部参照：name-status 的行数（保留重命名检测，与 -z 输出同构）应等于文件数
    let raw = git_stdout(
        &target_repo(),
        &["show", "--name-status", "--format=", &first.hash],
    );
    let expected = raw.lines().filter(|line| !line.trim().is_empty()).count();
    assert_eq!(detail.files.len(), expected, "文件数应与 git show --name-status 一致");

    // 至少有一个文件带行数统计（非二进制）
    let with_stat = detail
        .files
        .iter()
        .filter(|f| f.add.unwrap_or(0) > 0 || f.del.unwrap_or(0) > 0 || f.binary)
        .count();
    assert!(with_stat > 0, "应有带统计信息的文件");

    eprintln!(
        "[get_commit_detail] hash={} files={} expected={expected}",
        detail.commit.short_hash,
        detail.files.len()
    );
}

/* --------------------------------- get_stash -------------------------------- */

#[test]
fn get_stash_list_is_readable() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let stashes = stash::get_stash_list(&path).expect("stash list 应成功");
    // 该仓库可能没有贮藏；有的话逐条校验字段
    for item in &stashes {
        assert!(!item.base.is_empty() || item.branch.is_empty());
        assert!(item.file_count > 0, "有贮藏时文件数应 > 0");
    }
    if let Some(first) = stashes.first() {
        let detail = stash::get_stash_detail(&path, first.index).expect("stash detail 应成功");
        assert_eq!(detail.stash.index, first.index);
        assert_eq!(detail.files.len() as u32, first.file_count);
        eprintln!(
            "[get_stash_detail] index={} branch={} base={} files={}",
            detail.stash.index,
            detail.stash.branch,
            detail.stash.base,
            detail.files.len()
        );
    } else {
        eprintln!("[get_stash_list] 该仓库当前没有贮藏");
    }
}

/* -------------------------- 临时仓库：diff payload -------------------------- */

/// 在临时目录建一个仓库（**不碰被测仓库**），返回（tempdir, 路径字符串）。
fn fixture_repo() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("tempdir");
    let repo_dir = dir.path();
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo_dir)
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
    std::fs::write(repo_dir.join("a.txt"), "line1\nline2\nline3\n").expect("write");
    run(&["add", "-A"]);
    run(&["commit", "-qm", "feat: 初始提交"]);

    let path = repo::to_forward_slashes(&repo_dir.to_string_lossy());
    (dir, path)
}

#[test]
fn diff_payload_for_worktree_change_has_text() {
    common::setup_data_dir();
    let (dir, path) = fixture_repo();
    std::fs::write(dir.path().join("a.txt"), "line1\nline2 changed\nline3\n").expect("write");

    let request = DiffWindowRequest {
        repo_path: path,
        path: "a.txt".to_string(),
        status: "M".to_string(),
        source: DiffSource::WorktreeUnstaged,
        object: None,
        context_label: "工作区 · 未暂存".to_string(),
        ignore_ws: false,
        // v0.3.10：默认开启全文件模式（与前端不传该字段时的默认值一致）
        full_context: true,
    };
    let payload = diff::build_payload(&request, "diff-test").expect("构造 payload");

    assert!(!payload.binary);
    assert!(!payload.truncated);
    let text = payload.diff_text.expect("应有 diff 文本");
    assert!(text.contains("@@"), "应是 unified diff：{text}");
    assert!(text.contains("-line2"));
    assert!(text.contains("+line2 changed"));
    assert_eq!(payload.old_label, "a/a.txt");
    assert_eq!(payload.new_label, "b/a.txt");
    eprintln!("[diff worktree] bytes={} lines={}", payload.byte_size, payload.line_count);
}

#[test]
fn diff_payload_for_commit_and_root_commit() {
    common::setup_data_dir();
    let (_dir, path) = fixture_repo();
    let page = log::get_log(&path, 0, 5, None, None, None, None).expect("get_log");
    let head = page.commits.first().expect("有提交");

    // 初始提交（没有父提交）走 `show` 兜底
    let request = DiffWindowRequest {
        repo_path: path.clone(),
        path: "a.txt".to_string(),
        status: "A".to_string(),
        source: DiffSource::Commit,
        object: Some(head.hash.clone()),
        context_label: format!("{} · {}", head.short_hash, head.msg),
        ignore_ws: false,
        // v0.3.10：默认开启全文件模式（与前端不传该字段时的默认值一致）
        full_context: true,
    };
    let payload = diff::build_payload(&request, "diff-root").expect("构造初始提交 payload");
    let text = payload.diff_text.expect("初始提交应有内容");
    assert!(text.contains("+line1"), "初始提交应展示全部新增行：{text}");
    assert_eq!(payload.old_label, "/dev/null");

    eprintln!("[diff root commit] bytes={} lines={}", payload.byte_size, payload.line_count);
}

/// v0.3.10：默认（全文件模式）应把**没改动**的行也带回来；关掉开关才回到 hunk 视图。
///
/// 这条用例是「对比视图有时候看不到整个文件」的回归护栏：git 默认只给改动块 ±3 行，
/// 文件中间未改的部分根本不在 diff 文本里。
#[test]
fn diff_full_context_includes_unmodified_lines() {
    common::setup_data_dir();
    let (dir, path) = fixture_repo();

    // 60 行的文件，只改第 2 行和第 58 行：中间 50 多行都是上下文
    let original: String = (1..=60).map(|i| format!("line{i}\n")).collect();
    std::fs::write(dir.path().join("a.txt"), original).expect("write");
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(dir.path())
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["commit", "-qam", "feat: 加长文件"]);

    let mut changed: Vec<String> = (1..=60).map(|i| format!("line{i}\n")).collect();
    changed[1] = "line2 changed\n".to_string();
    changed[57] = "line58 changed\n".to_string();
    std::fs::write(dir.path().join("a.txt"), changed.concat()).expect("write");

    let mut request = DiffWindowRequest {
        repo_path: path,
        path: "a.txt".to_string(),
        status: "M".to_string(),
        source: DiffSource::WorktreeUnstaged,
        object: None,
        context_label: "工作区 · 未暂存".to_string(),
        ignore_ws: false,
        full_context: true,
    };

    let full = diff::build_payload(&request, "diff-full").expect("构造 payload");
    assert!(!full.truncated);
    assert!(full.full_context, "默认应回全文件");
    let full_text = full.diff_text.clone().expect("应有文本");
    // 两个改动之间那 50 多行未改动的内容必须都在
    assert!(full_text.contains(" line30"), "全文件模式应包含未改动的中间行：{full_text}");
    assert!(full_text.contains(" line40"));
    // 整份文件一个 hunk（60 行文件 < MAX_LINES）
    assert_eq!(
        full_text.lines().filter(|line| line.starts_with("@@")).count(),
        1,
        "全文件模式应只有一个 hunk：{full_text}"
    );

    request.full_context = false;
    let hunk = diff::build_payload(&request, "diff-hunk").expect("构造 payload");
    assert!(!hunk.full_context);
    let hunk_text = hunk.diff_text.expect("应有文本");
    assert!(!hunk_text.contains("line30"), "hunk 视图不该带中间未改动行：{hunk_text}");
}

#[test]
fn diff_can_be_built_from_a_commit_hash() {
    common::setup_data_dir();
    if skip_if_missing() {
        return;
    }
    let path = repo_path_string();
    let page = log::get_log(&path, 0, 3, None, None, None, None).expect("get_log");
    let head = page.commits.first().expect("有提交");
    let detail = commit::get_commit_detail(&path, &head.hash).expect("detail");
    let file = detail.files.first().expect("该提交应有文件");

    let request = DiffWindowRequest {
        repo_path: path,
        path: file.path.clone(),
        status: file.status.clone(),
        source: DiffSource::Commit,
        object: Some(head.hash.clone()),
        context_label: head.msg.clone(),
        ignore_ws: false,
        // v0.3.10：默认开启全文件模式（与前端不传该字段时的默认值一致）
        full_context: true,
    };
    let payload = diff::build_payload(&request, "diff-real").expect("构造 payload");
    assert_eq!(payload.path, file.path);
    if !payload.binary {
        assert!(payload.diff_text.is_some(), "非二进制应带文本");
    }
    eprintln!(
        "[diff real] path={} status={} bytes={} lines={} binary={} truncated={}",
        payload.path, payload.status, payload.byte_size, payload.line_count, payload.binary, payload.truncated
    );
}
