//! 网络同步：fetch / pull --ff-only / pull --rebase / push / update_branch / update_all_branches /
//! prepare_force_update / force_update（架构文档 §A3.1 #21~#25、§A3.2 #23/#25、§A5③、
//! P0-9/P0-10/R-5/R-7/R-11）。
//!
//! 关键决策：
//! - **push 自动建 upstream**：无 upstream 时 `push` 直接走 `git push -u <remote> <branch>` 并回包
//!   `upstreamCreated=true`（R-5 首次推送一次成功，前端按钮此时文案为「首次推送」）；
//!   `NO_UPSTREAM` 由**所有需要 upstream 的动作**返回（三条 pull 变体、`update_branch`、
//!   `prepare_force_update`，以及 `push_all` 里远端分支已消失的兜底），**唯独 `push` 不返回**
//!   —— 它自己就把 `-u` 做掉了；
//! - `update_*` **绝不 `switch`**：非当前分支用 `git fetch <remote> <rb>:<lb>` 直接快进 ref；
//!   当前分支不能用该形式（git 拒绝 fetch 到已检出的分支），改用 `git merge --ff-only @{u}`；
//!   两者都**先刷新远程跟踪引用**，否则 behind 基于过时 ref 会算出「已是最新」（假成功）；
//! - 网络命令统一 `NETWORK_TIMEOUT`（120s），失败按 stderr 分类（非快进/凭据/超时）。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::{is_operation_conflict, AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT, NETWORK_TIMEOUT};
use crate::models::{BranchUpdate, ForceUpdatePlan, SyncOutcome, UpdateAllReport};
use crate::paths::repo_dir;
use crate::progress::{parse_tick, ProgressTick};
use crate::refs;

/* ------------------------------ 进度上报 ------------------------------ */

/// 进度回调：已经**解析好**的 tick（阶段中文名 + 阶段内百分比 + 计数）。
///
/// 用 `Arc` 而不是泛型：调用方（`zgit/commands/` 里的命令包装）要把同一个闭包塞进
/// `off_thread` 的闭包里，泛型参数会一路污染签名。
pub type TickFn = Arc<dyn Fn(ProgressTick) + Send + Sync>;

/// 把「stderr 原始段」适配成「进度 tick」——解析放在这一层，
/// 上层只需要关心 tick，不用知道 git 的文本长什么样。
fn ticker(on_tick: Option<TickFn>) -> Option<Arc<dyn Fn(&str) + Send + Sync>> {
    on_tick.map(|cb| {
        Arc::new(move |line: &str| {
            if let Some(tick) = parse_tick(line) {
                cb(tick);
            }
        }) as Arc<dyn Fn(&str) + Send + Sync>
    })
}

/// 跑一个写命令；`on_tick` 非空时**额外**加 `--progress` 并边跑边回调。
///
/// 为什么要显式加 `--progress`：git 在非 tty（我们就是管道）下默认不输出进度，
/// 不加这个参数 callback 永远收不到东西 —— 表现为「进度条不动」，很难归因。
fn run_sync_command(
    dir: &Path,
    base_args: &[&str],
    on_tick: Option<TickFn>,
) -> Result<crate::git_runner::GitOutput, AppError> {
    match ticker(on_tick) {
        Some(cb) => {
            let mut args: Vec<&str> = base_args.to_vec();
            args.push("--progress");
            GitRunner::run_write_progress(dir, &args, NETWORK_TIMEOUT, cb)
        }
        None => GitRunner::run_write(dir, base_args, None, NETWORK_TIMEOUT),
    }
}

/// detached HEAD 时推送/拉取不可用（R-4）。
fn detached_error() -> AppError {
    AppError::new(
        ErrCode::GitFailed,
        "当前不在任何分支上（detached HEAD），无法执行该操作",
    )
}

/// 无 remote（R-5）。
fn no_remote_error() -> AppError {
    AppError::new(ErrCode::NoRemote, "这个仓库没有配置远程地址")
}

/// 无 upstream 的统一错误（可带分支名）。
fn no_upstream_error(branch: &str) -> AppError {
    if branch.is_empty() {
        AppError::new(ErrCode::NoUpstream, "当前分支还没有上游分支，请先建立关联（首次推送）")
    } else {
        AppError::new(ErrCode::NoUpstream, format!("分支 {branch} 还没有上游分支"))
    }
}

/// v0.3.3：没有上游时，分清「从来没建立过」和「远端那条分支已经不在了」。
///
/// 判据是 `branch.<x>.remote` 这条配置还在不在：
/// - **在** → 曾经建立过上游，`@{u}` 却解析不到，说明远端那条分支被删或改名了；
/// - **不在** → 确实从来没建立过，首次推送会自动建立关联。
///
/// 为什么值得多跑一条 `git config`：这两种情况的下一步完全不同。把「远端删了」
/// 说成「还没有上游分支」，用户会去建一个本来就已经存在的关联，怎么点都不对；
/// 反过来把「没建过」说成「远端没了」，会让人以为自己的分支被删了。
fn upstream_missing_error(repo: &Path, branch: &str) -> AppError {
    let configured = GitRunner::run(
        repo,
        &["config", "--get", &format!("branch.{branch}.remote")],
        None,
        LOCAL_TIMEOUT,
    )
    .map(|out| out.ok() && !out.text().is_empty())
    .unwrap_or(false);
    if configured {
        return AppError::new(
            ErrCode::NoUpstream,
            format!("分支 {branch} 的远端分支已经不在了（被删除或改名），本地提交还在"),
        );
    }
    no_upstream_error(branch)
}

