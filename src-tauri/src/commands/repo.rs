//! 仓库入口命令：打开 / 刷新 / 新建（git init）/ 克隆（4 条）。
//!
//! 四条都以「拿到一份 [`RepoSnapshot`] 并写进最近列表」收尾（`state.remember`），
//! 这是「打开过的仓库」这件事的唯一书写口 —— 别在别的文件里再造一份。

use tauri::State;

use crate::error::AppError;
use crate::models::RepoSnapshot;
use crate::state::{AppState, BusyKind};

use super::{ensure_git, off_thread, require_dir};

/// #6 `open_repo` —— R-1/R-2/R-4/R-5/R-6 判定 + 首屏概览（不跑 status，§B5-3）。
#[tauri::command]
pub async fn open_repo(path: String, state: State<'_, AppState>) -> Result<RepoSnapshot, AppError> {
    let version = ensure_git(&state)?;
    let target = path.clone();
    let snapshot = off_thread(move || crate::repo::snapshot(&target, false, &version)).await?;
    state.remember(&snapshot);
    Ok(snapshot)
}

/// #7 `refresh_repo` —— 重拉概览，并回填 `worktreeClean` / `changeCount`。
///
/// `with_status`（v0.9 T05a）：`None` / `Some(true)` = 跑 status（默认，旧前端不受影响）；
/// `Some(false)` = **不跑 status**，只取分支 / remote / 配置。
/// 切标签路径用它避免「status 跑两遍」—— `changeCount` 由随后的 `get_status` 回填。
#[tauri::command]
pub async fn refresh_repo(
    path: String,
    with_status: Option<bool>,
    state: State<'_, AppState>,
) -> Result<RepoSnapshot, AppError> {
    let version = ensure_git(&state)?;
    let with_status = with_status.unwrap_or(true);
    let target = path.clone();
    let snapshot = off_thread(move || crate::repo::snapshot(&target, with_status, &version)).await?;
    state.remember(&snapshot);
    Ok(snapshot)
}

/// #31 `init_repo` —— 把一个文件夹变成 Git 仓库（PRD R-2「在此处初始化仓库」）。
///
/// - 写命令：入口先 `try_begin_write(BusyKind::Init)`，拿不到立即 `BUSY`（不排队）；
/// - 已经是仓库时**拒绝**（`ALREADY_REPO` + 引导用户走「打开仓库文件夹」）—— 不是幂等返回。
///   理由见 `repo::init_repo`：点「新建」的意图是「这里还没有仓库」，能走到这里说明选错了目录，
///   替用户换成另一个操作等于替他改主意；
/// - 成功后 `state.remember(&snapshot)`：新仓库进最近列表（与 `open_repo` 完全一致）。
#[tauri::command]
pub async fn init_repo(path: String, state: State<'_, AppState>) -> Result<RepoSnapshot, AppError> {
    eprintln!("[zgit] init_repo · 收到请求 · path={path}");
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::Init)?;
    let version = ensure_git(&state)?;
    let target = path.clone();
    let snapshot = off_thread(move || crate::repo::init_repo(&target, &version)).await?;
    eprintln!(
        "[zgit] init_repo · 成功 · path={} · branch={} · head={:?}",
        snapshot.path, snapshot.current_branch, snapshot.head_hash
    );
    state.remember(&snapshot);
    Ok(snapshot)
}

/// #35 `clone_repo` —— 克隆仓库（成功后进「最近仓库」，返回快照）。
///
/// v1.2.3：边跑边 emit `git:progress`（`kind = "clone"`），等待层据此画
/// 「总对象数 / 已取回 + 阶段百分比」。克隆还没有目标仓库，事件里的 `path`
/// 用**父目录** —— 前端按 kind 认领，不拿它跟标签比。
#[tauri::command]
pub async fn clone_repo(
    url: String,
    parent_dir: String,
    merge_non_empty: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<RepoSnapshot, AppError> {
    let version = ensure_git(&state)?;
    let _token = state.try_begin_write(BusyKind::Clone)?;
    let (u, d) = (url.clone(), parent_dir.clone());
    // 目标目录非空时，前端会先收到 `TARGET_NOT_EMPTY`，用户确认后带 `true` 再来一次
    let merge = merge_non_empty.unwrap_or(false);
    let on_tick = super::support::progress_emitter(&app, &parent_dir, "clone");
    let snapshot = off_thread(move || {
        crate::repo::clone_repo(&u, &d, &version, merge, Some(on_tick))
    })
    .await?;
    state.remember(&snapshot);
    Ok(snapshot)
}
