//! SVN 命令（10 条：探测 2 · 打开 1 · 读 4 · 写 3）。
//!
//! 命令层**不做业务**（`init/mod.rs` 设计约定第一条）：只做
//! 「参数搬移 + `off_thread`」。解析、判定、降级全在 `crate::svn::*`。
//!
//! **本层只保留三类能力**（产品口径：更新、提交、看历史，其余都不做）：
//! 更新（`svn_update`）、提交（`svn_commit`）、历史（`get_svn_log` /
//! `get_svn_revision` / `svn_diff`），外加打开与刷新所需的探测 / 状态。
//! `svn switch` / `svn copy` / `svn merge` / `svn rm` 这类分支、标签动作**一条都不注册**——
//! svn 的分支就是目录，把它们做成 git 的同名按钮只会让两边语义互相污染。

use tauri::State;

use crate::error::AppError;
use crate::model::models::{
    DiffWindowRequest, DiffWindowResult, RepoSnapshot, SvnCommitResult, SvnLogPage, SvnProbe,
    SvnRevisionDetail, SvnStatusSnapshot, SvnUpdateReport, VcsProbe,
};
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/*
 * 注意：本文件**不** `use crate::svn::*` 的短路径之外任何 git 侧模块。
 * `crate::svn` 是独立包，`State<AppState>` 只用来记住「打开过的仓库」（`remember`），
 * 与 git 侧共用的只有 `AppState::remember` 这一个纯记账动作。
 */

/// #106 `probe_svn` —— 本机 svn 是否可用。失败即 `found:false`，不返回 `Err`。
#[tauri::command]
pub async fn probe_svn() -> Result<SvnProbe, AppError> {
    off_thread(|| Ok(crate::svn::probe::probe_svn())).await
}

/// #107 `probe_vcs` —— 三步判定（git → svn → none）。
///
/// **永不返回 `Err`**（docs/14 §3.4.1）：① 步的任何 `Err`（含 `GitMissing`）与任何
/// 非零退出码都降级成「不是 git」，② 步的失败降级成 `none`。
/// 一个 `?` 上去就会把没装 git 的 SVN 用户挡在 R-1 全屏页外面。
#[tauri::command]
pub async fn probe_vcs(path: String) -> Result<VcsProbe, AppError> {
    off_thread(move || Ok(crate::svn::probe::probe_vcs(&path))).await
}

/// #108 `open_svn_wc` —— 打开工作副本（`vcs:"svn"` + `wc`）。
///
/// `path` 可以是 WC 内的子目录：内部先 `svn info` 拿 `wcroot-abspath` 再以它为根
/// （docs/14 D-2「向上找根」）。打开路径 ≠ WC 根时的 toast 在前端给。
#[tauri::command]
pub async fn open_svn_wc(path: String, state: State<'_, AppState>) -> Result<RepoSnapshot, AppError> {
    require_dir(&path)?;
    let target = path.clone();
    let snapshot = off_thread(move || crate::svn::info::open_snapshot(&target)).await?;
    state.remember(&snapshot);
    Ok(snapshot)
}

/// #113 `clone_svn` —— 检出工作副本（`svn checkout`），成功后进「最近仓库」。
///
/// 与 `clone_repo` 同形（同一张克隆弹窗，只是类型选了 SVN）：拿写锁 → `off_thread`
/// → `remember`。**不 `ensure_git`** —— 只装 svn 的机器也要能检出。
/// 目标目录非空时同样先回 `TARGET_NOT_EMPTY`，用户确认后带 `mergeNonEmpty=true` 再来。
#[tauri::command]
pub async fn clone_svn(
    url: String,
    parent_dir: String,
    merge_non_empty: Option<bool>,
    state: State<'_, AppState>,
) -> Result<RepoSnapshot, AppError> {
    let _token = state.try_begin_write(BusyKind::Clone)?;
    let (u, d) = (url.clone(), parent_dir.clone());
    let merge = merge_non_empty.unwrap_or(false);
    let snapshot = off_thread(move || crate::svn::checkout::checkout(&u, &d, merge)).await?;
    state.remember(&snapshot);
    Ok(snapshot)
}