/// `git remote` 列表。
/// 仓库的 remote 名列表（失败返回空）。
///
/// `pub(crate)`：`refs::get_remote_tags` 要用同一个「origin 优先」的选择方式。
pub(crate) fn remotes(repo: &Path) -> Vec<String> {
    match GitRunner::run(repo, &["remote"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.lines().map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

/// 选一个 remote（优先 origin）。
/// 选一个 remote（优先 `origin`，否则第一个）。`pub(crate)` 同上。
pub(crate) fn pick_remote(list: &[String]) -> Option<String> {
    if list.iter().any(|name| name == "origin") {
        return Some("origin".to_string());
    }
    list.first().cloned()
}

/// 要求仓库有 remote，返回选中的 remote 名。
fn require_remote(repo: &Path) -> Result<String, AppError> {
    pick_remote(&remotes(repo)).ok_or_else(no_remote_error)
}

/// 当前分支名；detached 时 None。
fn current_branch(repo: &Path) -> Option<String> {
    let out = GitRunner::run(repo, &["symbolic-ref", "--short", "-q", "HEAD"], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() || out.text().is_empty() {
        return None;
    }
    Some(out.text().to_string())
}

/// 某个分支的上游（如 `origin/main`）。
///
/// `pub(crate)`：`log.rs` 的「未推送」标记要判断同一个概念，复用这一处实现，
/// 避免两套 `rev-parse --abbrev-ref <ref>@{u}` 各自演化。
pub(crate) fn upstream_of(repo: &Path, branch: &str) -> Option<String> {
    let spec = format!("{branch}@{{u}}");
    let out = GitRunner::run(repo, &["rev-parse", "--abbrev-ref", spec.as_str()], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() || out.text().is_empty() {
        return None;
    }
    Some(out.text().to_string())
}

/// 完整 HEAD hash（空仓库时 None）。
fn head_full(repo: &Path) -> Option<String> {
    let out = GitRunner::run(repo, &["rev-parse", "HEAD"], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() || out.text().is_empty() {
        return None;
    }
    Some(out.text().to_string())
}

/// `git rev-list --count <range>`；失败返回 None。
fn count_range(repo: &Path, range: &str) -> Option<u32> {
    let out = GitRunner::run(repo, &["rev-list", "--count", range], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    out.text().parse::<u32>().ok()
}

/// 把 `origin/feature/x` 拆成 (`origin`, `feature/x`)，remote 名从已知列表里匹配。
fn split_upstream_with(remotes: &[String], upstream: &str) -> Option<(String, String)> {
    // 长名字优先，避免 remote "ori" 抢走 "origin/..." 的前缀
    let mut sorted: Vec<&String> = remotes.iter().collect();
    sorted.sort_by_key(|name| std::cmp::Reverse(name.len()));
    for remote in sorted {
        let prefix = format!("{remote}/");
        if let Some(rest) = upstream.strip_prefix(&prefix) {
            if !rest.is_empty() {
                return Some((remote.clone(), rest.to_string()));
            }
        }
    }
    None
}

/* --------------------------------- fetch --------------------------------- */

/// `git fetch --all --prune`（P0-9）。
pub fn fetch(repo: &str) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    require_remote(&dir)?;

    let out = GitRunner::run_write(&dir, &["fetch", "--all", "--prune"], None, NETWORK_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("fetch", &out));
    }

    // fetch 把 "   abc..def  main -> origin/main" 这类引用更新行与进度信息都打到 **stderr**
    // （实测 git 2.55：stdout 恒为空），因此两路都要看，按箭头计数即为更新的引用数
    let combined = format!("{}{}", out.stdout, out.stderr);
    let updated = combined.lines().filter(|line| line.contains("->")).count() as u32;
    Ok(SyncOutcome {
        kind: "fetch".to_string(),
        updated_count: updated,
        commit_count: 0,
        message: if updated > 0 {
            format!("已更新 {updated} 个远程引用")
        } else {
            "已经是最新的".to_string()
        },
        upstream_created: false,
        rewritten_refs: Vec::new(),
    })
}

/* ---------------------------------- pull ---------------------------------- */

/// `git pull --ff-only`（P0-9 / R-7 的「先拉取」动作）。
pub fn pull_ff_only(repo: &str) -> Result<SyncOutcome, AppError> {
    pull_ff_only_with(repo, None)
}

/// 带进度回调的 `pull_ff_only`（工具栏按钮把进度画在自己身上时用）。
pub fn pull_ff_only_with(repo: &str, on_tick: Option<TickFn>) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    let upstream = match upstream_of(&dir, &branch) {
        Some(name) => name,
        None => return Err(upstream_missing_error(&dir, &branch)),
    };

    /*
     * 拉取前先记住远端跟踪引用的旧值。
     *
     * `git pull` 内部就会 fetch，fetch 一过旧值就被覆盖了 —— 这是判断「远端是否被
     * force push 改写」唯一的时机，晚一步就永远看不到。
     */
    let remote_ref = format!("refs/remotes/{upstream}");
    let remote_before = rev_parse(&dir, &remote_ref);

    let before = head_full(&dir);
    /*
     * `--no-rebase` 不是多余参数，是**必须**的：
     *
     * 用户没有配置时，`pull --ff-only` 走 merge 路径，语义与这里一致；但一旦全局或
     * 仓库里设了 `pull.rebase = true`（很多人装机第一件事就是这个），`git pull` 会
     * 走 rebase 分支 —— 那条路上 `--ff-only` 不起作用，而且会先做「工作区必须干净」
     * 检查，于是主按钮「拉取」报出一句 `cannot pull with rebase: You have unstaged
     * changes`，和这个按钮承诺的「只快进、不动工作区」完全对不上。
     *
     * 显式传 `--no-rebase` 把配置压回去：这个按钮的语义是「只允许快进」，不能由
     * 用户的全局偏好改写。真要变基有菜单里的「变基更新」，那条显式带 `--rebase`。
     */
    let out = run_sync_command(&dir, &["pull", "--ff-only", "--no-rebase"], on_tick)?;
    if !out.ok() {
        return Err(pull_failure(&out));
    }

    let after = head_full(&dir);
    let commit_count = match (before, after) {
        (Some(before), Some(after)) if before != after => {
            count_range(&dir, &format!("{before}..{after}")).unwrap_or(0)
        }
        /*
         * v0.3.3：本地分支还没有任何提交（unborn）时的首次拉取。
         *
         * 这时 `before` 是 None，旧写法落到 `_ => 0` —— 整条历史被拉下来了，界面却
         * 说「已经是最新的」，用户会以为拉取没生效，再点几次还是一样的话。
         * 从「没有提交」到「有提交」，拉下来的就是这条历史的全部。
         */
        (None, Some(after)) => count_range(&dir, &after).unwrap_or(0),
        _ => 0,
    };

    let rewritten_refs = remote_rewrite(&dir, &upstream, &remote_ref, remote_before);

    Ok(SyncOutcome {
        kind: "pull".to_string(),
        updated_count: u32::from(commit_count > 0),
        commit_count,
        message: if commit_count > 0 {
            format!("已拉取 {commit_count} 个提交")
        } else {
            format!("已经是最新的（{upstream}）")
        },
        upstream_created: false,
        rewritten_refs,
    })
}

/// `rev-parse --verify --quiet <spec>`：解析不到给 `None`（引用不存在 / 仓库为空）。
fn rev_parse(repo: &Path, spec: &str) -> Option<String> {
    let out = GitRunner::run(repo, &["rev-parse", "--verify", "--quiet", spec], None, LOCAL_TIMEOUT)
        .ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// `old` 是不是 `new` 的祖先（`git merge-base --is-ancestor`）。
///
/// 退出码 1 = 不是祖先，这是唯一有意义的否定答案。其它失败（对象不存在、
/// shallow 克隆缺历史）**不当作改写的证据**：宁可不报，也不能把每个浅克隆都标成
/// 「远端被改写」—— 那种告警一旦出现，用户就会学会无视它。
fn is_ancestor(repo: &Path, old: &str, new: &str) -> bool {
    match GitRunner::run(repo, &["merge-base", "--is-ancestor", old, new], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => true,
        Ok(out) => out.code != 1,
        Err(_) => true,
    }
}

/// 拉取之后判断远端那条分支的历史是否被改写过。
///
/// 判据：旧值和新值都存在、不相等，且**旧值不是新值的祖先**。正常前进时旧值一定是
/// 新值的祖先，所以不会误报；只有 force push 把历史抹掉重写，才会出现「旧值不可达」。
///
/// 为什么这件事必须报出来：它在本地表现为「领先远端」，`pull --ff-only` 返回
/// `Already up to date`，一切看起来正常 —— 但别人被抹掉的提交，本地永远拿不到了。
fn remote_rewrite(
    repo: &Path,
    upstream: &str,
    remote_ref: &str,
    before: Option<String>,
) -> Vec<String> {
    let Some(old) = before else {
        return Vec::new();
    };
    let Some(new) = rev_parse(repo, remote_ref) else {
        // 远端那条分支被删了：那是另一件事（上游失效），不该算成「被改写」
        return Vec::new();
    };
    if old == new || is_ancestor(repo, &old, &new) {
        return Vec::new();
    }
    vec![upstream.to_string()]
}

/// `pull --ff-only` 失败时的错误翻译。
///
/// 与 [`rebase_failure`] 同一套思路：只有「git 拒绝的理由」值得单独说，其余交给
/// [`GitRunner::failure`] 的通用分类。这里单独认的是**工作区挡住**这一条：
///
/// - 挡住的是工作区里的东西，git 本身没出错。落回「git 命令执行失败」等于让用户
///   对着英文原文猜自己哪个文件挡了路；
/// - 前端要靠 `WORKTREE_DIRTY` 这个码才会弹出「贮藏并更新」的决策框 —— 码错了，
///   弹窗就永远不出现，用户又回到只能去终端的境地。
///
/// 文件清单放在 `detail` 里（每行一个）：前端按行读成列表，比让它在 message 里
/// 抠顿号可靠。抠不出来时 `detail` 为空，前端退回「有未提交的改动」这句不提名字的话。
fn pull_failure(out: &crate::git_runner::GitOutput) -> AppError {
    let blocked =
        out.stderr.contains("would be overwritten") || out.stdout.contains("would be overwritten");
    if blocked {
        let files = overwritten_files(out);
        let message = if files.is_empty() {
            "工作区有改动会被这次拉取覆盖".to_string()
        } else {
            format!("有 {} 个文件的改动会被这次拉取覆盖", files.len())
        };
        return AppError::new(ErrCode::WorktreeDirty, message).with_detail(files.join("\n"));
    }
    /*
     * 兜底：即使在命令里带了 `--no-rebase`，老版本 git / 别的配置组合仍可能走到
     * rebase 的脏检查。这类报错**不带文件名**（git 只说「有未暂存改动」），所以
     * detail 留空 —— 前端会从工作区状态里把未暂存的文件补进清单。
     */
    if out.stderr.contains("cannot pull with rebase") {
        return AppError::new(ErrCode::WorktreeDirty, "工作区有未提交的改动，先提交或贮藏再拉取");
    }
    GitRunner::failure("pull", out)
}

/* -------------------------------- 变基更新 -------------------------------- */
/// `git pull --rebase`（工具栏「拉取」caret 菜单里的「变基更新」）。
///
/// 与 `pull --ff-only` 的区别在**本地有提交时**：快进只能把 ref 往前挪，一旦两边都
/// 有新提交就做不到（`DIVERGED`）；变基会把本地提交重放到远端最新之上，换来线性历史，
/// 代价是这些提交的 hash 全变。
pub fn pull_rebase(repo: &str) -> Result<SyncOutcome, AppError> {
    pull_rebase_with(repo, None)
}

/// 带进度回调的 `pull_rebase`（进度画在「拉取」按钮上，kind 由调用方决定）。
pub fn pull_rebase_with(repo: &str, on_tick: Option<TickFn>) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    // 上一次变基没收尾时 HEAD 确实也是 detached 的，但回「当前不在任何分支上」会把用户带偏：
    // 他的处境是「变基停在中途」，下一步只有 continue 或 abort 两条路。所以在
    // `current_branch` 那条通用逻辑**之前**单独拦一次（通用判断本身不动 —— 别的命令
    // 遇到真 detached 时的文案仍然正确）。
    if rebase_in_progress(&dir) {
        return Err(AppError::new(
            ErrCode::OperationConflict,
            "上一次变基还没收尾：先 `git rebase --continue` 解决冲突，或 `git rebase --abort` 放弃",
        ));
    }
    require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    // 与 `pull_ff_only` / `pull_merge` 同一口径：远端那条分支被删掉时要说「远端没了」，
    // 不能笼统回「还没有上游分支」—— 后者会让用户去建一个本来就存在的关联。
    let upstream = upstream_of(&dir, &branch).ok_or_else(|| upstream_missing_error(&dir, &branch))?;

    let before = head_full(&dir);
    // 走 `run_sync_command`：有回调时它会补 `--progress` 并边跑边上报 ——
    // 直接调 `run_write` 的话进度条永远不动（git 在管道下默认不出进度）。
    let out = run_sync_command(&dir, &["pull", "--rebase"], on_tick)?;
    if !out.ok() {
        return Err(rebase_failure(&out));
    }

    // 变基之后 `before..after` 里混着两类提交：远端新到的，以及被重放出来的本地提交
    // **副本**（hash 变了，所以它们在 before 里不可达、会被一起数进来）。两者分开数，
    // 文案才不会把「重放 2 个 + 拉来 3 个」说成「已拉取 5 个提交」。
    let after = head_full(&dir);
    let touched = match (&before, &after) {
        (Some(before), Some(after)) if before != after => {
            count_range(&dir, &format!("{before}..{after}")).unwrap_or(0)
        }
        _ => 0,
    };

    if touched == 0 {
        // HEAD 没动：本地已经基于远端最新（`git rebase` 只会回一句 up to date）。
        return Ok(SyncOutcome {
            kind: "pull".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: format!("已经是最新的（{upstream}）"),
            upstream_created: false,
            rewritten_refs: Vec::new(),
        });
    }

    let replayed = count_range(&dir, "@{u}..HEAD").unwrap_or(0);
    let arrived = touched.saturating_sub(replayed);
    let message = if replayed == 0 {
        format!("已拉取 {arrived} 个提交（{upstream}）")
    } else if arrived == 0 {
        format!("已把 {replayed} 个本地提交变基到 {upstream}")
    } else {
        format!("已把 {replayed} 个本地提交变基到 {upstream}，并拉取 {arrived} 个新提交")
    };

    Ok(SyncOutcome {
        kind: "pull".to_string(),
        // 走到这里 HEAD 一定动过（touched > 0）
        updated_count: 1,
        commit_count: arrived,
        message,
        upstream_created: false,
        rewritten_refs: Vec::new(),
    })
}

/// 仓库的 git 目录（`.git` 的真身）。
///
/// 为什么用 `rev-parse --git-dir` 而不是硬拼 `<repo>/.git`：worktree（`.git` 是个文本文件）
/// 与 `--separate-git-dir` 的仓库里，中间态的状态目录并不在 `<repo>/.git` 下面，
/// 硬拼会永远判成「不在中间态」。
fn git_dir_of(repo: &Path) -> Option<PathBuf> {
    let out = GitRunner::run(repo, &["rev-parse", "--git-dir"], None, LOCAL_TIMEOUT).ok()?;
    let raw = out.text();
    if !out.ok() || raw.is_empty() {
        return None;
    }
    // `--git-dir` 相对仓库根时（普通仓库恒返回 `.git`）要拼回去才是可用的路径
    let path = PathBuf::from(raw);
    Some(if path.is_absolute() { path } else { repo.join(path) })
}

/// 仓库是否正停在一个变基的中间态（`.git/rebase-merge` 或 `.git/rebase-apply` 存在）。
fn rebase_in_progress(repo: &Path) -> bool {
    let Some(git_dir) = git_dir_of(repo) else {
        return false;
    };
    git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir()
}

/// 「查看详细输出」里给用户看的原文：**stdout 与 stderr 都要**。
///
/// 为什么不能只给 stderr：git 把「哪个文件冲突了」这行
/// （`CONFLICT (content): Merge conflict in a.txt`）打在 **stdout**，stderr 里只有
/// `error: could not apply …` 加几行 hint。只收 stderr 的话，用户展开详情偏偏看不到
/// 他最想知道的那一条 —— 该去改哪个文件。
fn output_detail(out: &crate::git_runner::GitOutput) -> String {
    let stdout = out.stdout.trim();
    let stderr = out.stderr.trim();
    match (stdout.is_empty(), stderr.is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout.to_string(),
        (true, false) => stderr.to_string(),
        (false, false) => format!("{stdout}\n{stderr}"),
    }
}

/// 从「would be overwritten by merge」的输出里抠出挡路的未跟踪文件。
///
/// git 的格式固定是「一行标题 + tab 缩进的路径列表 + 一句建议」：
/// ```text
/// error: The following untracked working tree files would be overwritten by merge:
/// 	b.txt
/// 	sub/s.txt
/// Please move or remove them before you merge.
/// ```
/// 所以「标题行之后连续的缩进行」就是文件清单；遇到空行 / 不再缩进就收尾。
/// 抠不出来时返回空表，调用方退回不列名字的那版文案（宁可少说，也不能瞎说）。
fn overwritten_files(out: &crate::git_runner::GitOutput) -> Vec<String> {
    let mut files: Vec<String> = Vec::new();
    // 实测走的都是 stderr，但 stdout 也扫一遍：git 各版本 / 各 pull 后端的分流并不统一
    for text in [out.stderr.as_str(), out.stdout.as_str()] {
        let mut collecting = false;
        for line in text.lines() {
            if !collecting {
                if line.contains("would be overwritten by merge") {
                    collecting = true;
                }
                continue;
            }
            let indented = line.starts_with('\t') || line.starts_with("  ");
            let path = line.trim();
            if !indented || path.is_empty() {
                break;
            }
            if !files.iter().any(|seen| seen == path) {
                files.push(path.to_string());
            }
        }
        if !files.is_empty() {
            break;
        }
    }
    files
}

/// `pull --rebase` 失败时的错误翻译。
///
/// **冲突必须单独认出来**：`--ff-only` 失败时仓库一个字都没动，用户重试或换个动作就行；
/// 而变基冲突时 git 会把仓库**留在 rebase 中间态**（本地提交已经被摘下来、重放了一半），
/// 用户必须先解决冲突再 `git rebase --continue`（不想要了则 `git rebase --abort`）。
/// 落回笼统的「git 命令执行失败」会让人以为直接再点一次就能好，那只会把现场搅得更乱。
///
/// 判据复用 `error::is_operation_conflict`（`CONFLICT` / `could not apply` /
/// `automatic merge failed` / `you have not concluded your merge`，大小写不敏感）——
/// 与拣选 / 合并 / 变基那些历史动作同一个口径，不另造一套关键字表。
fn rebase_failure(out: &crate::git_runner::GitOutput) -> AppError {
    if is_operation_conflict(&out.stderr) || is_operation_conflict(&out.stdout) {
        return AppError::new(
            ErrCode::OperationConflict,
            "变基遇到冲突：请在终端解决冲突后执行 `git rebase --continue`（要放弃就 `git rebase --abort`）",
        )
        .with_detail(output_detail(out));
    }
    // 工作区不干净时 git 直接拒绝（`cannot pull with rebase: You have unstaged changes`）。
    // 这一条与冲突无关：仓库没被改动过，先提交或贮藏再来 —— 与前端预检同一句话。
    if out.stderr.to_lowercase().contains("cannot pull with rebase") {
        return AppError::new(
            ErrCode::WorktreeDirty,
            "工作区有未提交的改动，先提交或贮藏这些改动再变基",
        )
        .with_detail(output_detail(out));
    }
    // 本地有个未跟踪文件，远端恰好也新增了同名文件 → git 不敢动它，直接拒绝。
    // 这条路径是「预检放行未跟踪文件」之后必须自己交代的后果：用户看到一句
    // 「git 命令执行失败」完全猜不到是自己的草稿挡了路，所以这里把文件名点出来。
    if out.stderr.contains("would be overwritten by merge")
        || out.stdout.contains("would be overwritten by merge")
    {
        let files = overwritten_files(out);
        let message = if files.is_empty() {
            "有未跟踪文件会被这次拉取覆盖：先把它移走或改名，再变基".to_string()
        } else {
            format!(
                "有未跟踪文件会被这次拉取覆盖：{} —— 先把它移走或改名，再变基",
                files.join("、")
            )
        };
        // 用 `WORKTREE_DIRTY` 而不是 `GIT_FAILED`：挡路的是工作区里的东西，
        // git 本身没出错；前端对这个码已有「先提交或贮藏…」的 warn 分支正好接住。
        return AppError::new(ErrCode::WorktreeDirty, message).with_detail(output_detail(out));
    }
    GitRunner::failure("pull --rebase", out)
}

/* -------------------------------- 合并更新 -------------------------------- */

/// `git pull --no-rebase`（工具栏「拉取」caret 菜单里的「合并更新」）。
///
/// 与「变基更新」是同一个局面（本地和远端都有新提交、快进做不到）的两种解法：
/// - 变基：把本地提交**重放**到远端之上，历史线性，代价是这些提交的 hash 全变；
/// - 合并：两边的历史都留着，多写一条合并提交，历史变成一个分叉再汇合的形状，
///   代价是图变宽，但**一个 hash 都不变** —— 已经推给别人、被别人引用的提交照旧。
///
/// 为什么两个配置都要显式压回去（`--no-rebase` + `--ff`）：
/// - `pull.rebase = true` 是很多人装机就设的偏好，不写 `--no-rebase` 时这一项会在他
///   们机器上**悄悄变成变基** —— 用户点的是「合并」，拿到的却是改写历史的结果；
/// - `pull.ff = only` 同样流行，不写 `--ff` 时本该真合并的局面会直接
///   `fatal: Not possible to fast-forward, aborting.`（这一项等于什么都不做就失败）。
/// 两个配置都不该改写这个菜单项的语义，所以命令行把它们一起按住：能快进就快进，
/// 不能就合并 —— 这是 git merge 本来的默认行为。
pub fn pull_merge(repo: &str) -> Result<SyncOutcome, AppError> {
    pull_merge_with(repo, None)
}

/// 带进度回调的 `pull_merge`（进度与变基一样画在「拉取」按钮上）。
pub fn pull_merge_with(repo: &str, on_tick: Option<TickFn>) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    // 与变基同一口径：上一次合并没收尾时，正确的下一步是「解决冲突并提交」或
    // `git merge --abort`，不是让用户对着 `You have not concluded your merge` 猜。
    if merge_in_progress(&dir) {
        return Err(AppError::new(
            ErrCode::OperationConflict,
            "上一次合并还没收尾：先在冲突视图里解决冲突并完成提交（要放弃就 `git merge --abort`）",
        ));
    }
    require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    let upstream = upstream_of(&dir, &branch).ok_or_else(|| upstream_missing_error(&dir, &branch))?;

    // 与快进拉取同理：pull 内部的 fetch 一过，远端跟踪引用的旧值就没了，
    // 想报「远端被 force push 改写」只剩这一刻。
    let remote_ref = format!("refs/remotes/{upstream}");
    let remote_before = rev_parse(&dir, &remote_ref);
    let before = head_full(&dir);

    // `--no-edit`：合并提交的说明用 git 的默认文案（`Merge branch ... of ...`），
    // 绝不能因为某个环境有 `GIT_MERGE_AUTOEDIT=yes` 就弹编辑器 —— 我们跑在管道里，
    // 弹了就是挂死到超时。
    let out = run_sync_command(&dir, &["pull", "--no-rebase", "--ff", "--no-edit"], on_tick)?;
    if !out.ok() {
        return Err(merge_failure(&out));
    }

    let after = head_full(&dir);
    let (commit_count, merged) = merge_tally(&dir, before.as_deref(), after.as_deref());
    let rewritten_refs = remote_rewrite(&dir, &upstream, &remote_ref, remote_before);

    if commit_count == 0 && !merged {
        return Ok(SyncOutcome {
            kind: "pull".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: format!("已经是最新的（{upstream}）"),
            upstream_created: false,
            rewritten_refs,
        });
    }

    let message = match (merged, commit_count) {
        // 真合并：这里说清「多了一条合并提交」，否则用户看日志会以为是自己手滑
        (true, 0) => format!("已生成一条合并提交（{upstream}）"),
        (true, count) => format!("已合并 {count} 个提交（{upstream}），生成了一条合并提交"),
        (false, count) => format!("已拉取 {count} 个提交（{upstream}）"),
    };

    Ok(SyncOutcome {
        kind: "pull".to_string(),
        updated_count: 1,
        commit_count,
        message,
        upstream_created: false,
        rewritten_refs,
    })
}

/// 仓库是否正停在一个合并的中间态（`.git/MERGE_HEAD` 存在）。
fn merge_in_progress(repo: &Path) -> bool {
    git_dir_of(repo).map(|dir| dir.join("MERGE_HEAD").is_file()).unwrap_or(false)
}

/// 合并之后统计「这次到底动了几条提交、有没有开合并提交」。
///
/// 两种形态必须分开数，否则文案就会把一件事说成另一件事：
/// - **快进**：HEAD 直接挪到远端，`before..after` 就是这次新到的提交；
/// - **真合并**：git 多写一条合并提交，它的第一父提交正是原来的 HEAD。远端带回来的
///   那些提交要从第二父提交那边数（`before..HEAD^2`）—— 用 `before..after` 的话，
///   那条合并提交自己也会被算进去，报出来的数字永远比实际多一个。
fn merge_tally(repo: &Path, before: Option<&str>, after: Option<&str>) -> (u32, bool) {
    let (Some(before), Some(after)) = (before, after) else {
        // unborn 分支的首次拉取：整条历史都是这次来的（与快进拉取同一口径）
        return match after {
            Some(after) => (count_range(repo, after).unwrap_or(0), false),
            None => (0, false),
        };
    };
    if before == after {
        return (0, false);
    }
    let first_parent = match rev_parse(repo, "HEAD^1") {
        Some(hash) => hash,
        None => return (count_range(repo, &format!("{before}..{after}")).unwrap_or(0), false),
    };
    if rev_parse(repo, "HEAD^2").is_some() && first_parent == before {
        return (count_range(repo, &format!("{before}..HEAD^2")).unwrap_or(0), true);
    }
    (count_range(repo, &format!("{before}..{after}")).unwrap_or(0), false)
}

/// `pull --no-rebase` 失败时的错误翻译。
///
/// 唯一必须单独说清的是**冲突**：合并冲突和变基冲突长得像，收尾方式却完全不同 ——
/// 合并没有 `--continue`，解决完直接 `git commit`（git 已经写好了 `MERGE_HEAD`，
/// 提交出来自然带两个父提交），不想要了是 `git merge --abort`。把它说成变基或者
/// 笼统的「git 命令执行失败」，用户只会去终端里试错。
///
/// 判据同样复用 `error::is_operation_conflict`，与拣选 / 合并 / 变基那些历史动作
/// 共用一张关键字表，不另造一套。
fn merge_failure(out: &crate::git_runner::GitOutput) -> AppError {
    if is_operation_conflict(&out.stderr) || is_operation_conflict(&out.stdout) {
        return AppError::new(
            ErrCode::OperationConflict,
            "合并遇到冲突：解决冲突后执行 `git commit` 完成合并（要放弃就 `git merge --abort`）",
        )
        .with_detail(output_detail(out));
    }
    // 工作区里已跟踪的改动挡住本次合并：git 一个字都没动，先提交或贮藏再来。
    // 这个码同时决定前端弹不弹「贮藏并更新」那个决策框（见 `pull_failure` 的同段注释）。
    if out.stderr.contains("would be overwritten by merge")
        || out.stdout.contains("would be overwritten by merge")
    {
        let files = overwritten_files(out);
        let message = if files.is_empty() {
            "工作区有改动会被这次合并覆盖".to_string()
        } else {
            format!("有 {} 个文件的改动会被这次合并覆盖", files.len())
        };
        return AppError::new(ErrCode::WorktreeDirty, message).with_detail(files.join("\n"));
    }
    GitRunner::failure("pull --merge", out)
}

/* ---------------------------------- push ---------------------------------- */

/// 推送（#23、P0-9/R-5/R-7）。
///
/// 行为（按 team-lead 裁决「方案 B」）：
/// - 无 remote → `NO_REMOTE`；
/// - detached HEAD → `GIT_FAILED`（R-4，前端按钮本身禁用）；
/// - **有 remote 但当前分支无 upstream → 直接 `git push -u <remote> <branch>`**，
///   回包 `upstream_created = true`（R-5 首次推送一次成功，前端按钮此时显示「首次推送」）；
/// - 有 upstream → `git push <remote> <branch>:<upstream-branch>`（**显式 refspec**，
///   不让 `push.default=matching` 把别的同名分支一起推）；ahead = 0 时不真的推送，
///   直接回「没有需要推送的提交」。
///
/// 注意：`NO_UPSTREAM` **不由 push 返回**（那是 `update_branch` 的语义）。
pub fn push(repo: &str) -> Result<SyncOutcome, AppError> {
    push_with(repo, None)
}

/// 带进度回调的 `push`。
pub fn push_with(repo: &str, on_tick: Option<TickFn>) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let default_remote = require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;

    let Some(upstream) = upstream_of(&dir, &branch) else {
        // R-5：前端「推送」只有一次调用，所以首次推送必须在这里就把 -u 做掉
        return push_set_upstream_with(repo, None, None, on_tick);
    };

    let ahead = count_range(&dir, "@{u}..HEAD").unwrap_or(0);
    if ahead == 0 {
        return Ok(SyncOutcome {
            kind: "push".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: "没有需要推送的提交".to_string(),
            upstream_created: false,
            rewritten_refs: Vec::new(),
        });
    }

    /*
     * 显式 refspec，不用裸 `git push`。
     *
     * 裸命令推什么取决于用户的 `push.default`：`matching` 会把**所有**同名分支一起推，
     * 用户只点了「推送」却看到别的分支也上了远端。`push_all` 早就为同一个理由写成
     * 显式 refspec，这里补齐，两条路径口径一致。
     *
     * 拆不出 (remote, branch) 时退回裸 push：那是 `push -u` 默认建立的关联形态，
     * 理论上不会走到；宁可退回旧行为，也不要推错一条 ref。
     */
    let explicit = split_upstream_with(&remotes(&dir), &upstream)
        .map(|(remote, target)| (remote, format!("refs/heads/{branch}:refs/heads/{target}")));
    let out = match &explicit {
        Some((remote, refspec)) => run_sync_command(&dir, &["push", remote, refspec], on_tick)?,
        None => run_sync_command(&dir, &["push"], on_tick)?,
    };
    if !out.ok() {
        let remote = explicit.as_ref().map(|(name, _)| name.as_str()).unwrap_or(default_remote.as_str());
        return Err(crate::tag::push_failure(&dir, remote, &out));
    }

    Ok(SyncOutcome {
        kind: "push".to_string(),
        updated_count: 1,
        commit_count: ahead,
        message: format!("已推送 {ahead} 个提交到 {upstream}"),
        upstream_created: false,
        rewritten_refs: Vec::new(),
    })
}

/// 首次推送：`git push -u <remote> <branch>`（R-5）。
pub fn push_set_upstream(
    repo: &str,
    remote: Option<&str>,
    branch: Option<&str>,
) -> Result<SyncOutcome, AppError> {
    push_set_upstream_with(repo, remote, branch, None)
}

/// 带进度回调的首次推送。
pub fn push_set_upstream_with(
    repo: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    on_tick: Option<TickFn>,
) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let remote = match remote.map(str::trim).filter(|value| !value.is_empty()) {
        Some(name) => name.to_string(),
        None => require_remote(&dir)?,
    };
    let branch = match branch.map(str::trim).filter(|value| !value.is_empty()) {
        Some(name) => name.to_string(),
        None => current_branch(&dir).ok_or_else(detached_error)?,
    };

    // 已有关联就不再 -u（重复 -u 没有副作用，但能省一次失败分支）
    let already = upstream_of(&dir, &branch).is_some();
    let candidates = count_range(&dir, &format!("refs/remotes/{remote}/{branch}..HEAD"))
        .or_else(|| count_range(&dir, "HEAD"))
        .unwrap_or(0);

    let out = if already {
        run_sync_command(&dir, &["push"], on_tick)?
    } else {
        run_sync_command(
            &dir,
            &["push", "-u", remote.as_str(), branch.as_str()],
            on_tick,
        )?
    };
    if !out.ok() {
        return Err(crate::tag::push_failure(&dir, remote.as_str(), &out));
    }

    Ok(SyncOutcome {
        kind: "push".to_string(),
        updated_count: 1,
        commit_count: candidates,
        message: if already {
            format!("已推送 {candidates} 个提交到 {remote}/{branch}")
        } else {
            format!("已推送 {candidates} 个提交，并关联到 {remote}/{branch}")
        },
        upstream_created: !already,
        rewritten_refs: Vec::new(),
    })
}

/* ------------------------------- 推送所有 ------------------------------- */

/// 推送**当前分支的提交 + 全部本地标签**（工具栏「推送所有」）。
///
/// 语义边界（需求原话：「推送提交和标签，不含其他分支修改」）：
/// - 提交：只推**当前分支**这一条 refspec；
/// - 标签：`--tags` 带上 `refs/tags/*` 全量；
/// - 其他分支：一条都不碰。
///
/// 为什么不用裸 `git push --tags`：那会按 `push.default` 决定推什么，
/// `push.default=matching` 时会把所有同名分支一起推上去，正好违反「不含其他分支」。
/// 这里显式给 `本地分支:远端分支`，推什么完全由我们决定。
///
/// 三种起点：
/// - 无 remote → `NO_REMOTE`；
/// - detached HEAD → 报错（没有「当前分支的提交」可推）；
/// - 无 upstream → `git push -u <remote> <branch> --tags`，首次推送顺带建关联。
pub fn push_all(repo: &str) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let remote = require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    let upstream = upstream_of(&dir, &branch);

    // 提交数必须在 push **之前**算：推完 `@{u}` 就追平了，差值恒为 0
    let commits = match &upstream {
        Some(_) => count_range(&dir, "@{u}..HEAD").unwrap_or(0),
        None => count_range(&dir, "HEAD").unwrap_or(0),
    };

    let (out, used_remote) = match &upstream {
        Some(up) => {
            let (remote_name, remote_branch) =
                split_upstream_with(&remotes(&dir), up).ok_or_else(|| no_upstream_error(&branch))?;
            let refspec = format!("{branch}:{remote_branch}");
            let out = GitRunner::run_write(
                &dir,
                &["push", remote_name.as_str(), refspec.as_str(), "--tags"],
                None,
                NETWORK_TIMEOUT,
            )?;
            (out, remote_name)
        }
        None => {
            let out = GitRunner::run_write(
                &dir,
                &["push", "-u", remote.as_str(), branch.as_str(), "--tags"],
                None,
                NETWORK_TIMEOUT,
            )?;
            (out, remote.clone())
        }
    };
    if !out.ok() {
        return Err(crate::tag::push_failure(&dir, used_remote.as_str(), &out));
    }

    let tags = crate::tag::count_new_tags(&out.stdout, &out.stderr);
    let message = match (commits, tags) {
        (0, 0) => "没有需要推送的内容".to_string(),
        (0, t) => format!("已推送 {t} 个标签"),
        (c, 0) => format!("已推送 {c} 个提交"),
        (c, t) => format!("已推送 {c} 个提交、{t} 个标签"),
    };

    Ok(SyncOutcome {
        kind: "pushAll".to_string(),
        updated_count: tags,
        commit_count: commits,
        message,
        upstream_created: upstream.is_none(),
        rewritten_refs: Vec::new(),
    })
}

