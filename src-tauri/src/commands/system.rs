//! 本机打开 / 数据目录 / 版本 / 更新 / 退出（6 条）。
//!
//! 这一组是「应用级」命令：没有一条需要写锁 ——
//! - `open_in_shell`：拉外部程序，不改仓库；
//! - `get_data_dir` / `app_version`：纯读；
//! - `check_update` / `install_update`：走网络与文件下发，属于进程级动作；
//! - `quit_app`：交棒给替换器。

use crate::error::AppError;
use crate::models::{DataDirInfo, ShellKind, ToolProbeRequest, ToolProbeResult};
use crate::paths;
use crate::shell;
use crate::system::tools;
use crate::update;

use super::off_thread;

/// #30 `open_in_shell` —— 资源管理器 / 终端 / 编辑器（P0-12、R-9）。
///
/// v0.3：`program` 为设置里选定的程序路径（`None` / 空串 = 一期固定行为）。
/// 不加写锁：拉起外部程序不修改仓库。
#[tauri::command]
pub async fn open_in_shell(
    path: String,
    kind: ShellKind,
    program: Option<String>,
) -> Result<(), AppError> {
    off_thread(move || shell::open(&path, kind, program.as_deref())).await
}

/// #42 `probe_tools` —— 「工具」页：一次批量问「本机装了什么」（v1.3）。
///
/// 入参是前端算好的候选表（`src/lib/tools.ts::probeRequest`），这里只负责碰盘。
/// 走 `off_thread`：每条候选都要 `stat` 一次，动辄几十次，不能在异步线程上做同步 IO。
///
/// 只有**进程级**失败（`spawn_blocking` 挂了）才返回 Err —— 前端拿到 Err 会保持
/// 「还没探过」的状态（三组照旧全列），而不是把下拉清空。没装某个程序不是错误。
#[tauri::command]
pub async fn probe_tools(items: Vec<ToolProbeRequest>) -> Result<Vec<ToolProbeResult>, AppError> {
    off_thread(move || Ok(tools::probe(&items))).await
}

/// #36 `get_data_dir` —— 程序数据实际落在哪（便携模式自检 / 设置 → 关于显示）。
///
/// 只读、无锁、瞬时返回：`paths` 里的解析结果在进程内已用 `OnceLock` 缓存。
#[tauri::command]
pub fn get_data_dir() -> DataDirInfo {
    paths::describe()
}

/// #38 `app_version` —— 程序版本（编译期 `CARGO_PKG_VERSION`）。
///
/// 不在前端写死：版本号散在 `Cargo.toml` / `tauri.conf.json` / `package.json` 里，
/// 在前端再抄一份迟早对不上（现状里状态栏和「关于」页都还印着 `v0.1.0`）。
#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// #39 `check_update` —— 拉 GitHub Releases 上的清单，判断有没有新版本。
///
/// 走 `spawn_blocking`：HTTP 是阻塞的，网络不通时会挂住，
/// 不能占着 Tauri 的异步线程。
#[tauri::command]
pub async fn check_update() -> Result<Option<update::UpdateInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        update::check_with_timeout(env!("CARGO_PKG_VERSION").to_string())
            .unwrap_or_else(|| Err("更新服务器响应超时，稍后再试".to_string()))
    })
    .await
    .map_err(|err| format!("检查更新失败：{err}"))?
}

/// #40 `install_update` —— 下载 + 校验 + 起替换器。返回新版本号，调用方随后要调 `quit_app`。
///
/// 这里**不自己退出**：先让前端把「正在重启」显示出来，再退出，
/// 否则用户会看到窗口毫无征兆地消失。
///
/// 下载过程中每 256KB 发一次 `update:progress`（`{ phase, copied, total }`）。
/// 为什么要发：包是 20MB 级的 exe，走公网要好几秒，期间界面只有一个
/// 「处理中…」——用户完全不知道是在下载、卡住、还是已经挂了。
#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Emitter;
        let current = env!("CARGO_PKG_VERSION").to_string();
        let info = update::check(&current)?
            .ok_or_else(|| "已经是最新版本了".to_string())?;

        // 事件名与前端 `ipc.onUpdateProgress` 对齐；发失败只丢一次进度，不影响安装
        let emitter = app.clone();
        let mut report = move |progress: update::UpdateProgress| {
            let _ = emitter.emit("update:progress", &progress);
        };
        let staged = update::stage_with_progress(&info, &mut report)?;
        update::launch_replacer(&staged)?;
        // 最后一段：替换器已经起来了，告诉界面可以把条子画满、准备重启
        report(update::UpdateProgress { phase: "launch", copied: info.size, total: info.size });
        Ok(info.version)
    })
    .await
    .map_err(|err| format!("安装更新失败：{err}"))?
}

/// #41 `quit_app` —— 交棒给替换器。替换器一直在等本进程结束。
#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    // 走标准退出流程（会触发 `Exit` 事件、走完 WebView2 的清理），
    // 而不是 `std::process::exit` —— 后者会把 WebView2 的临时目录留成残余。
    app.exit(0);
}
