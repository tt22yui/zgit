//! 分支与 tag 的检出 / 推送 / 删除 / 改名（12 条）。
//!
//! 底层实现在 [`crate::branch`] 与 [`crate::tag`]，命令层只负责「校验路径 + 拿写锁 +
//! 切线程 + （成功时）失效远端 tag 缓存」。
//!
//! 为什么「远端 tag 失效」只在这些地方做：`push_tag` / `delete_remote_tag` / `push_all`
//! 会改远端 tag 集合；本地增删改（`delete_tag` / `rename_branch` / …）不改远端，
//! 失败时也不改 —— 所以在 `result.is_ok()` 之后才失效，早失效等于白打一次网络。

use tauri::State;

use crate::error::AppError;
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #26 `checkout_branch` —— `git switch <branch>`。
#[tauri::command]
pub async fn checkout_branch(
    path: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Checkout)?;
    off_thread(move || crate::branch::checkout_branch(&path, &branch)).await
}

/// #27 `create_branch` —— `git switch -c <name> [base]`。
#[tauri::command]
pub async fn create_branch(
    path: String,
    name: String,
    base: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::CreateBranch)?;
    off_thread(move || crate::branch::create_branch(&path, &name, base.as_deref())).await
}

/// #44 `checkout_tag` —— 检出标签（结果是游离 HEAD）。
#[tauri::command]
pub async fn checkout_tag(path: String, tag: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Checkout)?;
    off_thread(move || crate::tag::checkout_tag(&path, &tag)).await
}

/// #45 `push_tag` —— 把标签推到远端（`git push <remote> refs/tags/<tag>`）。
#[tauri::command]
pub async fn push_tag(
    path: String,
    tag: String,
    remote: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let target = path.clone();
    let _token = state.try_begin_write(BusyKind::Push)?;
    let result = off_thread(move || crate::tag::push_tag(&path, &tag, remote.as_deref())).await;
    if result.is_ok() {
        // 远端 tag 集合变了：让侧栏「本地」徽标下次重新查
        state.invalidate_remote_tags(&target);
    }
    result
}

/// `override_tag` —— 用本地标签覆盖远端同名标签（仅允许两边指向同一提交）。
///
/// 只由 `TAG_EXISTS_SAME_COMMIT` 弹窗的「覆盖远端标签」调用：本地删过又重打了标签，
/// 与远端只是对象不同、提交一致。具体核对（远端若已指向别的提交就拒绝）在
/// [`crate::tag::override_tag`] 里做，命令层照常拿写锁 + 成功时失效远端标签缓存。
#[tauri::command]
pub async fn override_tag(
    path: String,
    tag: String,
    remote: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let target = path.clone();
    let _token = state.try_begin_write(BusyKind::Push)?;
    let result = off_thread(move || crate::tag::override_tag(&path, &tag, remote.as_deref())).await;
    if result.is_ok() {
        state.invalidate_remote_tags(&target);
    }
    result
}

/// #46 `delete_tag` —— 删除本地标签。
#[tauri::command]
pub async fn delete_tag(path: String, tag: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::RefEdit)?;
    off_thread(move || crate::tag::delete_tag(&path, &tag)).await
}

/// #47 `delete_remote_tag` —— 删除远端标签（`git push <remote> :refs/tags/<tag>`）。
#[tauri::command]
pub async fn delete_remote_tag(
    path: String,
    tag: String,
    remote: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let target = path.clone();
    let _token = state.try_begin_write(BusyKind::Push)?;
    let result = off_thread(move || crate::tag::delete_remote_tag(&path, &tag, remote.as_deref())).await;
    if result.is_ok() {
        state.invalidate_remote_tags(&target);
    }
    result
}

/// #48 `rename_branch` —— `git branch -m <from> <to>`。
#[tauri::command]
pub async fn rename_branch(
    path: String,
    from: String,
    to: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::RefEdit)?;
    off_thread(move || crate::branch::rename_branch(&path, &from, &to)).await
}

/// #49 `delete_branch` —— `git branch -d|-D <name>`。
#[tauri::command]
pub async fn delete_branch(
    path: String,
    name: String,
    force: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::RefEdit)?;
    off_thread(move || crate::branch::delete_branch(&path, &name, force.unwrap_or(false))).await
}

/// v1.0 `branch_delete_preview` —— 删除前那条「未合并提交几个」。
///
/// 只读，不占写令牌：它只是 `rev-list --count`，不会改仓库状态。
#[tauri::command]
pub async fn branch_delete_preview(
    path: String,
    name: String,
) -> Result<crate::models::BranchDeletePreview, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::branch::delete_preview(&path, &name)).await
}

/// v1.0 `delete_remote_branch` —— `git push <remote> :refs/heads/<branch>`。
///
/// 前端在**本地删成功之后**才调它；两步只成一半时由弹窗负责说明与重试。
#[tauri::command]
pub async fn delete_remote_branch(
    path: String,
    remote: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::RefEdit)?;
    off_thread(move || crate::branch::delete_remote_branch(&path, &remote, &branch)).await
}

/// #50 `checkout_remote_branch` —— 检出远程分支（本地没有就建跟踪分支）。
#[tauri::command]
pub async fn checkout_remote_branch(
    path: String,
    remote_ref: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Checkout)?;
    off_thread(move || crate::branch::checkout_remote_branch(&path, &remote_ref)).await
}