/* ------------------------------- 单分支更新 ------------------------------- */

/// 把某个分支快进到它的上游，**不切分支**（P0-10 / AC-4）。
pub fn update_branch(repo: &str, branch: &str) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let name = branch.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::InvalidBranchName, "分支名不能为空"));
    }
    let upstream = upstream_of(&dir, name).ok_or_else(|| no_upstream_error(name))?;

    // 必须先把远程跟踪引用刷新到最新：`fast_forward_branch` 用 `origin/<b>` 算 behind，
    // 用户没手动「获取」过时这个 ref 是过时的，会得到 behind=0 直接回「已经是最新的」（假成功）。
    if let Some((remote, _)) = split_upstream_with(&remotes(&dir), &upstream) {
        let fetched =
            GitRunner::run_write(&dir, &["fetch", remote.as_str(), "--prune"], None, NETWORK_TIMEOUT)?;
        if !fetched.ok() {
            return Err(GitRunner::failure("fetch", &fetched));
        }
    }

    fast_forward_branch(&dir, name)
}

/// 单分支快进的实现：非当前分支走 `fetch <remote> <rb>:<lb>`，当前分支走 `merge --ff-only`。
fn fast_forward_branch(repo: &Path, branch: &str) -> Result<SyncOutcome, AppError> {
    let upstream = upstream_of(repo, branch).ok_or_else(|| no_upstream_error(branch))?;
    let behind = count_range(repo, &format!("{branch}..{upstream}")).unwrap_or(0);

    if behind == 0 {
        return Ok(SyncOutcome {
            kind: "updateBranch".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: format!("{branch} 已经是最新的"),
            upstream_created: false,
            rewritten_refs: Vec::new(),
        });
    }

    let current = current_branch(repo).unwrap_or_default();
    let is_current = branch == current;
    let out = if is_current {
        // 当前分支不能用 fetch 的 refspec 形式（git 拒绝 fetch 到已检出分支）
        GitRunner::run_write(repo, &["merge", "--ff-only", upstream.as_str()], None, NETWORK_TIMEOUT)?
    } else {
        let (remote, remote_branch) = split_upstream_with(&remotes(repo), &upstream)
            .ok_or_else(|| no_upstream_error(branch))?;
        let refspec = format!("{remote_branch}:{branch}");
        GitRunner::run_write(repo, &["fetch", remote.as_str(), refspec.as_str()], None, NETWORK_TIMEOUT)?
    };

    if !out.ok() {
        // 动作名必须跟着**真正跑的那条命令**走：当前分支跑的是 `merge --ff-only`，
        // 一律写 "fetch" 会让「查看详细输出」里出现一行没执行过的命令
        // （本地已分叉时正好走这条路，用户看到 `git fetch` + 一句 merge 的报错）。
        let action = if is_current { "merge --ff-only" } else { "fetch" };
        return Err(GitRunner::failure(action, &out));
    }

    let after_behind = count_range(repo, &format!("{branch}..{upstream}")).unwrap_or(0);
    let advanced = behind.saturating_sub(after_behind);

    Ok(SyncOutcome {
        kind: "updateBranch".to_string(),
        updated_count: u32::from(advanced > 0),
        commit_count: advanced,
        message: format!("{branch} 已快进 {advanced} 个提交"),
        upstream_created: false,
        rewritten_refs: Vec::new(),
    })
}

