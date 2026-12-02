//! 冲突解决命令（8 条）：中间态、三段内容、写盘、标记、继续 / 放弃 / 跳过。
//!
//! 除 `get_op_state` / `read_conflict_versions` 两条只读外，其余六条都持写锁
//! （`BusyKind::Conflict`）：它们会写文件、`git add`、推进或回退仓库中间态。
//!
//! 底层实现在 [`crate::conflict`]（同名但那是实现），所以调用一律写全路径
//! `crate::conflict::...`，不写会让人误以为是同名 `use`。

use std::path::Path;

use tauri::State;

use crate::error::AppError;
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #64 `get_op_state` —— 仓库停在哪种中间态 + 冲突文件清单（只读，不取写锁）。
///
/// 一条命令顶两条（清单与状态一起回）：冲突态是**阻塞态**，界面一进来就要
/// 同时知道「在做什么操作」和「还剩几个文件」，分两次请求只会让首屏闪两下。
#[tauri::command]
pub async fn get_op_state(path: String) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::conflict::get_op_state(Path::new(&path))).await
}

/// #65 `read_conflict_versions` —— 一个冲突文件的 base / ours / theirs / 工作区内容 + 块。
#[tauri::command]
pub async fn read_conflict_versions(
    path: String,
    file_path: String,
) -> Result<crate::conflict::ConflictVersions, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::conflict::read_versions(Path::new(&path), &file_path)).await
}

/// #66 `save_resolution` —— 写结果文本；`mark = true` 时顺带 `git add`。
///
/// 实时保存（§6.3）会高频调用这条：前端 500ms 防抖，这里不做额外节流。
#[tauri::command]
pub async fn save_resolution(
    path: String,
    file_path: String,
    content: String,
    mark: bool,
    state: State<'_, AppState>,
) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::save_resolution(Path::new(&path), &file_path, &content, mark)).await
}

/// #67 `mark_resolved` —— 只做 `git add`（文本已实时写在磁盘上）。
#[tauri::command]
pub async fn mark_resolved(
    path: String,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::mark_resolved(Path::new(&path), &file_path)).await
}

/// #68 `mark_unresolved` —— `git checkout -m` 重新生成冲突标记（不可逆地覆盖当前内容）。
#[tauri::command]
pub async fn mark_unresolved(
    path: String,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::mark_unresolved(Path::new(&path), &file_path)).await
}

/// #69 `continue_op` —— `git <merge|rebase|cherry-pick|revert> --continue`。
#[tauri::command]
pub async fn continue_op(path: String, state: State<'_, AppState>) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::continue_op(Path::new(&path))).await
}

/// #70 `abort_op` —— `--abort`，分支回到操作之前。
#[tauri::command]
pub async fn abort_op(path: String, state: State<'_, AppState>) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::abort_op(Path::new(&path))).await
}

/// #71 `skip_op` —— `--skip`（仅变基 / 拣选 / 反转；合并没有这个动作）。
#[tauri::command]
pub async fn skip_op(path: String, state: State<'_, AppState>) -> Result<crate::conflict::OpState, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Conflict)?;
    off_thread(move || crate::conflict::skip_op(Path::new(&path))).await
}
