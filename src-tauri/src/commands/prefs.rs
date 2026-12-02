//! 标签页会话 + 日志级别（4 条）。
//!
//! 两组命令的共同点：**只改偏好里的一个字段**，都必须走 `update_prefs` / `set_tabs_session`
//! 这类「单字段写」，不能用 `replace_prefs` —— 前端不知道 `recentRepos` / 分页大小，
//! 整份覆盖会把后端独占字段冲掉。
//!
//! 本模块与 crate 根下的 [`crate::prefs`]（偏好文件读写实现）同名，所以调用写全路径。

use tauri::State;

use crate::error::AppError;
use crate::models::TabsSession;
use crate::state::AppState;

/// #60 `get_tabs_session` —— 读标签页会话（`prefs.json` 里的 `tabsSession`）。
///
/// 只读、不加写锁：启动路径上要立刻拿到结果，排队等写锁只会让首屏发白。
/// 没有会话时返回 `null`（不是空对象）—— 前端据此决定是否走 localStorage 迁移。
#[tauri::command]
pub fn get_tabs_session(state: State<'_, AppState>) -> Option<TabsSession> {
    state.prefs().tabs_session
}

/// #61 `set_tabs_session` —— 覆盖标签页会话并落盘（`null` = 清空）。
///
/// **只改这一个字段**（`update_prefs`），不能用 `replace_prefs`：前端不知道
/// `recentRepos` / 分页大小，整份覆盖会把这些冲掉。值没变时不写盘（高频命令）。
#[tauri::command]
pub fn set_tabs_session(session: Option<TabsSession>, state: State<'_, AppState>) -> Result<(), AppError> {
    state.set_tabs_session(session)
}

/// #62 `get_log_level` —— 当前日志级别（`off` / `error` / `info` / `debug`）。
#[tauri::command]
pub fn get_log_level(state: State<'_, AppState>) -> String {
    state.prefs().log_level
}

/// #63 `set_log_level` —— 切换日志级别，**立刻生效**（不用重启）。
///
/// 注意执行顺序：先写一条日志再收紧级别，否则切到 `off` 的那次切换自己不会留痕。
#[tauri::command]
pub fn set_log_level(level: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let normalized = crate::prefs::normalize_log_level(&level);
    ::log::info!("日志级别切换为 {normalized}");
    state.update_prefs(|prefs| prefs.log_level = normalized.clone())?;
    ::log::set_max_level(crate::prefs::level_filter(&normalized));
    Ok(())
}
