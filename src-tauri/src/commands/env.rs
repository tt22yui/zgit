//! 环境与偏好：git 探测、偏好读写、最近仓库、SSH 私钥、凭据助手、Git 路径（10 条）。
//!
//! 这些命令的共同点：**它们不需要「仓库」就能工作**（唯一例外是 `test_ssh_key`，
//! 它要一个目录才能解析 remote 名）。写盘只发生在 `set_*` 与最近仓库这几条上，
//! 而且都不是仓库内容 —— 所以除 `set_*` 走 `AppState` 的内部写锁外，这里不取写令牌。

use tauri::State;

use crate::credential::{self, CredentialCheck, CredentialProbe, SystemCredential};
use crate::error::AppError;
use crate::identity::{self, GitIdentity};
use crate::models::{CredentialMeta, GitProbe, Prefs, RecentRepo};
use crate::prefs;
use crate::repo;
use crate::ssh;
use crate::state::AppState;
use crate::system::github_device::{self, DeviceCode, DevicePoll};

use super::{off_thread, require_dir};

/// #1 `probe_git` —— 探测 git（R-1）。结果缓存，切仓库不重复探测。
#[tauri::command]
pub fn probe_git(state: State<'_, AppState>) -> GitProbe {
    if let Some(probe) = state.cached_probe() {
        return probe;
    }
    /*
     * v0.3.9 修复（QA 缺陷 1）：走到这里说明**这次是真的要重新探测**。
     *
     * 启动时的播种（`AppState::new`）会因为「那一刻 exe 不可读」而退回 None
     * （移动盘没挂、被杀软锁住、安装目录正在替换）。不在这里补一次读盘的话，
     * 盘恢复之后点「重新检测」仍然按 PATH 探测、仍然失败 —— 用户只能重启。
     *
     * 只在未命中分支做，所以命中缓存时读盘次数不变。
     */
    state.reseed_git_path();
    let probe = repo::probe();
    // 前端控制台之外再打一行到 stdout：便于 `tauri dev` 时确认 IPC 通路成立
    eprintln!(
        "[zgit] probe_git · found={} · {} · {}",
        probe.found, probe.version, probe.exe_path
    );
    state.cache_probe(&probe);
    probe
}

/// #2 `get_prefs` —— 读偏好（内存缓存）。
#[tauri::command]
pub fn get_prefs(state: State<'_, AppState>) -> Result<Prefs, AppError> {
    Ok(state.prefs())
}

/// #3 `set_prefs` —— 覆盖偏好并落盘。
#[tauri::command]
pub fn set_prefs(prefs: Prefs, state: State<'_, AppState>) -> Result<(), AppError> {
    state.replace_prefs(prefs)?;
    Ok(())
}

/// #42 `set_ssh_key` —— 指定 SSH 私钥（`null` / 空串 = 恢复系统的 `~/.ssh` 默认查找）。
///
/// 只审核「文件存在 + 内容像私钥」，真正能不能用交给 #43 的测试命令。
/// 改完立即生效：下一次 fetch / pull / push 就会带上 `GIT_SSH_COMMAND`。
#[tauri::command]
pub fn set_ssh_key(key: Option<String>, state: State<'_, AppState>) -> Result<Prefs, AppError> {
    state.replace_ssh_key(key)
}

/// #86 `set_git_path` —— 指定 Git 可执行文件（`null` / 空串 = 恢复默认，走 PATH）。
///
/// 为什么需要单独一条命令：`set_prefs` 是整份覆盖，会把后端独占字段（会话 / 巨大工作区）
/// 一起冲掉；而这里只改动一个字段，并且**顺带清掉 git 探测缓存**，
/// 前端随后调一次 `probe_git` 就能拿到新结果。
///
/// 校验在 `git_path::validate` 里：必须是个文件、且 `--version` 输出里有 `git version`。
#[tauri::command]
pub fn set_git_path(path: Option<String>, state: State<'_, AppState>) -> Result<Prefs, AppError> {
    state.replace_git_path(path)
}

/// #43 `test_ssh_key` —— 用指定私钥试连一次远端（`git ls-remote --heads <remote>`）。
///
/// 与 #42 分开：用户可以先测再加，测的时候不影响当前生效的私钥。
/// 必须带一个已打开的仓库（`git` 要有个目录才能解析 remote 名）。
#[tauri::command]
pub async fn test_ssh_key(path: String, repo: String, remote: Option<String>) -> Result<String, AppError> {
    let key = ssh::validate(&path)?;
    require_dir(&repo)?;
    let dir = std::path::PathBuf::from(repo);
    let name = remote.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).unwrap_or_else(|| "origin".to_string());
    off_thread(move || ssh::probe_remote(&dir, &name, &key)).await
}

