//! 只读数据命令：refs / log / 提交总数 / status / 提交详情 / 贮藏读写 / 文件预览 / 远端 tag（9 条）。
//!
//! 这一组**一条写令牌都不取**：它们最多读 index，不改仓库状态。拿写锁会让
//! 「一边看历史一边暂存」变成互相卡住（用户在变更区来回点就是这个场景）。
//!
//! 唯一的例外是 `get_status`：它会**改后端自己的状态**（巨大仓库降级标记），
//! 但改的是 `AppState` 里的标记位，不是仓库，所以也不取写令牌。

use std::path::Path;

use tauri::State;

use crate::commit;
use crate::error::AppError;
use crate::models::{
    BranchSet, CommitDetail, FilePreview, LogPage, RemoteTagsResult, Stash, StashDetail,
    StatusSnapshot,
};
use crate::preview;
use crate::refs;
use crate::state::AppState;
use crate::status;

use super::{off_thread, require_dir};

/// #8 `get_refs` —— 分支 / 远程分支 / 标签。
#[tauri::command]
pub async fn get_refs(path: String) -> Result<BranchSet, AppError> {
    off_thread(move || refs::get_refs(&path)).await
}

/// #9 `get_log` —— 分页历史（`rev` / `q` / 单文件范围过滤由 git 完成）。
///
/// v0.3.17（计划第 5 条）：新增可选 `filePath` —— 给定时只返回「碰过这个文件」的提交
/// （`git log --follow -- <path>`），**没有新增 IPC 命令**，参数形状向后兼容。
#[tauri::command]
pub async fn get_log(
    path: String,
    skip: u32,
    limit: u32,
    rev: Option<String>,
    q: Option<String>,
    branch: Option<String>,
    file_path: Option<String>,
) -> Result<LogPage, AppError> {
    off_thread(move || {
        crate::log::get_log(
            &path,
            skip,
            limit,
            rev.as_deref(),
            q.as_deref(),
            branch.as_deref(),
            file_path.as_deref(),
        )
    })
    .await
}

/// #9b `get_commit_total` —— 当前分支 HEAD 可达的提交总数（v1.2.12 状态栏用）。
///
/// 只读、不取写令牌（同这一组其他命令）。空仓库 / 取不到给 0，不报错 —— 见
/// [`crate::log::commit_total`] 的注释。
#[tauri::command]
pub async fn get_commit_total(path: String) -> Result<u32, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::log::commit_total(&path)).await
}

/// #10 `get_status` —— 工作区状态。
///
/// - `fast = Some(true)`（v0.9 T05a）：跳过行数统计（`add`/`del` 为 null，
///   `countsPending = true`），用于「切标签」这种要快不要细的场合；
/// - `force_full = Some(true)`：忽略 `fast`（`refreshStatus(true)` / F5 手动刷新）。
///
/// **没有 `-uno` 降级**（v0.4.11）：未跟踪文件永远逐条列出。原来的降级靠
/// 「status 耗时 >3s 就记住这个仓库、下次只读已跟踪」，副作用是把新文件整批藏起来
/// （界面上只剩一条橙色横幅），用户得回命令行 `git add` 才能提交 —— 代价比一次慢刷新大。
/// 「文件太多」现在由显示层兜：变更列表超过 50 行自动切树视图并全部收起。
#[tauri::command]
pub async fn get_status(
    path: String,
    force_full: Option<bool>,
    fast: Option<bool>,
    _state: State<'_, AppState>,
) -> Result<StatusSnapshot, AppError> {
    let skip_counts = fast.unwrap_or(false) && !force_full.unwrap_or(false);
    let target = path;
    off_thread(move || status::snapshot_with(Path::new(&target), skip_counts)).await
}

/// #11 `get_commit_detail` —— 提交元信息 + 文件清单。
#[tauri::command]
pub async fn get_commit_detail(path: String, hash: String) -> Result<CommitDetail, AppError> {
    off_thread(move || commit::get_commit_detail(&path, &hash)).await
}

/// #12 `get_stash_list` —— 贮藏列表。
#[tauri::command]
pub async fn get_stash_list(path: String) -> Result<Vec<Stash>, AppError> {
    off_thread(move || crate::stash::get_stash_list(&path)).await
}

/// #13 `get_stash_detail` —— 单条贮藏详情。
#[tauri::command]
pub async fn get_stash_detail(path: String, index: u32) -> Result<StashDetail, AppError> {
    off_thread(move || crate::stash::get_stash_detail(&path, index)).await
}

/// #13b `read_file_preview` —— 读一个文件的**内容预览**（v0.3.1，变更区右栏用）。
///
/// 只读命令，**不取写锁**：它最多跑一条 `git cat-file _s/blob`（不刷新 index）
/// 或一次 `fs::read`，不写任何东西；拿写锁会让「用户一边预览一边暂存另一个文件」
/// 变成互相卡住。
#[tauri::command]
pub async fn read_file_preview(
    path: String,
    file_path: String,
    staged: bool,
) -> Result<FilePreview, AppError> {
    off_thread(move || preview::read(&path, &file_path, staged)).await
}

/// #37 `get_remote_tags` —— 远端有哪些 tag（前端据此给「仅本地」的 tag 打「本地」标）。
///
/// 独立于 `get_refs` 的原因：`get_refs` 在**每次写操作后**都会重拉，
/// 若把网络查询塞进它，等于每点一次暂存都打一次网络。这里单独一条命令 + 进程内缓存：
/// - 成功结果缓存 300s（`state::REMOTE_TAGS_TTL`，v0.9 从 60s 放宽）；
/// - **失败也缓存 30s**（`REMOTE_TAGS_NEGATIVE_TTL`）：离线下每切一次标签就打一次
///   网络（还要等超时）是切换卡顿的隐形来源，宁可 30s 内一律回 `ok:false`；
/// - fetch / pull / push / update_branch / update_all_branches 成功后主动失效（两种条目都清）；
/// - **永不抛错**：没有 remote / 离线 / 超时 一律 `{ names: [], ok: false }`。
#[tauri::command]
pub async fn get_remote_tags(path: String, state: State<'_, AppState>) -> Result<RemoteTagsResult, AppError> {
    require_dir(&path)?;
    if let Some(names) = state.cached_remote_tags(&path) {
        return Ok(RemoteTagsResult { names, ok: true });
    }
    // 负缓存命中：上次刚失败过，30s 内不再打网络（语义与失败那次完全一样）
    if state.remote_tags_failed(&path) {
        return Ok(RemoteTagsResult::default());
    }
    let target = path.clone();
    // `get_remote_tags` 自己就把所有失败降级成 `ok:false`，这里不会 Err
    let result = off_thread(move || Ok::<RemoteTagsResult, AppError>(refs::get_remote_tags(&target))).await?;
    if result.ok {
        state.store_remote_tags(&path, &result.names);
    } else {
        state.store_remote_tags_failure(&path);
    }
    Ok(result)
}
