//! 对比窗口命令（5 条）：开窗、取全部标签、关一个标签、切「忽略空白」、切「全文件」。
//!
//! 这一组命令都有一个共同点：**要拿 `AppHandle` 而不是只拿 `State`** ——
//! 它们要建窗 / 关窗 / 发事件，全是窗口侧的动作。命令层自己不碰窗口逻辑，
//! 一律转给 [`crate::diff_window`]（那里才是唯一的窗口真相）。

use tauri::Manager;
use tauri::State;

use crate::error::AppError;
use crate::models::{DiffPayload, DiffWindowRequest, DiffWindowResult};
use crate::state::AppState;

use super::off_thread;

/// #14 `open_diff_window` —— 构造数据并开唯一的对比窗口；窗口已存在时改为发事件 + 提权前台。
#[tauri::command]
pub async fn open_diff_window(
    req: DiffWindowRequest,
    app: tauri::AppHandle,
) -> Result<DiffWindowResult, AppError> {
    let app_handle = app.clone();
    off_thread(move || {
        let state = app_handle.state::<AppState>();
        crate::diff_window::open(&app_handle, &state, &req)
    })
    .await
}

/// #15a `get_diff_tabs` —— 对比窗口首帧取全部标签（**保持打开顺序**）。
#[tauri::command]
pub fn get_diff_tabs(state: State<'_, AppState>) -> Result<Vec<DiffPayload>, AppError> {
    Ok(state.diff_registry().all())
}

/// #15b `close_diff_tab` —— 关闭窗口内的一个标签。
///
/// 返回 `true` 表示注册表已空、窗口被一并关闭（前端不需要再做跳转）。
#[tauri::command]
pub fn close_diff_tab(
    tab_id: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    Ok(crate::diff_window::close_tab(&app, state.inner(), &tab_id))
}

/// #15c `set_diff_ws` —— 切换某个标签的「忽略空白」，按 `git diff -w` 重算并返回新数据。
///
/// 为什么是命令而不是前端过滤：`-w` 会改变 hunk 头里的行号与差异块数量，
/// 藏行只能藏掉看得见的那部分（见 `diff_window::set_ignore_ws` 的注释）。
#[tauri::command]
pub async fn set_diff_ws(
    tab_id: String,
    ignore_ws: bool,
    app: tauri::AppHandle,
) -> Result<DiffPayload, AppError> {
    let app_handle = app.clone();
    off_thread(move || {
        let state = app_handle.state::<AppState>();
        crate::diff_window::set_ignore_ws(&state, &tab_id, ignore_ws)
    })
    .await
}

/// #15d `set_diff_full` —— 切换某个标签的「全文件」，按 `git diff -U999999` 重算并返回新数据。
///
/// 为什么也要走 Rust：前端手里只有 hunk，没有文件内容，铺不开整份文件。
/// 回读的 `full_context` 可能被自动降级成 `false`（大文件越过行数上限时退回 hunk 视图）。
#[tauri::command]
pub async fn set_diff_full(
    tab_id: String,
    full_context: bool,
    app: tauri::AppHandle,
) -> Result<DiffPayload, AppError> {
    let app_handle = app.clone();
    off_thread(move || {
        let state = app_handle.state::<AppState>();
        crate::diff_window::set_full_context(&state, &tab_id, full_context)
    })
    .await
}