/// #74 `probe_credential_helper` —— 探测本机 git 的凭据助手（登录表单下方那句提示的数据源）。
///
/// **只读**：不改任何 git 配置。`repo` 为空（clone 场景还没有仓库）时退回临时目录跑，
/// 读到的就是全局 / 系统级配置 —— 那正是「令牌会不会共享给命令行」的答案。
#[tauri::command]
pub async fn probe_credential_helper(repo: Option<String>) -> Result<CredentialProbe, AppError> {
    let path = repo
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    off_thread(move || Ok(credential::probe(path.as_deref()))).await
}

/// #75 `save_credential` —— 把用户名 / 访问令牌交给系统凭据助手（`git credential approve`）。
///
/// 不联网、不改 git 配置；令牌只走 stdin，不进日志也不进错误 `detail`。
/// 成功之后前端会重跑刚才失败的那次推送（`store.retryAfterAuth`）。
///
/// `protocol` 必须来自远端地址本身：助手的键是 `协议 + 主机`，
/// 把 http 远端按 https 存进去，就会「存成功、下次还问」地无限循环。
///
/// `verified` 由调用方声明「这枚令牌刚刚被验证过」（网页授权回来的那条路：后端拿它
/// 问过 `GET /user`）。只有这种情况才把元数据直接记成 `ok`；手填 PAT 传 `None`，
/// 列表里就老老实实写「未验证」，等用户点测试连接再说。
#[tauri::command]
pub async fn save_credential(
    repo: String,
    protocol: String,
    host: String,
    username: String,
    password: String,
    verified: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let path = repo.trim().to_string();
    let dir = if path.is_empty() {
        None
    } else {
        Some(std::path::PathBuf::from(path))
    };
    // 保存成功时把归一化后的协议 / host / username 带回来 —— 元数据要和凭据助手里的键一致。
    let (saved_protocol, saved_host, saved_user) = off_thread(move || {
        credential::save(&protocol, dir.as_deref(), &host, &username, &password)
    })
    .await?;
    // 元数据写失败不该让「登录」本身失败：凭据已经进系统助手了，下一次会重新记。
    let trusted = verified.unwrap_or(false);
    if let Err(e) = state.update_prefs(|prefs| {
        if trusted {
            credential::upsert_verified_meta(prefs, &saved_protocol, &saved_host, &saved_user);
        } else {
            credential::upsert_meta(prefs, &saved_protocol, &saved_host, &saved_user);
        }
    }) {
        ::log::warn!("凭据已保存，但账号元数据写盘失败：{}", e.message);
    }
    Ok(())
}

/// #87 `read_git_identity` —— 读全局署名 + 当前仓库的局部覆盖（账号页）。
#[tauri::command]
pub async fn read_git_identity(repo: Option<String>) -> Result<GitIdentity, AppError> {
    let path = repo
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    off_thread(move || Ok(identity::read(path.as_deref()))).await
}

/// #88 `write_git_identity` —— 写全局署名（`git config --global`），返回写入后的结果。
#[tauri::command]
pub async fn write_git_identity(name: String, email: String) -> Result<GitIdentity, AppError> {
    off_thread(move || identity::write(&name, &email)).await
}

/// #89 `list_credentials` —— 账号页的凭据列表（只有元数据，没有令牌）。
#[tauri::command]
pub fn list_credentials(state: State<'_, AppState>) -> Vec<CredentialMeta> {
    state.prefs().credentials
}

/// #90 `forget_credential` —— 从系统助手删除一条凭据 + 移除元数据。
#[tauri::command]
pub async fn forget_credential(
    repo: Option<String>,
    protocol: String,
    host: String,
    username: String,
    state: State<'_, AppState>,
) -> Result<Vec<CredentialMeta>, AppError> {
    let path = repo
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    let meta_host = host.clone();
    off_thread(move || credential::forget(&protocol, path.as_deref(), &host, &username)).await?;
    state.update_prefs(|prefs| {
        credential::remove_meta(prefs, &meta_host);
    })?;
    Ok(state.prefs().credentials)
}

