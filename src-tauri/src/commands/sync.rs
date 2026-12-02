//! 同步命令：fetch / pull ×3 / push / push_all / update ×2 / 强制更新 ×2 /
//! 推送上下文 + 关联上游 + 强制推送 ×3（14 条）。
//!
//! 两条贯穿本文件的规则：
//! 1. **远端 tag 集合要失效**：fetch / pull / push / update / force 之后
//!    「哪些 tag 只在本地」的答案就变了，不失效的话侧栏徽标要等缓存过期才更新；
//! 2. **进度事件按仓库归属**：`progress_emitter` 造的回调只认自己那个 `path`，
//!    用户在 A 仓库点推送然后切到 B，B 的按钮不会闪。
//!
//! ⚠️ 本模块与 crate 根下的 [`crate::sync`]（真正的 git 实现）**同名**，
//! 所以调用底层一律写全路径 `crate::sync::fetch(...)`，不写 `use crate::sync;`
//! —— 那样写会让「这里到底是命令还是实现」变得看不出来。

use tauri::State;

use crate::error::AppError;
use crate::models::{ForceUpdatePlan, SyncOutcome, UpdateAllReport};
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #21 `fetch` —— `git fetch --all --prune`。
#[tauri::command]
pub async fn fetch(path: String, state: State<'_, AppState>) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Fetch)?;
    let target = path.clone();
    let outcome = off_thread(move || crate::sync::fetch(&path)).await?;
    // fetch 会带回新 tag → 「哪些 tag 只在本地」的答案变了，缓存必须失效
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/* ==================== 进度事件（按钮自己承载进度） ==================== */

/**
 * `git:progress` 的载荷：**只描述「哪个仓库的哪件事走到哪」**，不描述 UI。
 *
 * 前端靠 `path` 决定画在哪 —— 这正是「进度归属于发起它的对象」那条规则的落地：
 * 用户在 A 仓库点了推送然后切到 B，事件仍然带 `path = A`，B 的按钮不会闪。
 */
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GitProgressEvent {
    /// 归属仓库（绝对路径）
    path: String,
    /// `pull` / `push`
    kind: String,
    /// 阶段中文名（`接收对象`）
    phase: String,
    /// **阶段内**百分比 0~100。阶段之间会重算，前端不要跨阶段累加
    percent: u8,
    /// `450/1000` 这类计数，可能为空
    detail: String,
}

/// 造一个只认自己仓库的进度回调：别的仓库的事件与它无关。
fn progress_emitter(app: &tauri::AppHandle, path: &str, kind: &str) -> crate::sync::TickFn {
    // `emit` 是 `Emitter` trait 的方法，必须在作用域里才可见
    use tauri::Emitter;
    let emitter = app.clone();
    let owner = path.to_string();
    let kind = kind.to_string();
    std::sync::Arc::new(move |tick: crate::progress::ProgressTick| {
        let _ = emitter.emit(
            "git:progress",
            GitProgressEvent {
                path: owner.clone(),
                kind: kind.clone(),
                phase: tick.phase,
                percent: tick.percent,
                detail: tick.detail,
            },
        );
    })
}

/// #22 `pull` —— `git pull --ff-only`。
#[tauri::command]
pub async fn pull(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Pull)?;
    let target = path.clone();
    let on_tick = progress_emitter(&app, &path, "pull");
    let outcome = off_thread(move || crate::sync::pull_ff_only_with(&path, Some(on_tick))).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #22b `pull_rebase` —— `git pull --rebase`（工具栏「拉取」caret 菜单里的「变基更新」）。
///
/// 与 `pull` 的区别：本地有提交时 `--ff-only` 做不到，这条会把本地提交重放到远端最新
/// 之上，换来线性历史。冲突时后端回 `OPERATION_CONFLICT` —— 那种情况仓库**停在 rebase
/// 中间态**，不是「什么都没发生」的普通失败。
///
/// 进度事件的 kind 仍用 `"pull"`：前端把这类 tick 画在「拉取」按钮身上，变基只是「拉回
/// 远端」的另一种做法，另起一个 kind 只会多一条没人渲染的通道。
#[tauri::command]
pub async fn pull_rebase(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Pull)?;
    let target = path.clone();
    let on_tick = progress_emitter(&app, &path, "pull");
    let outcome = off_thread(move || crate::sync::pull_rebase_with(&path, Some(on_tick))).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #22c `pull_merge` —— `git pull --no-rebase`（工具栏「拉取」caret 菜单里的「合并更新」）。
///
/// 与 `pull_rebase` 是同一个局面的另一种解法：本地和远端都有新提交时快进做不到，
/// 这条会**真合并**（多一条合并提交），代价是图变宽，好处是本地提交的 hash 一个都不变。
/// 冲突时同样回 `OPERATION_CONFLICT` —— 仓库停在合并中间态（`MERGE_HEAD` 还在），
/// 解决完 `git commit` 才算收尾。
///
/// 进度事件的 kind 也是 `"pull"`，理由同 `pull_rebase`：它只是一种「拉回远端」的做法。
#[tauri::command]
pub async fn pull_merge(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Pull)?;
    let target = path.clone();
    let on_tick = progress_emitter(&app, &path, "pull");
    let outcome = off_thread(move || crate::sync::pull_merge_with(&path, Some(on_tick))).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #23 `push` —— 有 upstream 时 `git push`；无 upstream 时自动 `git push -u <remote> <branch>`
/// 并回包 `upstreamCreated=true`（R-5 首次推送）。
#[tauri::command]
pub async fn push(
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Push)?;
    let target = path.clone();
    let on_tick = progress_emitter(&app, &path, "push");
    let outcome = off_thread(move || crate::sync::push_with(&path, Some(on_tick))).await?;
    // push（尤其 `--tags`）可能把本地 tag 送上去 → 立刻失效，否则徽标要等 60s
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #45b `push_all` —— 推送**当前分支的提交 + 全部本地标签**（工具栏「推送所有」）。
///
/// 与 #23 `push` 的差别：`push` 只推提交，这条顺带把标签一起推上去；
/// 与 #25 `force_update` / `--all` 的差别：**不碰其他分支**。
/// 锁与缓存失效规则与 `push` 一致（写锁 + 远端标签集合失效）。
#[tauri::command]
pub async fn push_all(path: String, state: State<'_, AppState>) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let target = path.clone();
    let _token = state.try_begin_write(BusyKind::Push)?;
    let result = off_thread(move || crate::sync::push_all(&path)).await;
    if result.is_ok() {
        // 标签被推上去了：让侧栏「仅本地」徽标下次重新查
        state.invalidate_remote_tags(&target);
    }
    result
}

/// #24 `update_branch` —— 不切换分支，把指定分支快进到 upstream（P0-10）。
#[tauri::command]
pub async fn update_branch(
    path: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::UpdateBranch)?;
    let target = path.clone();
    let outcome = off_thread(move || crate::sync::update_branch(&path, &branch)).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #25 `update_all_branches` —— 先 `fetch --all --prune`，再逐分支快进。
#[tauri::command]
pub async fn update_all_branches(
    path: String,
    state: State<'_, AppState>,
) -> Result<UpdateAllReport, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::UpdateAll)?;
    let target = path.clone();
    let outcome = off_thread(move || crate::sync::update_all_branches(&path)).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #25b `prepare_force_update` —— 强制更新的第一步：`fetch` + 算清「会丢什么」。