/* ------------------------------- 全部更新 ------------------------------- */

/// X-01：某个本地分支是否应该被「更新其他分支」快进。
///
/// 三条都不满足才更新：
/// 1. **当前分支不更新**（它的更新语义是「拉取」，`git pull --ff-only`；
///    否则用户点一次按钮，当前分支的 `↓N` 会莫名其妙清零）；
/// 2. 没有上游的分支不更新（无从快进）；
/// 3. 没有落后提交的分支不需要更新。
///
/// 抽成纯函数是为了单测（不起 git）。
pub fn should_update(entry: &crate::models::Branch) -> bool {
    !entry.is_current && entry.upstream.is_some() && entry.behind > 0
}

/// 先 `fetch --all --prune`，再对所有「有 upstream 且落后」的本地分支逐个快进（AC-9）。
///
/// X-01：**当前分支跳过**，进 `skipped` 并给出「当前分支请用「拉取」」的说明，
/// 但**不计入** `updated_count` / `commit_count`，也不动当前分支的 `behind`。
pub fn update_all_branches(repo: &str) -> Result<UpdateAllReport, AppError> {
    let dir = repo_dir(repo)?;
    require_remote(&dir)?;

    let fetch_out = GitRunner::run_write(&dir, &["fetch", "--all", "--prune"], None, NETWORK_TIMEOUT)?;
    if !fetch_out.ok() {
        return Err(GitRunner::failure("fetch", &fetch_out));
    }

    let set = refs::get_refs(repo)?;
    let mut branches: Vec<BranchUpdate> = Vec::new();
    let mut updated_count = 0u32;
    let mut commit_count = 0u32;
    let mut skipped = 0u32;

    for entry in &set.local {
        // X-01：当前分支不走这里（当前分支的更新语义是「拉取」pull --ff-only）
        if entry.is_current {
            skipped += 1;
            branches.push(BranchUpdate {
                name: entry.name.clone(),
                kind: "skipped".to_string(),
                commit_count: 0,
                detail: Some("当前分支请用「拉取」".to_string()),
            });
            continue;
        }
        // P3：判定统一走 `should_update`（不再在本函数里重复写条件），
        // 这样它的单测才真的兜住 X-01 的三条规则。
        if !should_update(entry) {
            if entry.upstream.is_none() {
                skipped += 1;
                branches.push(BranchUpdate {
                    name: entry.name.clone(),
                    kind: "skipped".to_string(),
                    commit_count: 0,
                    detail: Some("没有上游分支".to_string()),
                });
            } else {
                branches.push(BranchUpdate {
                    name: entry.name.clone(),
                    kind: "upToDate".to_string(),
                    commit_count: 0,
                    detail: None,
                });
            }
            continue;
        }
        match fast_forward_branch(&dir, &entry.name) {
            Ok(outcome) => {
                updated_count += 1;
                commit_count += outcome.commit_count;
                branches.push(BranchUpdate {
                    name: entry.name.clone(),
                    kind: "updated".to_string(),
                    commit_count: outcome.commit_count,
                    detail: Some(outcome.message),
                });
            }
            Err(e) => {
                branches.push(BranchUpdate {
                    name: entry.name.clone(),
                    kind: "failed".to_string(),
                    commit_count: 0,
                    detail: Some(e.message),
                });
            }
        }
    }

    // 汇总文案由前端用 updatedCount / commitCount 组装（AC-9 的 toast 文案），
    // 这里只把逐分支结果如实带回。
    Ok(UpdateAllReport {
        branches,
        updated_count,
        commit_count,
        skipped,
    })
}