/// #91 `check_credential` —— 测试连接：助手里有这条吗 + 站点的令牌还有效吗。
///
/// 结果会写回元数据的 `status` / `checkedAt`；**网络失败返回 `unknown` 而不是报错**。
#[tauri::command]
pub async fn check_credential(
    repo: Option<String>,
    protocol: String,
    host: String,
    username: String,
    state: State<'_, AppState>,
) -> Result<CredentialCheck, AppError> {
    let path = repo
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    let meta_host = host.clone();
    let result = off_thread(move || Ok(credential::check(&protocol, path.as_deref(), &host, &username)))
        .await?;
    if let Err(e) = state.update_prefs(|prefs| {
        credential::mark_meta(prefs, &meta_host, &result.status);
    }) {
        ::log::warn!("校验结果没能写盘：{}", e.message);
    }
    Ok(result)
}

/// #94 `scan_system_credentials` —— 扫系统凭据库里的 git 记录（设置 → 账号「从系统凭据导入」）。
///
/// **只读**：不改 git 配置、不写任何文件、不联网。
/// 返回里**没有令牌** —— 后端只是用 `fill` 确认「这条能不能读出来」，令牌当场丢弃。
///
/// 动机：`prefs.json` 里的元数据只有 ZGit 自己保存过才有，于是命令行时代留下的凭据
/// 在设置页里完全看不见（实测：本机凭据管理器有 4 条，列表是空的）。
#[tauri::command]
pub async fn scan_system_credentials(repo: Option<String>) -> Result<Vec<SystemCredential>, AppError> {
    let path = repo
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from);
    off_thread(move || Ok(credential::scan_system(path.as_deref()))).await
}

/// #95 `import_system_credentials` —— 把选中的站点补进元数据表，返回新的列表。
///
/// 只写元数据，**不动凭据本身**（令牌本来就躺在助手里，连写都不用写）。
/// 这里**重扫一次**而不是信任前端传回来的协议 / 用户名：前端「看到过」不构成写入依据，
/// 只有「现在这条还在、还读得出来」才写。
///
/// 写进去的状态是「未验证」（`upsert_meta`）—— 我们确实没问过站点这枚令牌还活着没，
/// 想知道就点一次「测试连接」。
#[tauri::command]
pub async fn import_system_credentials(
    hosts: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<CredentialMeta>, AppError> {
    let wanted: Vec<String> = hosts
        .iter()
        .map(|host| credential::normalize_host(host))
        .filter(|host| !host.is_empty())
        .collect();
    if wanted.is_empty() {
        return Ok(state.prefs().credentials);
    }
    let found = off_thread(move || Ok(credential::scan_system(None))).await?;
    state.update_prefs(|prefs| {
        for item in &found {
            if !item.readable {
                continue;
            }
            if !wanted.iter().any(|host| host.eq_ignore_ascii_case(&item.host)) {
                continue;
            }
            credential::upsert_meta(prefs, &item.protocol, &item.host, &item.username);
        }
    })?;
    Ok(state.prefs().credentials)
}

/// #92 `github_device_start` —— 申请 GitHub 设备码（登录弹窗「使用网页授权」第一步）。
///
/// 返回里有给用户看的 8 位码与要打开的页面；`device_code` 只在后续轮询里用。
#[tauri::command]
pub async fn github_device_start() -> Result<DeviceCode, AppError> {
    off_thread(github_device::start_device_flow).await
}

/// #93 `github_device_poll` —— 轮询一次「网页上授权好了吗」。
///
/// **不报错**：`pending` 是正常中间态，网络抖动也该由前端决定「再问一次」，
/// 而不是弹一个错误框把整屏清掉。
#[tauri::command]
pub async fn github_device_poll(device_code: String) -> Result<DevicePoll, AppError> {
    off_thread(move || Ok(github_device::poll_device_flow(&device_code))).await
}

/// #4 `list_recent_repos` —— 最近打开列表（`exists` 实时校正）。
#[tauri::command]
pub fn list_recent_repos(state: State<'_, AppState>) -> Result<Vec<RecentRepo>, AppError> {
    Ok(state.recent_repos())
}

/// #5 `forget_recent_repo` —— 从最近列表移除，返回移除后的列表。
#[tauri::command]
pub fn forget_recent_repo(path: String, state: State<'_, AppState>) -> Result<Vec<RecentRepo>, AppError> {
    let mut recents = state.forget_recent(&path)?;
    prefs::refresh_exists(&mut recents);
    Ok(recents)
}