/// #109 `get_svn_status` —— 工作区状态。`withServer` 时带 `-u`（联网，300s 档）。
#[tauri::command]
pub async fn get_svn_status(
    path: String,
    with_server: Option<bool>,
    _state: State<'_, AppState>,
) -> Result<SvnStatusSnapshot, AppError> {
    let with_server = with_server.unwrap_or(false);
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&path)?;
        crate::svn::status::snapshot_listed(&root, with_server)
    })
    .await
}

/// #110 `get_svn_log` —— 一页历史（`-r HEAD:1 -l (skip+limit)`，见 `svn/log.rs`）。
#[tauri::command]
pub async fn get_svn_log(
    path: String,
    skip: Option<u32>,
    limit: Option<u32>,
    query: Option<String>,
    _state: State<'_, AppState>,
) -> Result<SvnLogPage, AppError> {
    let skip = skip.unwrap_or(0);
    let limit = limit.unwrap_or(200);
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&path)?;
        crate::svn::log::log(&root, skip, limit, query.as_deref())
    })
    .await
}

/// #111 `get_svn_revision` —— 单条 revision 的详情（提交信息全文 + 变更清单）。
#[tauri::command]
pub async fn get_svn_revision(
    path: String,
    rev: u32,
    _state: State<'_, AppState>,
) -> Result<SvnRevisionDetail, AppError> {
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&path)?;
        crate::svn::log::revision(&root, rev)
    })
    .await
}

/// #112 `svn_diff` —— 单文件 diff（复用既有 `DiffWindowRequest` / `DiffWindowResult`）。
///
/// v0.4.12 起**真的开独立窗口**（与 git 同一条路）：数据由 `svn::diff::payload` 算，
/// 开窗 / 去重 / `diff:open` 事件 / 建窗失败降级全部复用 `diff_window::open_resolved`。
/// 之前这里恒返回 `window_opened: false`，用户只能在主窗口里看浮层，而窗口里的
/// 「忽略空白 / 全文件」两个开关根本没有实现对象。
#[tauri::command]
pub async fn svn_diff(
    request: DiffWindowRequest,
    app: tauri::AppHandle,
) -> Result<DiffWindowResult, AppError> {
    let handle = app.clone();
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&request.repo_path)?;
        let mut request = request;
        request.repo_path = root.to_string_lossy().replace('\\', "/");
        // 先算数据：数据失败（路径不存在等）直接报错，不占标签位
        let payload = crate::svn::diff::payload(&request)?;
        // `Manager` trait 提供 `state()`（`AppHandle` 自身没有这个固有方法）
        use tauri::Manager;
        let state = handle.state::<AppState>();
        Ok(crate::diff_window::open_resolved(
            &handle,
            state.inner(),
            &request,
            payload,
            crate::models::Vcs::Svn,
        ))
    })
    .await
}

/// #114 `svn_update` —— 更新工作副本（M1）。冲突不接管，只报计数与路径。
#[tauri::command]
pub async fn svn_update(path: String, _state: State<'_, AppState>) -> Result<SvnUpdateReport, AppError> {
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&path)?;
        crate::svn::update::update(&root)
    })
    .await
}

/// #115 `svn_commit` —— 只提交 `files`（= 前端影子清单里的已暂存路径）。
///
/// 成功判据是「退出码 0 **且** 解析到 `Committed revision N`」，见 `svn/commit.rs`。
#[tauri::command]
pub async fn svn_commit(
    path: String,
    files: Vec<String>,
    message: String,
    _state: State<'_, AppState>,
) -> Result<SvnCommitResult, AppError> {
    off_thread(move || {
        let root = crate::svn::info::resolve_wc_root(&path)?;
        crate::svn::commit::commit(&root, &files, &message)
    })
    .await
}