///
/// 只读语义（什么都不改），但**必须持写锁**：它内部要 `git fetch` 刷新远程跟踪引用，
/// 与其它写命令撞在一起会互相脏 index。锁的种类用 `Fetch`，界面文案因此是「获取中…」。
#[tauri::command]
pub async fn prepare_force_update(
    path: String,
    state: State<'_, AppState>,
) -> Result<ForceUpdatePlan, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Fetch)?;
    let target = path.clone();
    let plan = off_thread(move || crate::sync::prepare_force_update(&path)).await?;
    // fetch 带回新 tag → 「哪些 tag 只在本地」的答案变了
    state.invalidate_remote_tags(&target);
    Ok(plan)
}

/// #25c `force_update` —— 强制更新的第二步：内部再 `fetch` 一次，然后 `reset --hard @{u}`。
///
/// **不 `clean`**：未跟踪文件保留（弹窗文案与这里必须一致）。
#[tauri::command]
pub async fn force_update(path: String, state: State<'_, AppState>) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    let target = path.clone();
    let outcome = off_thread(move || crate::sync::force_update(&path)).await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/* ==================== v0.3.18 推送上下文 / 强制推送 ==================== */

/// #25d `push_context` —— 推送按钮的数据源（**只读、不打网络**）。
///
/// 为什么**不拿写锁**：它一条写命令都不跑（连 `fetch` 都没有），纯粹读 config 与本地
/// ref。挂上写锁的唯一后果是「用户点了一下推送，按钮状态就查不出来了」——
/// 而它恰恰要在每个推送动作**之后**立刻刷新一次。
///
/// 也**不** `require_dir` 之外的任何前置校验：没 remote / detached / 空仓库都返回
/// 降级后的 `Ok`（见 `git/push_ctx.rs` 文件头），前端靠 `state` 决定按钮文案。
#[tauri::command]
pub async fn push_context(path: String) -> Result<crate::models::PushContext, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::git::push_ctx::context(&path)).await
}