/* ------------------------------ 强制更新 ------------------------------ */

/// 完整 hash 的 `rev-parse`（失败返回空串）。
fn rev_full(repo: &Path, rev: &str) -> String {
    match GitRunner::run(repo, &["rev-parse", "--verify", rev], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().to_string(),
        _ => String::new(),
    }
}

/// 统计 `git status --porcelain` 里的三类文件数：`(staged, dirty, untracked)`。
///
/// 口径（porcelain v1 的 `XY` 两列）：
/// - `??` → 未跟踪；
/// - `X`（索引列）非空格且非 `?` → 暂存区里有改动；
/// - `Y`（工作区列）非空格 → 已跟踪文件有未暂存改动。
///
/// 同一个文件可以同时计入 `staged` 与 `dirty`（先 `add` 再改），这是**对的**：
/// 强制更新会把这两部分一起丢掉，分开报数才能让用户看清自己会失去什么。
fn status_counts(repo: &Path) -> Result<(u32, u32, u32), AppError> {
    let out = GitRunner::run(repo, &["status", "--porcelain"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("status", &out));
    }
    let mut staged = 0u32;
    let mut dirty = 0u32;
    let mut untracked = 0u32;
    for line in out.stdout.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let bytes = line.as_bytes();
        let index = bytes.first().copied().unwrap_or(b' ');
        let worktree = bytes.get(1).copied().unwrap_or(b' ');
        if index == b'?' {
            untracked = untracked.saturating_add(1);
            continue;
        }
        if index != b' ' {
            staged = staged.saturating_add(1);
        }
        if worktree != b' ' {
            dirty = dirty.saturating_add(1);
        }
    }
    Ok((staged, dirty, untracked))
}

/// 「强制更新」的第一步：`fetch` 之后算清楚**会丢掉什么**（只读语义）。
///
/// 为什么要单独一步而不是直接干：`git reset --hard @{u}` 是不可恢复的操作，
/// 弹窗上必须写清「丢几个本地提交、几个未提交文件」。这些数字只有 `fetch` 之后
/// 才是准的（`@{u}` 不刷新就还是过时的 ref），所以这里必须真的打一次网络。
///
/// 拿写锁用 `BusyKind::Fetch`（而不是 `HistoryOp`）：这一步在用户眼里就是「获取」，
/// 弹窗还开着、什么都还没改，用「获取中…」比「处理中…」更贴切。
pub fn prepare_force_update(repo: &str) -> Result<ForceUpdatePlan, AppError> {
    let dir = repo_dir(repo)?;
    let remote = require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    let upstream = upstream_of(&dir, &branch).ok_or_else(|| no_upstream_error(&branch))?;

    let fetched = GitRunner::run_write(&dir, &["fetch", "--all", "--prune"], None, NETWORK_TIMEOUT)?;
    if !fetched.ok() {
        return Err(GitRunner::failure("fetch", &fetched));
    }

    // 上游可能在一个不是 pick_remote 选出来的 remote 上（如 `fork/main`）
    let upstream_remote = split_upstream_with(&remotes(&dir), &upstream)
        .map(|(name, _)| name)
        .unwrap_or(remote);

    let discard_commits = count_range(&dir, "@{u}..HEAD").unwrap_or(0);
    let behind_commits = count_range(&dir, "HEAD..@{u}").unwrap_or(0);
    let (staged_files, dirty_files, untracked_files) = status_counts(&dir)?;

    Ok(ForceUpdatePlan {
        branch,
        upstream,
        remote: upstream_remote,
        local_head: head_full(&dir).unwrap_or_default(),
        upstream_head: rev_full(&dir, "@{u}"),
        discard_commits,
        behind_commits,
        dirty_files,
        staged_files,
        untracked_files,
    })
}

