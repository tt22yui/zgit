//! 命令层的四个公用工具：线程切换、git 可用性、目录校验。
//!
//! 拆模块之后每个命令文件都要用这几个函数，独立成 `support` 才不会互相 import
//! （命令文件之间**不允许**互相引用：它们彼此没有业务关系，串起来只会在以后绊人）。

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