/// #25e `set_upstream` —— 建立本地分支与远端分支的关联（工具栏「关联远端」）。
///
/// 写锁用 `Push`：它在「远端还没有这条分支」时真的会推，界面上的说法也是推送。
#[tauri::command]
pub async fn set_upstream(
    path: String,
    branch: Option<String>,
    upstream: Option<String>,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Push)?;
    let target = path.clone();
    let outcome = off_thread(move || {
        crate::git::push_ctx::set_upstream_with(&path, branch.as_deref(), upstream.as_deref())
    })
    .await?;
    // 上游都建好了：「哪些 tag 只在本地」不受影响，但远端若有新 tag 也随之变了
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

/// #25f `prepare_force_push` —— 强推第一步：`fetch` 之后算清「远端会丢什么」。
///
/// 锁的种类用 `Fetch`（与 `prepare_force_update` 同一个理由）：这一步在用户眼里就是
/// 「获取」，弹窗还开着、什么都还没改，界面文案该是「获取中…」而不是「处理中…」。
#[tauri::command]
pub async fn prepare_force_push(
    path: String,
    state: State<'_, AppState>,
) -> Result<crate::models::ForcePushPlan, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Fetch)?;
    let target = path.clone();
    let plan = off_thread(move || crate::git::push_ctx::prepare_force_push(&path)).await?;
    state.invalidate_remote_tags(&target);
    Ok(plan)
}

/// #25g `force_push` —— 强推第二步：`--force-with-lease=<ref>:<expect>` 覆盖远端。
///
/// `expect_remote_head` 是**用户在弹窗里看到的那个远端 hash**。远端在确认之后又被
/// 改过时 lease 不匹配，git 拒绝，回 `LEASE_OUTDATED` —— 这是保护，不是故障。
///
/// `target_branch` 是**远端**那条分支的短名（来自 `prepare_force_push` 的
/// `ForcePushPlan.targetBranch`，或 `push_context` 的 `targetBranch`）。
/// **不能用当前分支名顶替**：本地 `main` 关联到 `origin/dev` 时，顶替的结果是覆盖
/// `origin/main` —— 覆盖错分支，且看不出错在哪。
///
/// `push_sha` 非空表示「恢复到某个旧提交」（状态栏「恢复到 <sha>」复用这条）。
#[tauri::command]
pub async fn force_push(
    path: String,
    expect_remote_head: String,
    target_branch: String,
    push_sha: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncOutcome, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Push)?;
    let target = path.clone();
    let on_tick = progress_emitter(&app, &path, "push");
    let outcome = off_thread(move || {
        crate::git::push_ctx::force_push_with(
            &path,
            &expect_remote_head,
            &target_branch,
            push_sha.as_deref(),
            Some(on_tick),
        )
    })
    .await?;
    state.invalidate_remote_tags(&target);
    Ok(outcome)
}