/// 「强制更新」的第二步：`git reset --hard @{u}`（**不 clean**）。
///
/// 为什么内部**再 fetch 一次**：用户可能在弹窗上停留了一会儿（或者在
/// `prepare` 之后自己点了「获取」），`@{u}` 已经变了；以弹窗里那串旧数字为准
/// 去重置，会把用户看不见的东西丢掉。多打一次网络换「丢的一定是刚才给他看的」，
/// 这笔交易划算。
///
/// 为什么**不** `git clean`：未跟踪文件是用户的东西（草稿、构建产物），
/// 弹窗上也写了「未跟踪文件不会被删除」，两处必须一致。
pub fn force_update(repo: &str) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    require_remote(&dir)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;

    let fetched = GitRunner::run_write(&dir, &["fetch", "--all", "--prune"], None, NETWORK_TIMEOUT)?;
    if !fetched.ok() {
        return Err(GitRunner::failure("fetch", &fetched));
    }
    // fetch 之后再校验一次：上游被删掉时这里要明确报错，而不是让 reset 抛一句看不懂的英文
    let upstream = upstream_of(&dir, &branch).ok_or_else(|| no_upstream_error(&branch))?;
    let behind = count_range(&dir, "HEAD..@{u}").unwrap_or(0);

    let reset = GitRunner::run_write(&dir, &["reset", "--hard", "@{u}"], None, NETWORK_TIMEOUT)?;
    if !reset.ok() {
        return Err(GitRunner::failure("reset", &reset));
    }

    Ok(SyncOutcome {
        kind: "forceUpdate".to_string(),
        updated_count: u32::from(behind > 0),
        commit_count: behind,
        message: format!("已对齐到 {upstream}"),
        upstream_created: false,
        rewritten_refs: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn picks_origin_when_present() {
        let list = names(&["upstream", "origin"]);
        assert_eq!(pick_remote(&list).as_deref(), Some("origin"));
        assert_eq!(pick_remote(&names(&["fork"])).as_deref(), Some("fork"));
        assert!(pick_remote(&[]).is_none());
    }

    /// X-01：当前分支必须被跳过（否则点一次「更新其他分支」会把当前分支的 ↓N 清零）。
    #[test]
    fn update_all_skips_current_branch() {
        let branch = |current: bool, upstream: Option<&str>, behind: u32| crate::models::Branch {
            name: if current { "main".to_string() } else { "feature/x".to_string() },
            is_remote: false,
            commit_hash: "abc1234".to_string(),
            upstream: upstream.map(str::to_string),
            ahead: 0,
            behind,
            is_current: current,
        };

        // 当前分支即使落后也不更新
        assert!(!should_update(&branch(true, Some("origin/main"), 3)));
        // 非当前分支、有上游、落后 → 更新
        assert!(should_update(&branch(false, Some("origin/feature/x"), 2)));
        // 非当前分支但没有上游 → 不更新
        assert!(!should_update(&branch(false, None, 2)));
        // 非当前分支但没有落后 → 不需要更新
        assert!(!should_update(&branch(false, Some("origin/feature/x"), 0)));
    }

    #[test]
    fn splits_upstream_by_known_remote() {        let list = names(&["origin"]);
        assert_eq!(
            split_upstream_with(&list, "origin/feature/x"),
            Some(("origin".to_string(), "feature/x".to_string()))
        );
        assert_eq!(
            split_upstream_with(&list, "origin/main"),
            Some(("origin".to_string(), "main".to_string()))
        );
        assert_eq!(split_upstream_with(&list, "unknown/main"), None);
        assert_eq!(split_upstream_with(&list, "origin/"), None);
    }

    #[test]
    fn longest_remote_name_wins() {
        let list = names(&["ori", "origin"]);
        assert_eq!(
            split_upstream_with(&list, "origin/main"),
            Some(("origin".to_string(), "main".to_string()))
        );
    }

    #[test]
    fn missing_repo_dir_is_path_missing() {
        let err = fetch("D:/definitely/not/a/repo").expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    #[test]
    fn no_remote_is_reported_for_empty_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let status = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(repo)
            .status()
            .expect("spawn git");
        assert!(status.success());
        let path = dir.path().to_string_lossy().to_string();
        let err = fetch(&path).expect_err("无 remote 应失败");
        assert_eq!(err.code, ErrCode::NoRemote);
    }

    /// `push_all`：当前分支的提交 + 全部标签都上去，**其他分支一个都不碰**。
    ///
    /// 这条替代了原先 `tag.rs` 里那两个 `push_tags` 用例 —— 语义并进「推送所有」后，
    /// 「只推标签」这个动作不存在了，但「不推其他分支」这条边界必须继续钉住。
    #[test]
    fn push_all_pushes_current_branch_and_tags_only() {
        use std::process::Command;

        let ran = |dir: &std::path::Path, args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output
        };

        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        ran(
            remote_dir.path(),
            &["init", "-q", "--bare", bare.to_str().expect("utf8")],
        );

        let work = tempfile::tempdir().expect("tempdir");
        let repo = work.path().to_string_lossy().to_string();
        ran(work.path(), &["init", "-q", "-b", "main"]);
        ran(work.path(), &["config", "user.email", "t@example.com"]);
        ran(work.path(), &["config", "user.name", "t"]);
        std::fs::write(work.path().join("a.txt"), "one").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "first"]);
        ran(
            work.path(),
            &["remote", "add", "origin", bare.to_str().expect("utf8")],
        );
        // 只存在本地、**不该**被推上去的分支
        ran(work.path(), &["branch", "wip"]);

        ran(work.path(), &["tag", "v1"]);
        std::fs::write(work.path().join("a.txt"), "two").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "second"]);
        ran(work.path(), &["tag", "v2"]);

        let outcome = push_all(&repo).expect("推送所有应成功");
        assert_eq!(outcome.kind, "pushAll");
        assert!(outcome.upstream_created, "首次推送要建立 upstream");
        assert_eq!(outcome.commit_count, 2, "{}", outcome.message);
        assert_eq!(outcome.updated_count, 2, "{}", outcome.message);
        assert_eq!(outcome.message, "已推送 2 个提交、2 个标签");

        let listed = ran(remote_dir.path(), &["ls-remote", bare.to_str().expect("utf8")]);
        let text = String::from_utf8_lossy(&listed.stdout);
        assert!(text.contains("refs/heads/main"), "{text}");
        assert!(text.contains("refs/tags/v1"), "{text}");
        assert!(text.contains("refs/tags/v2"), "{text}");
        // 核心边界：本地分支 wip 不能被带上
        assert!(!text.contains("refs/heads/wip"), "不该推其他分支：{text}");
    }

    /// 「一键推送」撞上远端已有的同名标签（同提交、仅对象不同）时，必须回
    /// `TagExistsSameCommit`（前端给「覆盖远端标签」），**不能**报成
    /// `NonFastForward` 骗用户去「先拉取」。
    #[test]
    fn push_all_reports_rebuilt_tag_as_same_commit_conflict() {
        use std::process::Command;

        let ran = |dir: &std::path::Path, args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output
        };
        let tag_with_date = |repo: &std::path::Path, date: &str| {
            let output = Command::new("git")
                .args(["tag", "-a", "v0.2.1", "-m", "v0.2.1 标签"])
                .env("GIT_COMMITTER_DATE", date)
                .current_dir(repo)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "打标签失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };

        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        ran(
            remote_dir.path(),
            &["init", "-q", "--bare", bare.to_str().expect("utf8")],
        );
        let work = tempfile::tempdir().expect("tempdir");
        let repo = work.path().to_string_lossy().to_string();
        ran(work.path(), &["init", "-q", "-b", "main"]);
        ran(work.path(), &["config", "user.email", "t@example.com"]);
        ran(work.path(), &["config", "user.name", "t"]);
        std::fs::write(work.path().join("a.txt"), "one").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "first"]);
        ran(
            work.path(),
            &["remote", "add", "origin", bare.to_str().expect("utf8")],
        );

        tag_with_date(work.path(), "2026-01-01T00:00:00+0800");
        push_all(&repo).expect("首次一键推送应成功");

        // 删掉同名标签、在同一提交上重打（tagger 时间不同 → 新对象 SHA），分支没有新提交
        ran(work.path(), &["tag", "-d", "v0.2.1"]);
        tag_with_date(work.path(), "2026-01-02T00:00:00+0800");

        let err = push_all(&repo).expect_err("同名标签对象不同应被拒");
        assert_eq!(err.code, ErrCode::TagExistsSameCommit);
        let conflict = err.tag_conflict.expect("应带结构化标签冲突");
        assert_eq!(conflict.tag, "v0.2.1");
        assert!(conflict.same_commit);
        assert_ne!(err.code, ErrCode::NonFastForward);

        // 覆盖远端标签后再一键推送：不再被拒
        crate::tag::override_tag(&repo, "v0.2.1", None).expect("同提交覆盖应成功");
        push_all(&repo).expect("覆盖后一键推送应成功");
    }

    /// 再推一次：没有提交也没有新标签 → 明确回「没有需要推送的内容」，不冒充成功。
    /// 普通推送不能被用户的 `push.default=matching` 带走别的分支。
    ///
    /// 裸 `git push` 在 matching 下会把**所有**同名分支一起推：用户只点了「推送」，
    /// 远端的 feat 也跟着动了。这里造一个「main 领先、feat 也领先」的现场，
    /// 断言只有 main 上去了 —— 命令里必须带显式 refspec。
    #[test]
    fn push_uses_explicit_refspec_and_ignores_push_default() {
        use std::process::Command;

        let ran = |dir: &std::path::Path, args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output
        };
        let rev = |dir: &std::path::Path, spec: &str| {
            let out = ran(dir, &["rev-parse", spec]);
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };

        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        ran(remote_dir.path(), &["init", "-q", "--bare", bare.to_str().expect("utf8")]);
        let bare_s = bare.to_str().expect("utf8").to_string();

        let work = tempfile::tempdir().expect("tempdir");
        let repo = work.path().to_string_lossy().to_string();
        ran(work.path(), &["init", "-q", "-b", "main"]);
        ran(work.path(), &["config", "user.email", "t@example.com"]);
        ran(work.path(), &["config", "user.name", "t"]);
        std::fs::write(work.path().join("a.txt"), "one").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "first"]);
        ran(work.path(), &["remote", "add", "origin", bare_s.as_str()]);
        ran(work.path(), &["push", "-q", "-u", "origin", "main"]);

        // feat：先推到远端，再在本地往前走一步（matching 会想把它一起推）
        ran(work.path(), &["switch", "-q", "-c", "feat"]);
        std::fs::write(work.path().join("b.txt"), "feat-1").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "feat 1"]);
        ran(work.path(), &["push", "-q", "-u", "origin", "feat"]);
        let remote_feat = rev(&bare, "refs/heads/feat");
        std::fs::write(work.path().join("b.txt"), "feat-2").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "feat 2"]);

        // main：也往前走一步
        ran(work.path(), &["switch", "-q", "main"]);
        std::fs::write(work.path().join("a.txt"), "two").expect("write");
        ran(work.path(), &["add", "."]);
        ran(work.path(), &["commit", "-q", "-m", "second"]);
        // 用户自己的配置：matching（裸 push 会把 feat 一起推上去）
        ran(work.path(), &["config", "push.default", "matching"]);

        push(&repo).expect("推送应成功");

        assert_eq!(
            rev(&bare, "refs/heads/main"),
            rev(work.path(), "refs/heads/main"),
            "main 应该被推上去"
        );
        assert_eq!(
            rev(&bare, "refs/heads/feat"),
            remote_feat,
            "feat 不该被这次推送带走（显式 refspec 必须挡住 push.default=matching）"
        );
    }

    #[test]
    fn push_all_reports_nothing_to_push() {
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        let init = |args: &[&str], dir: &std::path::Path| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("spawn git");
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        init(&["init", "-q", "--bare", bare.to_str().expect("utf8")], remote_dir.path());

        let work = tempfile::tempdir().expect("tempdir");
        let repo = work.path().to_string_lossy().to_string();
        init(&["init", "-q", "-b", "main"], work.path());
        init(&["config", "user.email", "t@example.com"], work.path());
        init(&["config", "user.name", "t"], work.path());
        std::fs::write(work.path().join("a.txt"), "one").expect("write");
        init(&["add", "."], work.path());
        init(&["commit", "-q", "-m", "first"], work.path());
        init(
            &["remote", "add", "origin", bare.to_str().expect("utf8")],
            work.path(),
        );

        push_all(&repo).expect("首次推送应成功");
        let again = push_all(&repo).expect("重复推送不应失败");
        assert_eq!(again.commit_count, 0);
        assert_eq!(again.updated_count, 0);
        assert_eq!(again.message, "没有需要推送的内容");
        assert!(!again.upstream_created);
    }

    #[test]
    fn push_all_without_remote_is_reported() {
        let dir = tempfile::tempdir().expect("tempdir");
        let status = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .expect("spawn git");
        assert!(status.success());
        let path = dir.path().to_string_lossy().to_string();
        let err = push_all(&path).expect_err("无 remote 应失败");
        assert_eq!(err.code, ErrCode::NoRemote);
    }

    /// 一次失败结果的最小构造（只关心 stderr，退出码固定非零）。
    fn failed(stderr: &str) -> crate::git_runner::GitOutput {
        crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: stderr.to_string(),
            code: 1,
        }
    }

    /// 变基冲突**不是**普通失败：仓库会停在 rebase 中间态，文案必须给出续做 / 放弃的命令。
    ///
    /// 这是「变基更新」最关键的一条：把它错归成 `GIT_FAILED`，用户看到的会是
    /// 「git 命令执行失败 + 一段英文」，而他真正的下一步是 `git rebase --continue`。
    #[test]
    fn rebase_conflict_is_reported_as_operation_conflict() {
        // git 2.5x 的典型输出：CONFLICT 行 + could not apply
        let err = rebase_failure(&failed(
            "Auto-merging a.txt\n\
             CONFLICT (content): Merge conflict in a.txt\n\
             error: could not apply 1234567... feat: 改一行\n\
             hint: Resolve all conflicts manually, mark them as resolved with",
        ));
        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(err.message.contains("git rebase --continue"), "{}", err.message);
        assert!(err.message.contains("git rebase --abort"), "{}", err.message);
        // stderr 原文要进 detail，供「查看详细输出」展开
        assert!(
            err.detail.as_deref().unwrap_or("").contains("CONFLICT"),
            "detail 应保留 stderr 原文"
        );

        // 只打 `Resolve all conflicts` 这一句时也要认（部分 git 版本不带 CONFLICT 行）
        assert_eq!(
            rebase_failure(&failed("Resolve all conflicts manually, mark them as resolved")).code,
            ErrCode::OperationConflict
        );
    }

    /// 冲突时「是哪个文件」这行在 **stdout**，detail 必须两路都收。
    ///
    /// 实测 git 2.55：`CONFLICT (content): Merge conflict in a.txt` 走 stdout，stderr 里
    /// 只有 `error: could not apply …` 加几行 hint。只收 stderr 的话，用户点开
    /// 「查看详细输出」偏偏看不到该去改哪个文件 —— 而那正是他唯一想知道的事。
    #[test]
    fn rebase_conflict_detail_carries_the_conflicted_file_name() {
        let out = crate::git_runner::GitOutput {
            stdout: "From C:/tmp/remote\n   a122834..86fe45f  main -> origin/main\n\
                     Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\n"
                .to_string(),
            stderr: "error: could not apply ce96692... feat: 本地改同一行\n\
                     hint: Resolve all conflicts manually"
                .to_string(),
            code: 1,
        };
        let err = rebase_failure(&out);
        assert_eq!(err.code, ErrCode::OperationConflict);
        let detail = err.detail.as_deref().unwrap_or("");
        assert!(detail.contains("a.txt"), "detail 要包含冲突文件名：{detail}");
        assert!(detail.contains("could not apply"), "detail 也要保留 stderr：{detail}");

        // stdout 为空时不能留下多余的空行（首尾已 trim，空串直接不写）
        let only_stderr = crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: "error: could not apply ce96692... x".to_string(),
            code: 1,
        };
        let no_stdout = rebase_failure(&only_stderr);
        assert_eq!(no_stdout.detail.as_deref(), Some("error: could not apply ce96692... x"));
    }

    /// 工作区不干净被 git 拒绝 ≠ 冲突：仓库没被改动过，回 `WORKTREE_DIRTY` 让前端说「先提交或贮藏」。
    #[test]
    fn rebase_refused_by_dirty_worktree_is_not_a_conflict() {
        let err = rebase_failure(&failed(
            "error: cannot pull with rebase: You have unstaged changes.\n\nerror: Please commit or stash them.",
        ));
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        assert!(err.message.contains("先提交或贮藏"), "{}", err.message);
    }

    /// 本地未跟踪文件与远端新增的同名文件撞车 → 必须点名是哪个文件，不能只说「执行失败」。
    ///
    /// 这段 stderr 是 git 2.55 的真实输出（`cat -A` 里路径前面是 `^I`，即一个 tab）。
    /// 这条路径是「预检放行未跟踪文件」之后暴露出来的：以前前端整片拦下未跟踪文件，
    /// 用户根本走不到这里，所以现在必须由我们把话说清楚。
    #[test]
    fn rebase_untracked_file_overwritten_by_merge_names_the_file() {
        let err = rebase_failure(&failed(
            "From C:/tmp/remote\n   a4e665f..65ddbdb  main       -> origin/main\n\
             error: The following untracked working tree files would be overwritten by merge:\n\
             \tb.txt\n\
             Please move or remove them before you merge.\n\
             Aborting\n",
        ));

        assert_eq!(err.code, ErrCode::WorktreeDirty, "是工作区挡路，不是 git 出错");
        assert!(err.message.contains("b.txt"), "必须点名挡路的文件：{}", err.message);
        assert!(
            err.message.contains("移走或改名"),
            "要给出下一步动作：{}",
            err.message
        );
        // 关键：不能再是那句什么信息都没有的兜底文案
        assert_ne!(err.message, "git 命令执行失败", "不许落到笼统失败");
        assert!(!err.message.contains("git 命令执行失败"), "{}", err.message);
        // 原文仍要进 detail（含 git 那句建议）
        let detail = err.detail.as_deref().unwrap_or("");
        assert!(detail.contains("would be overwritten by merge"), "{detail}");
    }

    /// 多个文件时全部列出（真实输出里每行一个路径，tab 缩进）。
    #[test]
    fn rebase_untracked_collision_lists_every_file() {
        let err = rebase_failure(&failed(
            "error: The following untracked working tree files would be overwritten by merge:\n\
             \tb.txt\n\
             \tc.txt\n\
             \tsub/s.txt\n\
             Please move or remove them before you merge.\n\
             Aborting\n",
        ));
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        for name in ["b.txt", "c.txt", "sub/s.txt"] {
            assert!(err.message.contains(name), "少了 {name}：{}", err.message);
        }
        // 清单之后那句建议不能被当成文件名收进来
        assert!(!err.message.contains("Please move"), "{}", err.message);
    }

    /// 抠不出文件名时也要有一句能读的话（不能因为解析不到就退回兜底）。
    #[test]
    fn rebase_untracked_collision_without_file_list_still_reads() {
        // 只有标题行、没有缩进路径（极端情况：输出被截断）
        let err = rebase_failure(&failed(
            "error: The following untracked working tree files would be overwritten by merge:",
        ));
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        assert!(err.message.contains("未跟踪文件"), "{}", err.message);
        assert!(err.message.contains("移走或改名"), "{}", err.message);
    }

    /// 其余失败仍按 stderr 分类兜底（不能因为新加了两条特判就把分类整体改写）。
    #[test]
    fn other_rebase_failures_fall_back_to_stderr_classification() {
        assert_eq!(
            rebase_failure(&failed("fatal: could not read Username for 'https://x': terminal prompts disabled")).code,
            ErrCode::AuthRequired
        );
        assert_eq!(rebase_failure(&failed("fatal: 未知错误")).code, ErrCode::GitFailed);
    }

    /**
     * 上次变基没收尾时，再点「变基更新」不能回「detached HEAD」。
     *
     * 变基中间态 HEAD 确实是游离的，但对用户来说「我还在变基里」，正确的下一步是
     * `git rebase --continue` / `--abort`，而不是「你不在任何分支上」这种让人以为
     * 仓库坏了的说法。
     *
     * 用例造的是一个**真正停在变基中间态**的仓库（不是伪造标志文件）：两边改同一行、
     * 真跑一次会失败的 `git pull --rebase`，然后再调 `pull_rebase`。
     */
    #[test]
    fn pull_rebase_in_progress_is_reported_as_unfinished_not_detached() {
        use std::process::Command;

        let git = |dir: &std::path::Path, args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("spawn git");
            output
        };
        let ok = |dir: &std::path::Path, args: &[&str]| {
            let output = git(dir, args);
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output
        };
        let setup = |dir: &std::path::Path| {
            ok(dir, &["config", "user.email", "t@example.com"]);
            ok(dir, &["config", "user.name", "t"]);
        };

        // 远端（空仓库，HEAD 指向 main，否则 clone 下来什么都没检出）
        let remote_dir = tempfile::tempdir().expect("tempdir");
        let bare = remote_dir.path().join("remote.git");
        ok(
            remote_dir.path(),
            &["init", "-q", "--bare", "-b", "main", bare.to_str().expect("utf8")],
        );

        // A：被测仓库；先把基线推上去
        let work = tempfile::tempdir().expect("tempdir");
        let repo_dir = work.path().join("repo");
        ok(
            work.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), repo_dir.to_str().expect("utf8")],
        );
        setup(&repo_dir);
        std::fs::write(repo_dir.join("a.txt"), "base\n").expect("write");
        ok(&repo_dir, &["add", "."]);
        ok(&repo_dir, &["commit", "-q", "-m", "base"]);
        ok(&repo_dir, &["push", "-q", "-u", "origin", "main"]);

        // B：同事改同一行并推上去
        let other_dir = work.path().join("other");
        ok(
            work.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), other_dir.to_str().expect("utf8")],
        );
        setup(&other_dir);
        std::fs::write(other_dir.join("a.txt"), "from-remote\n").expect("write");
        ok(&other_dir, &["add", "."]);
        ok(&other_dir, &["commit", "-q", "-m", "remote change"]);
        ok(&other_dir, &["push", "-q", "origin", "main"]);

        // A 本地也改同一行 → `git pull --rebase` 必然冲突，仓库停在中间态
        std::fs::write(repo_dir.join("a.txt"), "from-local\n").expect("write");
        ok(&repo_dir, &["add", "."]);
        ok(&repo_dir, &["commit", "-q", "-m", "local change"]);
        let conflicted = git(&repo_dir, &["pull", "--rebase"]);
        assert!(!conflicted.status.success(), "这个场景必须真的冲突（否则用例没造出中间态）");

        // 前提确认：中间态下 HEAD 确实不在任何分支上 —— 旧代码正是在这里报 detached
        // （`symbolic-ref -q` 在游离 HEAD 上就是 exit 1，所以这里不能用「必须成功」的助手）
        let head = git(&repo_dir, &["symbolic-ref", "--short", "-q", "HEAD"]);
        assert!(!head.status.success(), "变基中间态的 HEAD 应是游离的：{head:?}");

        let err = pull_rebase(repo_dir.to_str().expect("utf8")).expect_err("中间态应直接拒绝");
        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(
            err.message.contains("上一次变基还没收尾"),
            "要说清是变基没收尾：{}",
            err.message
        );
        assert!(err.message.contains("git rebase --continue"), "{}", err.message);
        assert!(err.message.contains("git rebase --abort"), "{}", err.message);
        // 关键：不能让「detached HEAD」这句话盖住真实原因
        assert!(
            !err.message.contains("detached"),
            "不该回 detached HEAD：{}",
            err.message
        );
    }

    /// v0.3.3：工作区挡住时必须是 `WORKTREE_DIRTY` + 文件清单。
    ///
    /// 这个码决定了前端会不会弹出「贮藏并更新」的决策框 —— 归错码（掉到
    /// `GIT_FAILED`）不会报错，只会让弹窗永远不出现，属于「测试不写就发现不了」
    /// 的那一类退化。
    #[test]
    fn pull_failure_marks_worktree_dirty_and_lists_files() {
        let out = crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: "error: Your local changes to the following files would be overwritten by merge:\n\ta.txt\n\tsrc/b.ts\nPlease commit your changes or stash them before you merge.\nAborting\n".to_string(),
            code: 1,
        };
        let err = pull_failure(&out);
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        assert!(err.message.contains("2 个文件"), "{}", err.message);
        assert_eq!(err.detail.as_deref(), Some("a.txt\nsrc/b.ts"), "detail 是逐行的文件清单");
    }

    /// 未跟踪文件挡路走的是另一句话（`untracked working tree files`），同样要认出来。
    #[test]
    fn pull_failure_handles_untracked_collision() {
        let out = crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: "error: The following untracked working tree files would be overwritten by merge:\n\tdraft.md\nPlease move or remove them before you merge.\nAborting\n".to_string(),
            code: 1,
        };
        let err = pull_failure(&out);
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        assert_eq!(err.detail.as_deref(), Some("draft.md"));
    }

    /// 与工作区无关的失败不能被误判成脏工作区，否则前端会弹一个「贮藏并更新」，
    /// 而这个按钮解决不了任何问题。
    ///
    /// v1.2.x：这条从 `GitFailed` 改判 `Network` —— 「解析不了域名」不是 git 用法问题，
    /// 是网络问题。前端对这两类的提示完全不同（前者「展开看原文」，后者
    /// 「不是账号密码的问题，检查网络或代理」），私有仓库克隆失败时尤其容易混淆。
    #[test]
    fn pull_failure_classifies_dns_failure_as_network() {
        let out = crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host: example.com\n".to_string(),
            code: 128,
        };
        let err = pull_failure(&out);
        assert_eq!(err.code, ErrCode::Network);
        // 原文进 detail（前端「查看详细输出」用），只是不再决定错误码
        assert!(err.detail.unwrap_or_default().contains("Could not resolve host"));
    }

    /// rebase 路径的脏检查也不能掉进「命令执行失败」。
    ///
    /// 命令里已经带了 `--no-rebase`，但老版本 git / 别的配置组合仍可能走到这条路上；
    /// 报错里没有文件名，所以 `detail` 为空，由前端从工作区状态补。
    #[test]
    fn pull_failure_recognizes_rebase_dirty_check() {
        let out = crate::git_runner::GitOutput {
            stdout: String::new(),
            stderr: "error: cannot pull with rebase: You have unstaged changes.\nerror: Please commit or stash them.\n".to_string(),
            code: 1,
        };
        let err = pull_failure(&out);
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        assert_eq!(err.detail, None, "这类报错不带文件名");
    }

    /* ------------------------- 真实仓库：两个容易被算错的场景 ------------------------- */

    fn sh(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        std::process::Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("spawn git")
    }

    fn sh_ok(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        let output = sh(dir, args);
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    /// 造一个「远端已经有一条提交」的 bare 仓库，返回 (临时目录守卫, bare 路径)。
    ///
    /// 守卫必须跟着返回值走：`tempfile::TempDir` 一旦被 drop，目录立刻就没了。
    fn bare_with_one_commit() -> (tempfile::TempDir, std::path::PathBuf) {
        let root = tempfile::tempdir().expect("tempdir");
        let bare = root.path().join("remote.git");
        sh_ok(
            root.path(),
            &["init", "-q", "--bare", "-b", "main", bare.to_str().expect("utf8")],
        );
        let seed = root.path().join("seed");
        sh_ok(
            root.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), seed.to_str().expect("utf8")],
        );
        sh_ok(&seed, &["config", "user.email", "t@example.com"]);
        sh_ok(&seed, &["config", "user.name", "t"]);
        std::fs::write(seed.join("a.txt"), "base\n").expect("write");
        sh_ok(&seed, &["add", "."]);
        sh_ok(&seed, &["commit", "-q", "-m", "base"]);
        sh_ok(&seed, &["push", "-q", "-u", "origin", "main"]);
        (root, bare)
    }

    /// v0.3.3：本地分支还没有任何提交时的首次拉取，必须报出拉了几个提交。
    ///
    /// 旧写法在 `before == None` 时落到 `_ => 0`，于是整条历史被拉下来、界面却说
    /// 「已经是最新的（origin/main）」—— 用户会以为拉取没生效，反复点同一个按钮。
    #[test]
    fn pull_into_unborn_branch_counts_the_whole_history() {
        let (_guard, bare) = bare_with_one_commit();
        let work = tempfile::tempdir().expect("tempdir");
        let repo_dir = work.path().join("repo");
        std::fs::create_dir_all(&repo_dir).expect("mkdir");
        sh_ok(&repo_dir, &["init", "-q", "-b", "main"]);
        sh_ok(&repo_dir, &["remote", "add", "origin", bare.to_str().expect("utf8")]);
        sh_ok(&repo_dir, &["fetch", "-q", "origin"]);
        // 手工建立跟踪关系：unborn 分支上 `push -u` 做不了，但配置可以先写
        sh_ok(&repo_dir, &["config", "branch.main.remote", "origin"]);
        sh_ok(&repo_dir, &["config", "branch.main.merge", "refs/heads/main"]);

        let outcome =
            pull_ff_only(repo_dir.to_str().expect("utf8")).expect("unborn 分支应当能快进");
        assert_eq!(outcome.commit_count, 1, "整条历史都是这次拉下来的");
        assert!(
            outcome.message.contains("已拉取 1 个提交"),
            "不能说成「已经是最新的」：{}",
            outcome.message
        );
    }

    /// v0.3.3：远端分支被删之后，不能说成「分支还没有上游分支」。
    ///
    /// 两种情况的下一步完全不同：前者要重建（推上去）或换分支，后者才需要 `push -u`。
    /// 判据是 `branch.<x>.remote` 配置还在不在 —— 配置在、`@{u}` 却解析不到，就是远端没了。
    #[test]
    fn pull_distinguishes_remote_branch_gone_from_no_upstream() {
        let (_guard, bare) = bare_with_one_commit();
        let work = tempfile::tempdir().expect("tempdir");
        let repo_dir = work.path().join("repo");
        sh_ok(
            work.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), repo_dir.to_str().expect("utf8")],
        );
        sh_ok(&repo_dir, &["config", "user.email", "t@example.com"]);
        sh_ok(&repo_dir, &["config", "user.name", "t"]);
        // 删掉远端那条分支，并把本地的远端跟踪引用也清掉（模拟别人在服务端删了分支）。
        // bare 仓库默认拒删「当前分支」（HEAD 指向 main），先把这个保护关掉。
        sh_ok(&bare, &["config", "receive.denyDeleteCurrent", "ignore"]);
        sh_ok(&repo_dir, &["push", "-q", "origin", "--delete", "main"]);
        sh_ok(&repo_dir, &["fetch", "-q", "--prune", "origin"]);

        let err = pull_ff_only(repo_dir.to_str().expect("utf8")).expect_err("远端分支已删");
        assert_eq!(err.code, ErrCode::NoUpstream);
        assert!(
            err.message.contains("远端分支已经不在了"),
            "不能说成「还没有上游分支」：{}",
            err.message
        );
    }

    /// v0.3.3：远端被 force push 改写历史时要**报出来**。
    ///
    /// 这是唯一一种「界面完全看不出问题」的坏情况：本地表现为「领先远端」，
    /// `pull --ff-only` 返回 `Already up to date`，但别人被抹掉的提交永远拿不到了。
    ///
    /// 构造要点（顺序不能乱）：
    /// 1. B 先 fetch 过，`origin/main` 停在 commit2；
    /// 2. A 把远端改写成 commit2'（force push），commit2 不再是新历史的祖先；
    /// 3. B 的**本地** main 还停在 commit1 —— 这样这次 pull 能快进成功，走到检测那一步。
    ///
    /// 若 B 本地已经跟到 commit2，pull 会以「已分叉」失败，根本走不到改写检测。
    #[test]
    fn pull_detects_force_pushed_remote_history() {
        let (_guard, bare) = bare_with_one_commit();
        let bare_str = bare.to_str().expect("utf8").to_string();

        // B：先 clone（main = commit1），后面只 fetch、不合并
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(
            work.path(),
            &["clone", "-q", &bare_str, mine.to_str().expect("utf8")],
        );
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);

        // A：另一个 clone，推一条正常提交（远端 = commit2）
        let theirs = work.path().join("theirs");
        sh_ok(
            work.path(),
            &["clone", "-q", &bare_str, theirs.to_str().expect("utf8")],
        );
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("b.txt"), "one\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "colleague"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        // B 只取回引用，本地 main 仍停在 commit1
        sh_ok(&mine, &["fetch", "-q", "origin"]);

        // A 把那条提交抹掉，换成另一条同名的提交，强推上去
        sh_ok(&theirs, &["reset", "-q", "--hard", "HEAD~1"]);
        std::fs::write(theirs.join("b.txt"), "rewritten\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "colleague"]);
        sh_ok(&theirs, &["push", "-q", "--force", "origin", "main"]);

        let outcome = pull_ff_only(mine.to_str().expect("utf8")).expect("本地可快进到新历史");
        assert_eq!(
            outcome.rewritten_refs,
            vec!["origin/main".to_string()],
            "force push 改写必须被报出来：{outcome:?}"
        );
    }

    /// 正常前进不能被误报成「改写」—— 这条是上一条的反面，防止判据写成「只要变了就报」。
    #[test]
    fn pull_does_not_flag_normal_fast_forward_as_rewrite() {
        let (_guard, bare) = bare_with_one_commit();
        let bare_str = bare.to_str().expect("utf8").to_string();
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(work.path(), &["clone", "-q", &bare_str, mine.to_str().expect("utf8")]);
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);

        let theirs = work.path().join("theirs");
        sh_ok(work.path(), &["clone", "-q", &bare_str, theirs.to_str().expect("utf8")]);
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("b.txt"), "one\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "next"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        let outcome = pull_ff_only(mine.to_str().expect("utf8")).expect("正常快进");
        assert!(outcome.rewritten_refs.is_empty(), "正常前进不该报警：{outcome:?}");
        assert_eq!(outcome.commit_count, 1);
    }

    /// v0.3.3：`pull.rebase = true` 不能劫持「拉取」按钮的语义。
    ///
    /// 不加 `--no-rebase` 时，`git pull --ff-only` 会走 rebase 分支：`--ff-only` 失效，
    /// 而且先做「工作区必须干净」检查 —— 主按钮于是报出
    /// `cannot pull with rebase: You have unstaged changes`，和这个按钮承诺的
    /// 「只快进、不动工作区」完全对不上。这条用例把「脏工作区也能正常快进」钉住。
    #[test]
    fn pull_ignores_pull_rebase_config() {
        let (_guard, bare) = bare_with_one_commit();
        let bare_str = bare.to_str().expect("utf8").to_string();
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(
            work.path(),
            &["clone", "-q", &bare_str, mine.to_str().expect("utf8")],
        );
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);
        // 模拟很多人装机第一件事就设的全局配置
        sh_ok(&mine, &["config", "pull.rebase", "true"]);

        // 远端前进，改的是另一个文件（与本地改动不冲突）
        let theirs = work.path().join("theirs");
        sh_ok(
            work.path(),
            &["clone", "-q", &bare_str, theirs.to_str().expect("utf8")],
        );
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("c.txt"), "remote\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "remote"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        // 本地有未暂存改动
        std::fs::write(mine.join("a.txt"), "local edit\n").expect("write");

        let outcome = pull_ff_only(mine.to_str().expect("utf8"))
            .expect("显式 --no-rebase 不该被 pull.rebase 配置劫持");
        assert_eq!(outcome.commit_count, 1, "远端那条提交要被快进下来");
        // 快进不碰工作区：本地改动原样留着
        assert_eq!(
            std::fs::read_to_string(mine.join("a.txt")).expect("read"),
            "local edit\n"
        );
    }

    /* --------------------------- 合并更新：真分叉的两种解法 --------------------------- */

    /// 造一个「本地和远端各有一条对方没有的提交」的仓库。
    ///
    /// 两边改的是**不同文件**（远端 `b.txt`、本地 `c.txt`），所以 `pull --no-rebase`
    /// 能干净合并 —— 要造冲突的用例自己再让两边改同一个文件。
    /// 两个 `TempDir` 都要跟着返回值走：少一个，路径立刻失效。
    fn diverged_repo() -> (
        tempfile::TempDir,
        tempfile::TempDir,
        std::path::PathBuf,
        std::path::PathBuf,
    ) {
        let (guard, bare) = bare_with_one_commit();
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(
            work.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), mine.to_str().expect("utf8")],
        );
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);

        // 远端（同事）：新增 b.txt
        let theirs = work.path().join("theirs");
        sh_ok(
            work.path(),
            &["clone", "-q", bare.to_str().expect("utf8"), theirs.to_str().expect("utf8")],
        );
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("b.txt"), "remote\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "remote"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        // 本地：新增 c.txt（与远端动的不是同一个文件）
        std::fs::write(mine.join("c.txt"), "local\n").expect("write");
        sh_ok(&mine, &["add", "."]);
        sh_ok(&mine, &["commit", "-q", "-m", "local"]);

        (guard, work, bare, mine)
    }

    /// 真分叉 → 合并出一条合并提交，而且**只数远端带回来的提交**。
    ///
    /// 计数是这条用例的重点：`before..HEAD` 会把合并提交自己也数进去（永远多一个），
    /// 所以实现改用 `before..HEAD^2`。另外顺带钉住「本地 hash 不变」——
    /// 这正是用户选合并而不是变基的理由。
    #[test]
    fn pull_merge_creates_merge_commit_without_rewriting_local_commits() {
        let (_bare_guard, _work_guard, _bare, mine) = diverged_repo();
        let repo = mine.to_str().expect("utf8").to_string();
        let local_before = String::from_utf8_lossy(&sh_ok(&mine, &["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();

        let outcome = pull_merge(&repo).expect("干净分叉应当能合并");

        assert_eq!(outcome.kind, "pull");
        assert_eq!(outcome.updated_count, 1, "HEAD 动过");
        assert_eq!(
            outcome.commit_count, 1,
            "只数远端带回来的那一条，合并提交不算：{}",
            outcome.message
        );
        assert!(
            outcome.message.contains("生成了一条合并提交"),
            "文案要说清多了一条合并记录：{}",
            outcome.message
        );

        // HEAD 是一条两父提交；第一父提交就是合并前的本地尖端（hash 没变）
        let parents = sh_ok(&mine, &["rev-list", "--parents", "-n", "1", "HEAD"]);
        let line = String::from_utf8_lossy(&parents.stdout);
        let tokens: Vec<&str> = line.split_whitespace().collect();
        assert_eq!(tokens.len(), 3, "合并提交应有两个父提交：{line}");
        assert_eq!(tokens[1], local_before, "第一父提交必须是原来的本地 HEAD");
        assert!(outcome.rewritten_refs.is_empty(), "合并不改写远端历史");
    }

    /// 本地没有提交时，合并就是快进 —— 不能凭空造一条合并提交。
    #[test]
    fn pull_merge_fast_forwards_when_local_has_nothing() {
        let (_guard, bare) = bare_with_one_commit();
        let bare_str = bare.to_str().expect("utf8").to_string();
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(work.path(), &["clone", "-q", &bare_str, mine.to_str().expect("utf8")]);
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);

        let theirs = work.path().join("theirs");
        sh_ok(work.path(), &["clone", "-q", &bare_str, theirs.to_str().expect("utf8")]);
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("b.txt"), "remote\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "remote"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        let outcome = pull_merge(mine.to_str().expect("utf8")).expect("应当快进");
        assert_eq!(outcome.commit_count, 1, "{}", outcome.message);
        assert_eq!(outcome.message, "已拉取 1 个提交（origin/main）");

        let parents = sh_ok(&mine, &["rev-list", "--parents", "-n", "1", "HEAD"]);
        let line = String::from_utf8_lossy(&parents.stdout);
        assert_eq!(
            line.split_whitespace().count(),
            2,
            "快进不该产生合并提交：{line}"
        );
    }

    /// 冲突 → `OPERATION_CONFLICT` + 合并态的收尾指引，且**绝不自动 abort**。
    ///
    /// 与变基冲突的区别就在这句话上：合并没有 `--continue`，解决完是 `git commit`。
    ///
    /// 后半段顺带钉住「第二次点」：仓库停在合并态时必须直接说清「上一次合并还没收尾」，
    /// 不能掉进 detached / 通用失败 —— 那种说法会让用户以为仓库坏了。
    #[test]
    fn pull_merge_conflict_keeps_merge_state_and_explains_next_step() {
        let (_guard, bare) = bare_with_one_commit();
        let bare_str = bare.to_str().expect("utf8").to_string();
        let work = tempfile::tempdir().expect("tempdir");
        let mine = work.path().join("mine");
        sh_ok(work.path(), &["clone", "-q", &bare_str, mine.to_str().expect("utf8")]);
        sh_ok(&mine, &["config", "user.email", "t@example.com"]);
        sh_ok(&mine, &["config", "user.name", "t"]);

        // 远端改 a.txt 第一行
        let theirs = work.path().join("theirs");
        sh_ok(work.path(), &["clone", "-q", &bare_str, theirs.to_str().expect("utf8")]);
        sh_ok(&theirs, &["config", "user.email", "t@example.com"]);
        sh_ok(&theirs, &["config", "user.name", "t"]);
        std::fs::write(theirs.join("a.txt"), "from-remote\n").expect("write");
        sh_ok(&theirs, &["add", "."]);
        sh_ok(&theirs, &["commit", "-q", "-m", "remote change"]);
        sh_ok(&theirs, &["push", "-q", "origin", "main"]);

        // 本地改同一行 → 必然冲突
        std::fs::write(mine.join("a.txt"), "from-local\n").expect("write");
        sh_ok(&mine, &["add", "."]);
        sh_ok(&mine, &["commit", "-q", "-m", "local change"]);

        let repo = mine.to_str().expect("utf8").to_string();
        let err = pull_merge(&repo).expect_err("这个场景必须真的冲突");
        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(err.message.contains("git commit"), "{}", err.message);
        assert!(err.message.contains("git merge --abort"), "{}", err.message);
        assert!(
            !err.message.contains("rebase --continue"),
            "合并的收尾不是 --continue：{}",
            err.message
        );
        // 现场必须留着：git 写下的 MERGE_HEAD 就是冲突视图认出 merging 的依据
        assert!(
            mine.join(".git").join("MERGE_HEAD").is_file(),
            "冲突后不能把合并状态收掉"
        );

        let again = pull_merge(&repo).expect_err("合并中间态应直接拒绝");
        assert_eq!(again.code, ErrCode::OperationConflict);
        assert!(
            again.message.contains("上一次合并还没收尾"),
            "要说清是合并没收尾：{}",
            again.message
        );
    }

    /// `pull.rebase = true` / `pull.ff = only` 都不能劫持「合并更新」的语义。
    ///
    /// 不显式带 `--no-rebase --ff` 时，第一种配置会让这一项悄悄变成变基（改写历史），
    /// 第二种会让本该真合并的局面直接失败。用户点的是「合并」，拿到的不能是别的。
    #[test]
    fn pull_merge_ignores_pull_config() {
        let (_bare_guard, _work_guard, _bare, mine) = diverged_repo();
        // 两个都是「装机第一件事」级别的常见配置
        sh_ok(&mine, &["config", "pull.rebase", "true"]);
        sh_ok(&mine, &["config", "pull.ff", "only"]);
        let local_before = String::from_utf8_lossy(&sh_ok(&mine, &["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();

        let outcome = pull_merge(mine.to_str().expect("utf8"))
            .expect("显式 --no-rebase --ff 不该被这两条配置劫持");
        assert_eq!(outcome.commit_count, 1, "{}", outcome.message);
        assert!(
            outcome.message.contains("生成了一条合并提交"),
            "配置不能把它变成变基：{}",
            outcome.message
        );

        // 本地那条提交原样还在（变基会把它换成一个新 hash）
        let first_parent = sh_ok(&mine, &["rev-parse", "HEAD^1"]);
        assert_eq!(
            String::from_utf8_lossy(&first_parent.stdout).trim(),
            local_before
        );
    }
}
