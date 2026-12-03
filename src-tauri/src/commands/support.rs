//! 命令层的公用工具：线程切换、git 可用性、目录校验、进度事件。
//!
//! 拆模块之后每个命令文件都要用这几个函数，独立成 `support` 才不会互相 import
//! （命令文件之间**不允许**互相引用：它们彼此没有业务关系，串起来只会在以后绊人）。
//!
//! v1.2.3：进度事件的载体从 `commands/sync.rs` 搬到这里 —— 克隆（`repo.rs`）
//! 也要发 `git:progress`，若留在 sync 里就得让命令文件互相引用。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::repo;
use crate::state::AppState;

/// 把阻塞任务挪到线程池执行。
pub(crate) async fn off_thread<T, F>(task: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    match tokio::task::spawn_blocking(task).await {
        Ok(result) => result,
        Err(e) => Err(AppError::new(ErrCode::GitFailed, "后台任务执行失败").with_detail(e.to_string())),
    }
}

/// R-1 的统一错误。
pub(crate) fn git_missing() -> AppError {
    AppError::new(ErrCode::GitMissing, "未找到 Git，请先安装 Git for Windows")
}

/// 确认 git 可用，返回缓存的版本串（进程生命周期内只探测一次）。
pub(crate) fn ensure_git(state: &AppState) -> Result<String, AppError> {
    if let Some(probe) = state.cached_probe() {
        return if probe.found { Ok(probe.version) } else { Err(git_missing()) };
    }
    let probe = repo::probe();
    let found = probe.found;
    let version = probe.version.clone();
    state.cache_probe(&probe);
    if found {
        Ok(version)
    } else {
        Err(git_missing())
    }
}

/// 仓库目录是否可读（写命令的快速失败，避免拿着错路径去起 git）。
pub(crate) fn require_dir(path: &str) -> Result<(), AppError> {
    if Path::new(path).is_dir() {
        Ok(())
    } else {
        Err(AppError::path_missing(path))
    }
}

/* ==================== 进度事件（按钮 / 等待层自己承载进度） ==================== */

/**
 * `git:progress` 的载荷：**只描述「哪个仓库的哪件事走到哪」**，不描述 UI。
 *
 * 前端靠 `path` 决定画在哪 —— 这正是「进度归属于发起它的对象」那条规则的落地：
 * 用户在 A 仓库点了推送然后切到 B，事件仍然带 `path = A`，B 的按钮不会闪。
 *
 * 克隆是个例外：目标仓库还没建出来，`path` 填父目录；等待层按 `kind === "clone"`
 * 认领，不拿 path 跟标签比。
 */
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct GitProgressEvent {
    /// 归属仓库（绝对路径；克隆时是父目录）
    path: String,
    /// `pull` / `push` / `clone`
    kind: String,
    /// 阶段中文名（`接收对象`）
    phase: String,
    /// **阶段内**百分比 0~100。阶段之间会重算，前端不要跨阶段累加
    percent: u8,
    /// `450/1000` 这类计数，可能为空
    detail: String,
}

/// 造一个只认自己仓库的进度回调：别的仓库的事件与它无关。
pub(crate) fn progress_emitter(
    app: &tauri::AppHandle,
    path: &str,
    kind: &str,
) -> crate::sync::TickFn {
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
