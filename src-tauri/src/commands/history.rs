//! 历史列表右键：提交级写操作（13 条）。
//!
//! 全部走 `BusyKind::HistoryOp`：它们都是「一次行内动作」，不必为每个动作
//! 再造一个 busy 文案；前端也只需要一种「处理中…」态。
//!
//! 冲突 / 脏工作区由 [`crate::history`] 直接返回 `OPERATION_CONFLICT` /
//! `WORKTREE_DIRTY`，命令层不做判断（错误码是唯一契约）。
//!
//! 三条只读例外：`commit_message`（读提交正文）、`merge_preview`（算双方差额），
//! 它们不拿写锁；其余十条都是写命令。

use tauri::State;

use crate::error::AppError;
use crate::models::{self, ResetMode, UndoCommitResult};
use crate::state::{AppState, BusyKind};

use super::{off_thread, require_dir};

/// #51 `create_tag` —— 在指定提交上打标签（有说明 → 附注标签，无说明 → 轻量标签）。
///
/// `message` 省略或全是空白时完全是老行为（`git tag <tag> <rev>`）；
/// 有说明才走 `git tag -a -m <msg>` —— 分叉在 [`crate::history::create_tag`] 里，
/// 命令层只负责透传（错误码是唯一契约）。
#[tauri::command]
pub async fn create_tag(
    path: String,
    tag: String,
    rev: String,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::create_tag(&path, &tag, &rev, message.as_deref())).await
}

/// #52 `create_patch` —— 导出一条或多条提交的补丁到 `dir`。
///
/// `revs` 是提交 hash 列表（前端按列表行序：新 → 旧传）；连续线性区间走一次
/// `format-patch <oldest>^..<newest>`，否则逐条 `-1` 导出。返回生成的文件名列表。
#[tauri::command]
pub async fn create_patch(
    path: String,
    revs: Vec<String>,
    dir: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::create_patch(&path, &revs, &dir)).await
}

/// #53 `revert_commit` —— `git revert --no-edit <hash>...`（顺序由调用方决定）。
#[tauri::command]
pub async fn revert_commit(path: String, hashes: Vec<String>, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::revert_commit(&path, &hashes)).await
}

/// #54 `reset_to` —— `git reset --mixed|--hard <hash>`（v0.3.1：模式由弹窗里选）。
#[tauri::command]
pub async fn reset_to(
    path: String,
    hash: String,
    mode: ResetMode,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::reset_to(&path, &hash, mode)).await
}

/// #54b `undo_last_commit` —— 撤销最近一次提交（`git reset --soft HEAD^`）。
///
/// 改动退回**暂存区**、工作区文件不动；初始提交会明确报错。
#[tauri::command]
pub async fn undo_last_commit(
    path: String,
    state: State<'_, AppState>,
) -> Result<UndoCommitResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::undo_last_commit(&path)).await
}

/// #55 `checkout_commit` —— `git checkout <hash>`（游离 HEAD）。
#[tauri::command]
pub async fn checkout_commit(path: String, hash: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::checkout_commit(&path, &hash)).await
}

/// #56 `amend_message` —— 改写某条提交的说明文字。
///
/// `hash` 是 HEAD 时走 `git commit --amend -m`；是 HEAD 的祖先时走
/// 「detach → amend → rebase --onto」重放后缀（详见 `history::amend_message`）。
#[tauri::command]
pub async fn amend_message(
    path: String,
    hash: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::amend_message(&path, &hash, &message)).await
}

/// #60 `commit_message` —— 读一条提交的完整提交信息（`git log -1 --format=%B`）。
///
/// 「修改提交信息」弹窗用它回填：列表里的 `Commit.msg` 只有标题（`%s`），
/// 拿标题回填会把正文截掉。只读，不拿写锁。
#[tauri::command]
pub async fn commit_message(path: String, rev: String) -> Result<String, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::history::commit_message(&path, &rev)).await
}

/// #57 `cherry_pick` —— `git cherry-pick <hash>...`（多提交按传入顺序依次拣选）。
#[tauri::command]
pub async fn cherry_pick(path: String, hashes: Vec<String>, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::cherry_pick(&path, &hashes)).await
}

/// #57b `squash_commits` —— 把选中的连续未推送提交压缩成一条新提交（会改写历史）。
#[tauri::command]
pub async fn squash_commits(
    path: String,
    hashes: Vec<String>,
    message: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::squash_commits(&path, &hashes, &message)).await
}

/// #58 `merge_commit` —— `git merge --no-edit <hash>`。
#[tauri::command]
pub async fn merge_commit(path: String, hash: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::merge_commit(&path, &hash)).await
}

/// #72 `merge_preview` —— 合并前算双方差额（只读）。
///
/// 不加写锁：只跑 `rev-list --count`，不碰工作区与索引。
/// 也不做脏工作区检查 —— 预览该在用户最需要看数字的时候能给出来。
#[tauri::command]
pub async fn merge_preview(
    path: String,
    name: String,
    _state: State<'_, AppState>,
) -> Result<models::MergePreview, AppError> {
    require_dir(&path)?;
    off_thread(move || crate::history::merge_preview(&path, &name)).await
}

/// #73 `merge_branch` —— `git merge --no-edit <branch>`（带写锁）。
///
/// 与 #58 的区别：这里按**分支名**合并（标题留 `Merge branch 'feat'`），
/// 并且会防「同名 tag 劫持分支」的歧义（详见 `history::merge_target`）。
#[tauri::command]
pub async fn merge_branch(
    path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<models::MergeResult, AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::merge_branch(&path, &name)).await
}

/// #59 `rebase_onto` —— `git rebase <hash>`。
#[tauri::command]
pub async fn rebase_onto(path: String, hash: String, state: State<'_, AppState>) -> Result<(), AppError> {
    require_dir(&path)?;
    let _token = state.try_begin_write(BusyKind::HistoryOp)?;
    off_thread(move || crate::history::rebase_onto(&path, &hash)).await
}
