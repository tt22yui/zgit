//! 贮藏命令（7 条）：压栈 / 弹栈 / 恢复 / 删除 / 清空 / 重命名 / 按路径压栈。
//!
//! 全部持写锁：`git stash` 系列同时动 index 与工作区，是「最容易和暂存撞车」的一组。
//! 锁的种类只有 `StashPush` 与 `StashPop` 两种 —— 界面上的 busy 文案就这两句
//! （「贮藏中…」/「恢复中…」），给七个动作各造一句没人看，只会让文案散掉。
//!
//! 底层实现在 [`crate::stash`]（同名但那是实现，这里是命令，调用一律写全路径）。

use tauri::State;

use crate::error::AppError;
use crate::models::{StashPopResult, StashPushResult};
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #28 `stash_push` —— `git stash push -u -m <msg>`。
#[tauri::command]
pub async fn stash_push(
    path: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<StashPushResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPush)?;
    off_thread(move || crate::stash::create_stash(&path, &message)).await
}

/// #29 `stash_pop` —— `git stash pop stash@{n}`；冲突时贮藏保留（R-8）。
#[tauri::command]
pub async fn stash_pop(
    path: String,
    index: u32,
    state: State<'_, AppState>,
) -> Result<StashPopResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPop)?;
    off_thread(move || crate::stash::pop_stash(&path, index)).await
}

/// `stash_apply` —— `git stash apply stash@{n}`：恢复但**保留**贮藏。
#[tauri::command]
pub async fn stash_apply(
    path: String,
    index: u32,
    state: State<'_, AppState>,
) -> Result<StashPopResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPop)?;
    off_thread(move || crate::stash::apply_stash(&path, index)).await
}

/// `stash_drop` —— `git stash drop stash@{n}`。
#[tauri::command]
pub async fn stash_drop(path: String, index: u32, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPop)?;
    off_thread(move || crate::stash::drop_stash(&path, index)).await
}

/// `stash_clear` —— `git stash clear`，清空全部贮藏。
#[tauri::command]
pub async fn stash_clear(path: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPop)?;
    off_thread(move || crate::stash::clear_stashes(&path)).await
}

/// `stash_rename` —— 重命名贮藏（重建 commit；重命名后会移到 `stash@{0}`）。
#[tauri::command]
pub async fn stash_rename(
    path: String,
    index: u32,
    message: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::StashPop)?;
    off_thread(move || crate::stash::rename_stash(&path, index, &message)).await
}

/// #33 `stash_push_paths` —— 按路径贮藏（`git stash push -u -m <msg> -- <paths>`）。
#[tauri::command]
pub async fn stash_push_paths(
    path: String,
    files: Vec<String>,
    message: String,
    state: State<'_, AppState>,
) -> Result<StashPushResult, AppError> {
    require_dir(&path)?;
    // 复用 `StashPush`：前端文案同样是「贮藏中…」
    let _token = state.try_begin_write(BusyKind::StashPush)?;
    off_thread(move || crate::stash::create_stash_paths(&path, &files, &message)).await
}
