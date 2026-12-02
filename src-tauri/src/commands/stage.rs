//! 暂存与提交 / 放弃更改 / 忽略（9 条）。
//!
//! 全部是**写命令**：第一步 `try_begin_write()`，拿不到立即 `Err(BUSY)`（不排队）。
//! 这一组直接改 index，与 `sync` / `history` 撞车最容易脏 index，所以锁的种类
//! 按动作细分（`Stage` / `Unstage` / `Commit` / `Restore` / `Ignore`），
//! 界面上的 busy 文案就靠这个种类区分。

use tauri::State;

use crate::error::AppError;
use crate::ignore;
use crate::models::{CommitResult, StatusSnapshot};
use crate::ops;
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #16 `stage_file` —— `git add -- <file>`，返回最新 status。
#[tauri::command]
pub async fn stage_file(
    path: String,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::Stage)?;
    off_thread(move || ops::stage_file(&path, &file_path)).await
}

/// #17 `unstage_file` —— `git restore --staged -- <file>`。
#[tauri::command]
pub async fn unstage_file(
    path: String,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::Unstage)?;
    off_thread(move || ops::unstage_file(&path, &file_path)).await
}

/// #16b `stage_files` —— 多选 / 目录右键的批量暂存：一条命令一次 `git add`。
///
/// 与 `stage_file` 的区别只在**次数**：不再是「N 个文件 = N 个 IPC = N 次 add + N 次
/// status」，而是一次 IPC 里跑一条（或按命令行长度分几批）`git add`，status 只重拉一次。
#[tauri::command]
pub async fn stage_files(
    path: String,
    files: Vec<String>,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::Stage)?;
    off_thread(move || ops::stage_files(&path, &files)).await
}

/// #17b `unstage_files` —— 批量取消暂存（`git restore --staged -- <paths…>`）。
#[tauri::command]
pub async fn unstage_files(
    path: String,
    files: Vec<String>,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::Unstage)?;
    off_thread(move || ops::unstage_files(&path, &files)).await
}

/// #18 `stage_all` —— `git add -A`。
#[tauri::command]
pub async fn stage_all(path: String, state: State<'_, AppState>) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::StageAll)?;
    off_thread(move || ops::stage_all(&path)).await
}

/// #19 `unstage_all` —— `git restore --staged .`。
#[tauri::command]
pub async fn unstage_all(path: String, state: State<'_, AppState>) -> Result<StatusSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::UnstageAll)?;
    off_thread(move || ops::unstage_all(&path)).await
}

/// #20 `commit` —— 信息经 stdin（`git commit -F -`），只提交已暂存文件。
#[tauri::command]
pub async fn commit(
    path: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<CommitResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Commit)?;
    off_thread(move || ops::commit(&path, &message)).await
}

/// #32 `restore_files` —— 放弃选中文件的更改（`git restore` + `git clean`）。
#[tauri::command]
pub async fn restore_files(
    path: String,
    files: Vec<String>,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Restore)?;
    off_thread(move || ops::restore_files(&path, &files)).await
}

/// #34 `ignore_paths` —— 忽略文件 / 后缀并停止跟踪（写 `.gitignore` + `rm --cached`）。
#[tauri::command]
pub async fn ignore_paths(
    path: String,
    files: Vec<String>,
    exts: Vec<String>,
    state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Ignore)?;
    off_thread(move || ignore::ignore_paths(&path, &files, &exts)).await
}
