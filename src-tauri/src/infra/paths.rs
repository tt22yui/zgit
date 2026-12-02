//! 程序数据目录解析：优先「便携模式」（exe 同级 `data/`），不可写时回退系统目录。
//!
//! 三处数据都从这里取：
//! 1. `prefs.json`（Rust 侧偏好）→ `data_dir()`；
//! 2. WebView2 的用户数据（其中含 `localStorage`，也就是前端 `zgit.prefs.v1`）
//!    → `webview_dir()`，通过 `WEBVIEW2_USER_DATA_FOLDER` 指过去；
//! 3. 临时文件 / 迁移探针 → 也用 `data_dir()`，保证「一个目录装下全部」。
//!
//! v0.3.17 起这里还放**仓库目录校验** [`repo_dir`]：原来 `sync` / `history` / `ops` /
//! `ignore` / `preview` / `stash` / `tag` / `branch` 各有一份逐字相同的私有实现。
//! 落在本文件而不是 `repo.rs`：`repo.rs` 已经背着 clone / probe / snapshot 那一大坨，
//! 而本文件只依赖 `models` 与 `error`，是「路径解析」最轻的落点。
//!
//! 决策顺序（`pick_data_dir` 是纯函数，可单测）：
//! ```text
//! <exe 所在目录>/data       ← 可写就用它（portable = true）
//! %APPDATA%/zgit            ← 程序目录不可写时回退（保持旧行为）
//! <系统临时目录>/zgit        ← 两者都不可用时兜底
//! ```
//!
//! 为什么值得这么做：U 盘 / 绿色版场景下用户期望「拷走目录就带走全部数据」；
//! 而装在 `C:\Program Files` 时那里通常不可写，必须能安静地退回 `%APPDATA%`。
//!
//! **macOS 走另一条链**（[`pick_data_dir_mac`]）：
//! ```text
//! ~/Library/Application Support/zgit   ← 固定用它
//! <系统临时目录>/zgit                   ← 拿不到 HOME / 不可写时降级（并在文案里写明是异常）
//! ```
//!
//! 便携探测在 mac 上**必须**去掉：exe 在 `.app` 包里
//! （`/Applications/ZGit.app/Contents/MacOS/zgit`），而 `Contents/MacOS` 通常对当前
//! 用户可写 —— 一旦命中便携模式，`prefs.json` 就被写进 app 包内部，用户换新版把旧包
//! 拖进废纸篓时数据全丢；往签名 bundle 里写文件还可能破坏封套，系统直接报「已损坏」。
//! 便携能力本身没删：mac 上想便携就设 `ZGIT_DATA_DIR`（显式逃生口）。
//!
//! 两条链的决策都是**平台无关纯函数**（注入 `writable`），所以 mac 的那套规则
//! 在 Windows 上也能跑单测 —— CI 里只有一台机器，mac 分支不能靠 `cfg` 才验证得到。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::error::AppError;
use crate::models::DataDirInfo;

/// 数据目录的来源（决定「便携」标记与回退原因文案）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirSource {
    /// `<exe 目录>/data` —— 便携模式（仅 Windows）
    Exe,
    /// 系统用户目录 —— Windows `%APPDATA%/zgit`，macOS `~/Library/Application Support/zgit`
    AppData,
    /// 系统临时目录 —— 最后的兜底（只在极端环境出现）
    Temp,
    /// 被环境变量 `ZGIT_DATA_DIR` 显式指定（测试 / 调试用）
    Override,
}

/// 一次解析的结果。
#[derive(Debug, Clone)]
pub struct DataDirPlan {
    /// 选中的目录（未做 `create_dir_all`，由调用方按需创建）
    pub dir: PathBuf,
    pub source: DirSource,
    /// 非便携时的原因（写进 `get_data_dir` 的 `fallbackReason`，也打到 stderr）
    pub fallback_reason: Option<String>,
}

impl DataDirPlan {
    /// 是否真的用上了 exe 同级目录。
    pub fn portable(&self) -> bool {
        self.source == DirSource::Exe
    }
}

/// 便携目录名（exe 同级）。
pub const DATA_DIR_NAME: &str = "data";
/// WebView2 子目录名。
pub const WEBVIEW_DIR_NAME: &str = "webview";
/// 日志子目录名（`<data>/logs`）。
pub const LOG_DIR_NAME: &str = "logs";
/// 回退目录名（`%APPDATA%/zgit`、`~/Library/Application Support/zgit`、`<temp>/zgit`）。
const FALLBACK_DIR_NAME: &str = "zgit";

/* ------------------------ 仓库目录（v0.3.17） ------------------------ */

/// 把前端传来的仓库路径变成可用的目录：必须是**已存在的目录**，否则 [`AppError::path_missing`]。
///
/// v0.3.17：这原来是 `sync` / `history` / `ops` / `ignore` / `preview` / `stash` /
/// `tag` / `branch` 八个模块各自一份的**私有逐字相同**实现（体检报告列出的第二处
/// 八份合一）。合并是纯移动：签名 `fn(&str) -> Result<PathBuf, AppError>`、返回值、
/// `PATH_MISSING` 的码与 detail（原样塞 `repo`）都没有变，IPC 层不感知。
///
/// 不在这里做 `canonicalize`：那会把符号链接 / 大小写按磁盘实际情况改写，
/// 与前端持有的标签路径拼写对不上（`sameRepo` 比的是字符串形态）。
pub fn repo_dir(repo: &str) -> Result<PathBuf, AppError> {
    let dir = PathBuf::from(repo);
    if !dir.is_dir() {
        return Err(AppError::path_missing(repo));
    }
    Ok(dir)
}

/* ------------------------------ 纯函数部分 ------------------------------ */

/// 取 exe 的父目录；`current_exe()` 不可用时回退 `cwd`（**不 panic**）。
pub fn exe_dir_from(current_exe: Option<&Path>, cwd: &Path) -> PathBuf {
    match current_exe.and_then(|exe| exe.parent()) {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => cwd.to_path_buf(),
    }
}

/// 纯决策：给定「exe 父目录」「APPDATA」「可写判定」算出数据目录。
///
/// `writable` 由调用方注入（生产用 [`probe_writable`]，测试用闭包），
/// 这样单测完全 hermetic —— 不会在 `target/` 或用户目录下真的建目录。
pub fn pick_data_dir(
    exe_parent: &Path,
    appdata: Option<&Path>,
    temp: &Path,
    writable: &dyn Fn(&Path) -> bool,
) -> DataDirPlan {
    let portable = exe_parent.join(DATA_DIR_NAME);
    if writable(&portable) {
        return DataDirPlan { dir: portable, source: DirSource::Exe, fallback_reason: None };
    }

    let reason_portable = format!("程序目录不可写：{}", portable.display());
    if let Some(appdata) = appdata {
        let fallback = appdata.join(FALLBACK_DIR_NAME);
        if writable(&fallback) {
            return DataDirPlan {
                dir: fallback,
                source: DirSource::AppData,
                fallback_reason: Some(reason_portable),
            };
        }
        return DataDirPlan {
            dir: temp.join(FALLBACK_DIR_NAME),
            source: DirSource::Temp,
            fallback_reason: Some(format!(
                "{reason_portable}；%APPDATA% 也不可写：{}",
                fallback.display()
            )),
        };
    }

    DataDirPlan {
        dir: temp.join(FALLBACK_DIR_NAME),
        source: DirSource::Temp,
        fallback_reason: Some(format!("{reason_portable}；且读不到 %APPDATA%")),
    }
}

/// macOS 的数据目录：`<home>/Library/Application Support/zgit`。
///
/// 平台无关（只吃一个 `home`），所以这条 mac 规则在 Windows 上也能单测。
/// `home` 缺失 / 空串 → `None`（调用方据此降级，不 panic）。
pub(crate) fn mac_app_support_dir(home: Option<&Path>) -> Option<PathBuf> {
    let home = home?;
    if home.as_os_str().is_empty() {
        return None;
    }
    Some(
        home.join("Library")
            .join("Application Support")
            .join(FALLBACK_DIR_NAME),
    )
}

/// macOS 的数据目录决策（纯函数，任何平台都能跑单测）。
///
/// 与 [`pick_data_dir`] 只差一件事，但很关键：**不探测 exe 同级目录**。
///
/// ```text
/// ~/Library/Application Support/zgit   ← 可写就用它（DirSource::AppData）
/// <系统临时目录>/zgit                   ← 拿不到 HOME / 不可写时降级（文案写明是异常）
/// ```
///
/// `exe_parent` 不参与判定，只用来在回退原因里说清「为什么没用便携目录」——
/// 这段文案会原样显示在设置页的「数据目录」旁，是用户唯一能看到线索的地方，
/// 所以既不能提 `%APPDATA%`（mac 上没这个概念），也要说清 portable 该怎么开。
pub fn pick_data_dir_mac(
    exe_parent: &Path,
    home: Option<&Path>,
    temp: &Path,
    writable: &dyn Fn(&Path) -> bool,
) -> DataDirPlan {
    let portable = exe_parent.join(DATA_DIR_NAME);
    match mac_app_support_dir(home) {
        Some(dir) => {
            if writable(&dir) {
                return DataDirPlan {
                    dir,
                    source: DirSource::AppData,
                    fallback_reason: Some(format!(
                        "macOS 的数据固定放在 ~/Library/Application Support/zgit；没有使用便携目录 {}（写进 .app 包内会在升级时丢失，需要便携请设 ZGIT_DATA_DIR）",
                        portable.display()
                    )),
                };
            }
            DataDirPlan {
                dir: temp.join(FALLBACK_DIR_NAME),
                source: DirSource::Temp,
                fallback_reason: Some(format!(
                    "~/Library/Application Support/zgit 不可写：{}；已降级到系统临时目录（重启后可能被清理，请检查家目录权限）",
                    dir.display()
                )),
            }
        }
        // HOME 缺失只会出现在被剥掉环境的极端场景（launchd 之外的注入 / 调试器）。
        // 这里仍以 temp 兜底保证不 panic，但文案必须说清「这是异常降级」——
        // 否则用户看到「数据在 /var/folders/...」会以为是正常行为。
        None => DataDirPlan {
            dir: temp.join(FALLBACK_DIR_NAME),
            source: DirSource::Temp,
            fallback_reason: Some(
                "读不到 HOME，无法定位 ~/Library/Application Support/zgit；已降级到系统临时目录（重启后可能被清理，请用 ZGIT_DATA_DIR 指定数据目录）"
                    .to_string(),
            ),
        },
    }
}

/// 目录是否可写：`create_dir_all` + 写一个探针文件再删掉。
///
/// 只判断 `metadata().permissions()` 不够 —— Windows 上「有目录但无写权限」
/// 与「目录不存在」都要能识别，所以直接试真写。
pub fn probe_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".zgit-write-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/* ------------------------------ 进程内解析 ------------------------------ */

/// 进程内只解析一次（避免每次读偏好都去建探针文件）。
fn plan() -> &'static DataDirPlan {
    static PLAN: OnceLock<DataDirPlan> = OnceLock::new();
    PLAN.get_or_init(|| {
        // 单测里**绝不**碰仓库（`target/` 下）与用户的 `%APPDATA%`：直接给一个
        // 进程专属的临时目录，保证 `cargo test` 不留下任何文件。
        // 真正的目录决策逻辑由 `pick_data_dir` 的注入式单测覆盖（完全 hermetic）。
        if cfg!(test) {
            return test_plan();
        }
        real_plan()
    })
}

/// 生产路径：`ZGIT_DATA_DIR` 覆盖 → 平台决策（[`native_plan`]）。
///
/// `ZGIT_DATA_DIR` 是给测试与排障用的逃生口（与 `ZGIT_HUGE_STATUS_MS` 同一约定）：
/// 设了就用它，不再做可写探测。集成测试靠它避免把 `prefs.json` 写进 `target/`
/// 或用户的 `%APPDATA%`；mac 上也靠它保留「便携」能力。
fn real_plan() -> DataDirPlan {
    if let Some(dir) = override_dir_from(std::env::var_os("ZGIT_DATA_DIR")) {
        eprintln!("[zgit] 数据目录被 ZGIT_DATA_DIR 指定为 {}", dir.display());
        return DataDirPlan {
            dir: PathBuf::from(dir),
            source: DirSource::Override,
            fallback_reason: None,
        };
    }
    let resolved = native_plan();
    eprintln!(
        "{}",
        plan_log_line(&resolved, crate::platform::Platform::current().is_mac())
    );
    resolved
}

/// 启动时打到 stderr 的那一行（纯函数，可单测）。
///
/// 为什么要按来源分三档、而不是「有 fallback_reason 就说回退」：
/// mac 的**正常**路径（`~/Library/Application Support/zgit`）也带着 `fallback_reason`
/// （设置页要解释「为什么数据不在程序目录里」），但它不是「回退」，是设计中的固定位置 ——
/// 每次启动都打「回退到 …」等于暗示出错。只有真正降级到临时目录才算回退。
///
/// Windows 的输出与改造前**逐字一致**（`mac = false` 时永远走后两条分支）。
fn plan_log_line(plan: &DataDirPlan, mac: bool) -> String {
    if mac && plan.source == DirSource::AppData {
        return format!("[zgit] 数据目录 = {}（macOS 固定位置）", plan.dir.display());
    }
    if let Some(reason) = &plan.fallback_reason {
        return format!(
            "[zgit] 数据目录回退到 {}（原因：{reason}）",
            plan.dir.display()
        );
    }
    format!("[zgit] 便携模式：数据目录 = {}", plan.dir.display())
}

/// Windows（以及未显式支持的平台）的决策外壳：只读环境变量 + 调纯函数。
#[cfg(not(target_os = "macos"))]
fn native_plan() -> DataDirPlan {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir());
    let current = std::env::current_exe().ok();
    let exe_parent = exe_dir_from(current.as_deref(), &cwd);
    let appdata = std::env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    pick_data_dir(
        &exe_parent,
        appdata.as_deref(),
        &std::env::temp_dir(),
        &probe_writable,
    )
}

/// macOS 的决策外壳：只读 `HOME`，决策全部交给 [`pick_data_dir_mac`]。
///
/// 特意不读 `APPDATA`（mac 上不存在），也不做便携探测（理由见模块注释）。
#[cfg(target_os = "macos")]
fn native_plan() -> DataDirPlan {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::env::temp_dir());
    let current = std::env::current_exe().ok();
    let exe_parent = exe_dir_from(current.as_deref(), &cwd);
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    pick_data_dir_mac(
        &exe_parent,
        home.as_deref(),
        &std::env::temp_dir(),
        &probe_writable,
    )
}

/// 解析 `ZGIT_DATA_DIR`：`None` / 空串 / 纯空白都视为「未设置」（纯函数，可单测）。
pub(crate) fn override_dir_from(raw: Option<std::ffi::OsString>) -> Option<PathBuf> {
    raw.map(|value| value.to_string_lossy().trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// 单测专用：`<temp>/zgit-test-data/<pid>`（不 create_dir_all，只给路径）。
fn test_plan() -> DataDirPlan {
    DataDirPlan {
        dir: std::env::temp_dir()
            .join("zgit-test-data")
            .join(std::process::id().to_string()),
        source: DirSource::Exe,
        fallback_reason: None,
    }
}

/*
 * v0.3.5：**不再有「旧位置迁移」**。
 *
 * 以前 `prefs.rs` 会在新数据目录没有 `prefs.json` 时，从 `%APPDATA%/zgit`（以及 mac 上
 * `.app` 包内的 `data/`、`<temp>/zgit`）整份复制过来。软件还没上线，不存在的用户不需要照顾，
 * 而这段逻辑反倒制造了一个坑：**删掉 `data/` 不但不是重置，还会把旧数据「搬」回来**
 * （调试首启页时踩到过）。现在 `data/` 就是唯一真相：删了就是空启动。
 *
 * 注意 `%APPDATA%/zgit` 仍然作为**回退目录**存在（`pick_data_dir`）：装在
 * `C://Program Files` 这类不可写位置时数据只能落在那儿，那不是迁移，是归属。
 */

/// 数据根目录（`<exe>/data` 或回退目录）。
pub fn data_dir() -> PathBuf {
    plan().dir.clone()
}

/// WebView2 的用户数据目录（`<data>/webview`）。
pub fn webview_dir() -> PathBuf {
    data_dir().join(WEBVIEW_DIR_NAME)
}

/// 日志目录（`<data>/logs`），**必须跟着便携目录走**。
///
/// 不能直接用 `tauri-plugin-log` 的 `LogDir`：那个固定落在
/// `%LOCALAPPDATA%/<bundle-id>/logs`，便携模式下搬走 exe 就把日志留在机器上了。
/// 顺带 `create_dir_all`：插件写入前目录得存在。
pub fn log_dir() -> PathBuf {
    let dir = data_dir().join(LOG_DIR_NAME);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 启动时清理旧日志：按修改时间从新到旧累加，超过 `max_bytes` 的删掉。
///
/// `tauri-plugin-log` 只有两种轮转策略：`KeepAll`（无限增长）或「到上限丢弃」
/// （丢的正是出事那次）。所以选 `KeepAll` + 自己按总量收口，保证最近的现场一定还在。
pub fn trim_logs(dir: &std::path::Path, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, std::path::PathBuf, u64)> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((meta.modified().ok()?, entry.path(), meta.len()))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut total = 0u64;
    for (index, (_, path, len)) in files.into_iter().enumerate() {
        total = total.saturating_add(len);
        // 索引 0 是最新的那个文件：**无论多大都留下**。单个文件就超上限时若照删，
        // 丢掉的正是出事那次的现场 —— 与本函数「保证最近的现场一定还在」的目的相反。
        if index > 0 && total > max_bytes {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 给前端的 `get_data_dir` 返回值。
///
/// `portable` 只表示「用的是 exe 同级目录」；`ZGIT_DATA_DIR` 覆盖属于「不是便携」，
/// 原因写明是环境变量指定，避免设置里显示成「程序目录不可写」。
pub fn describe() -> DataDirInfo {
    let resolved = plan();
    let reason = if resolved.source == DirSource::Override {
        Some("已用环境变量 ZGIT_DATA_DIR 指定数据目录".to_string())
    } else {
        resolved.fallback_reason.clone()
    };
    DataDirInfo {
        path: crate::repo::to_forward_slashes(&resolved.dir.to_string_lossy()),
        webview_path: webview_path_for_ui(crate::platform::Platform::current()),
        log_path: crate::repo::to_forward_slashes(&log_dir().to_string_lossy()),
        portable: resolved.portable(),
        fallback_reason: reason,
    }
}

/// 设置页要显示的「浏览器数据目录」（见 [`webview_dir`]）。
///
/// 只有 Windows 有「我们把 WebView 的数据目录指到某处」这回事（`init_webview_env` 设
/// `WEBVIEW2_USER_DATA_FOLDER`）；mac 的 WKWebView 数据由系统托管在
/// `~/Library/WebKit/<bundle-id>` 一带，我们既没设置也不该凭空报一条路径 ——
/// 之前这里无条件返回 `<data>/webview`，mac 用户照着去找必然找不到。
///
/// 平台作为**参数**传进来（而不是用 `#[cfg]` 分两套实现）：`cfg` 分支在非目标平台上
/// **不编译**，等于「mac 必须返回空串」这条契约在 Windows 上没有任何保护 ——
/// 谁改成返回 `<data>/webview`，Windows 跑一万遍也发现不了，只有 mac 用户会看到一条
/// 永远不存在的路径。参数化之后，两条断言在任意平台都执行（`Platform` 见 `crate::platform`）。
///
/// 纯函数：只拼路径（`webview_dir()` 走 `plan()` 的 OnceLock），不做可写探测。
pub(crate) fn webview_path_for_ui(platform: crate::platform::Platform) -> String {
    if platform.is_mac() {
        // mac：前端据此整行不渲染（见 `SettingsModal` 的 `showWebviewPath`）
        return String::new();
    }
    crate::repo::to_forward_slashes(&webview_dir().to_string_lossy())
}

/// 设置 WebView2 的用户数据目录（**必须在 `tauri::Builder` 之前调用**）。
///
/// 原因：WebView2 只在**首次创建用户数据目录**时读 `WEBVIEW2_USER_DATA_FOLDER`
/// （以及 `--user-data-dir`），之后即使改环境变量也不会换目录。
/// 而 `tauri::Builder::default().run()` 会立刻创建主窗口 → 创建 WebView2 →
/// 定下目录，所以这一行必须排在 `Builder` 之前（`run()` 的第一行）。
///
/// 目录顺便 `create_dir_all`：WebView2 要求父目录存在，否则会静默回落到默认位置。
#[cfg(target_os = "windows")]
pub fn init_webview_env() {
    let dir = webview_dir();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[zgit] 无法创建 WebView2 数据目录 {}：{e}", dir.display());
        // 建不出来就不设变量：让 WebView2 用它自己的默认目录，至少能起来
        return;
    }
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &dir);
    eprintln!("[zgit] WebView2 用户数据目录 = {}", dir.display());
}

/// 非 Windows 平台不做任何事（WebView2 只存在于 Windows）。
#[cfg(not(target_os = "windows"))]
pub fn init_webview_env() {}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只让指定目录「可写」的假探针（hermetic：不碰文件系统）。
    fn writable_only<'a>(allowed: &'a [PathBuf]) -> impl Fn(&Path) -> bool + 'a {
        move |dir: &Path| allowed.iter().any(|item| item == dir)
    }

    #[test]
    fn exe_dir_falls_back_to_cwd_without_current_exe() {
        let cwd = Path::new("D:/work");
        assert_eq!(exe_dir_from(None, cwd), PathBuf::from("D:/work"));
        // exe 路径没有父目录（极少见）也回退 cwd
        assert_eq!(exe_dir_from(Some(Path::new("zgit.exe")), cwd), PathBuf::from("D:/work"));
        assert_eq!(
            exe_dir_from(Some(Path::new("D:/app/zgit.exe")), cwd),
            PathBuf::from("D:/app")
        );
    }

    #[test]
    fn picks_exe_dir_when_writable() {
        let exe_parent = PathBuf::from("D:/portable");
        let appdata = PathBuf::from("C:/Users/u/AppData/Roaming");
        let portable = exe_parent.join(DATA_DIR_NAME);
        let plan = pick_data_dir(
            &exe_parent,
            Some(&appdata),
            Path::new("C:/Temp"),
            &writable_only(&[portable.clone()]),
        );
        assert_eq!(plan.dir, portable);
        assert_eq!(plan.source, DirSource::Exe);
        assert!(plan.portable());
        assert!(plan.fallback_reason.is_none());
    }

    #[test]
    fn falls_back_to_appdata_when_exe_dir_read_only() {
        let exe_parent = PathBuf::from("C:/Program Files/ZGit");
        let appdata = PathBuf::from("C:/Users/u/AppData/Roaming");
        let fallback = appdata.join("zgit");
        let plan = pick_data_dir(
            &exe_parent,
            Some(&appdata),
            Path::new("C:/Temp"),
            &writable_only(&[fallback.clone()]),
        );
        assert_eq!(plan.dir, fallback);
        assert_eq!(plan.source, DirSource::AppData);
        assert!(!plan.portable());
        let reason = plan.fallback_reason.expect("必须给出回退原因");
        assert!(reason.contains("程序目录不可写"), "reason={reason}");
        assert!(reason.contains("Program Files"), "reason={reason}");
    }

    #[test]
    fn falls_back_to_temp_when_nothing_writable() {
        let exe_parent = PathBuf::from("C:/Program Files/ZGit");
        let appdata = PathBuf::from("C:/Users/u/AppData/Roaming");
        let plan = pick_data_dir(
            &exe_parent,
            Some(&appdata),
            Path::new("C:/Temp"),
            &writable_only(&[]),
        );
        assert_eq!(plan.dir, PathBuf::from("C:/Temp").join("zgit"));
        assert_eq!(plan.source, DirSource::Temp);
        let reason = plan.fallback_reason.expect("必须给出回退原因");
        assert!(reason.contains("程序目录不可写"));
        assert!(reason.contains("%APPDATA% 也不可写"), "reason={reason}");
    }

    #[test]
    fn handles_missing_appdata() {
        let exe_parent = PathBuf::from("C:/Program Files/ZGit");
        let plan = pick_data_dir(
            &exe_parent,
            None,
            Path::new("C:/Temp"),
            &writable_only(&[]),
        );
        assert_eq!(plan.source, DirSource::Temp);
        let reason = plan.fallback_reason.expect("必须给出回退原因");
        assert!(reason.contains("读不到 %APPDATA%"), "reason={reason}");
    }

    #[test]
    fn env_override_wins_over_exe_dir() {
        std::env::set_var("ZGIT_DATA_DIR", "D:/explicit/data");
        let plan = real_plan();
        std::env::remove_var("ZGIT_DATA_DIR");
        assert_eq!(plan.dir, PathBuf::from("D:/explicit/data"));
        assert_eq!(plan.source, DirSource::Override);
        assert!(!plan.portable(), "环境变量指定的目录不算便携模式");
    }

    /// 纯函数层覆盖「空 / 空白 / 正常 / 未设置」——不碰文件系统，hermetic。
    #[test]
    fn override_dir_from_ignores_blank_values() {
        use std::ffi::OsString;
        assert_eq!(override_dir_from(None), None);
        assert_eq!(override_dir_from(Some(OsString::from(""))), None);
        assert_eq!(override_dir_from(Some(OsString::from("   "))), None);
        assert_eq!(
            override_dir_from(Some(OsString::from("  D:/explicit/data  "))),
            Some(PathBuf::from("D:/explicit/data")),
            "首尾空白应被 trim 掉"
        );
    }

    #[test]
    fn probe_writable_detects_real_directory() {
        // 真建在系统临时目录里（不是仓库内），用完自动清理
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("data");
        assert!(probe_writable(&target));
        assert!(target.is_dir());
        // 探针文件不能留下
        let leftovers: Vec<_> = std::fs::read_dir(&target)
            .expect("read_dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert!(leftovers.is_empty(), "探针文件没删干净：{leftovers:?}");
    }

    #[test]
    fn describe_is_forward_slashed_and_consistent() {
        let info = describe();
        assert!(!info.path.is_empty());
        assert!(!info.path.contains('\\'), "path 应为正斜杠：{}", info.path);
        // 浏览器数据目录只有 Windows 有（WebView2 被我们指到 `<data>/webview`）；
        // mac 上 WKWebView 自己管，必须给空串让设置页整行不渲染。
        #[cfg(target_os = "windows")]
        assert_eq!(info.webview_path, format!("{}/webview", info.path));
        #[cfg(not(target_os = "windows"))]
        assert!(
            info.webview_path.is_empty(),
            "非 Windows 不该报 webview 路径：{}",
            info.webview_path
        );
        // 便携与否都必须能给出唯一答案
        if info.portable {
            assert!(info.fallback_reason.is_none());
        }
    }

    /* -------------------- 「浏览器数据目录」契约（G1） -------------------- */

    /// mac 必须给**空串**（前端据此整行不渲染）。
    ///
    /// 这条和下面那条才是「mac 契约」的真正保护：以前只有 `#[cfg(not(windows))]` 里的
    /// 断言，而那段在 Windows 上**不编译**，谁把 mac 改回返回 `<data>/webview` 都没人知道。
    #[test]
    fn mac_webview_path_is_always_empty() {
        assert_eq!(
            webview_path_for_ui(crate::platform::Platform::MacOS),
            "",
            "mac 上不许凭空报一条 webview 路径（WKWebView 由系统托管）"
        );
    }

    /// Windows 必须给 `<data>/webview`，且是正斜杠。
    ///
    /// 只断言「后缀 + 与 `data_dir()` 同源」，不断言绝对路径：单测里 `plan()` 走的是
    /// `test_plan()`（`<temp>/zgit-test-data/<pid>`），写死全路径会在别的机器上飘。
    #[test]
    fn windows_webview_path_is_a_forward_slashed_webview_dir() {
        let path = webview_path_for_ui(crate::platform::Platform::Windows);
        assert!(!path.is_empty(), "Windows 上 webviewPath 不许为空（设置页要显示）");
        assert!(path.ends_with("/webview"), "path={path}");
        assert!(!path.contains('\\'), "path 应为正斜杠：{path}");
        assert_eq!(
            path,
            format!(
                "{}/webview",
                crate::repo::to_forward_slashes(&data_dir().to_string_lossy())
            ),
            "必须与 data_dir() 同源（<data>/webview）"
        );
    }

    #[test]
    fn data_dir_and_webview_dir_are_parent_child() {
        let data = data_dir();
        let webview = webview_dir();
        assert_eq!(webview, data.join(WEBVIEW_DIR_NAME));
        // 重复调用必须稳定（OnceLock 缓存）
        assert_eq!(data_dir(), data);
    }

    /* ------------------------ macOS：数据目录（M01/M02） ------------------------ */

    #[test]
    fn mac_app_support_dir_requires_a_real_home() {
        assert_eq!(
            mac_app_support_dir(Some(Path::new("/Users/alice"))),
            Some(PathBuf::from("/Users/alice/Library/Application Support/zgit"))
        );
        // HOME 缺失 / 空串都当成「定位不到」，由调用方降级（不能拼出 `/Library/...`）
        assert_eq!(mac_app_support_dir(None), None);
        assert_eq!(mac_app_support_dir(Some(Path::new(""))), None);
    }

    /// **本轮修复的核心断言**：mac 上即使 exe 同级目录可写，也必须选 Application Support。
    ///
    /// 探针对 `exe/data` 与 `~/Library/Application Support/zgit` 都返回 true ——
    /// 换成 Windows 那套 `pick_data_dir` 会命中便携模式；mac 的决策必须无视它。
    #[test]
    fn mac_never_picks_a_writable_exe_dir() {
        let exe_parent = PathBuf::from("/Applications/ZGit.app/Contents/MacOS");
        let home = PathBuf::from("/Users/alice");
        let portable = exe_parent.join(DATA_DIR_NAME);
        let app_support = home.join("Library").join("Application Support").join("zgit");
        let plan = pick_data_dir_mac(
            &exe_parent,
            Some(&home),
            Path::new("/var/folders/xx/T"),
            &writable_only(&[portable.clone(), app_support.clone()]),
        );

        assert_eq!(plan.dir, app_support, "必须选 Application Support");
        assert_ne!(plan.dir, portable, "绝不能写进 .app 包内部");
        assert_eq!(plan.source, DirSource::AppData);
        assert!(!plan.portable(), "mac 上没有便携模式，portable 必须为 false");

        let reason = plan.fallback_reason.expect("设置页要能说清为什么没用便携目录");
        assert!(
            !reason.contains("%APPDATA%"),
            "mac 文案不能出现 %APPDATA%：{reason}"
        );
        assert!(reason.contains("Application Support"), "reason={reason}");
        assert!(reason.contains("ZGIT_DATA_DIR"), "要告诉用户便携怎么开：{reason}");
    }

    #[test]
    fn mac_degrades_to_temp_when_home_is_missing() {
        let temp = Path::new("/var/folders/xx/T");
        let plan = pick_data_dir_mac(
            Path::new("/Applications/ZGit.app/Contents/MacOS"),
            None,
            temp,
            &writable_only(&[]),
        );
        assert_eq!(plan.dir, temp.join("zgit"));
        assert_eq!(plan.source, DirSource::Temp);
        let reason = plan.fallback_reason.expect("异常降级必须给出原因");
        assert!(reason.contains("HOME"), "reason={reason}");
        assert!(reason.contains("临时目录"), "reason={reason}");
        assert!(!reason.contains("%APPDATA%"), "reason={reason}");
    }

    #[test]
    fn mac_degrades_to_temp_when_app_support_is_read_only() {
        let temp = Path::new("/var/folders/xx/T");
        let home = Path::new("/Users/alice");
        let plan = pick_data_dir_mac(
            Path::new("/Applications/ZGit.app/Contents/MacOS"),
            Some(home),
            temp,
            // 连 Application Support 都不可写（家目录只读 / 磁盘满）
            &writable_only(&[]),
        );
        assert_eq!(plan.dir, temp.join("zgit"));
        assert_eq!(plan.source, DirSource::Temp);
        let reason = plan.fallback_reason.expect("必须给出回退原因");
        assert!(reason.contains("Application Support"), "reason={reason}");
        assert!(reason.contains("不可写"), "reason={reason}");
        assert!(!reason.contains("%APPDATA%"), "reason={reason}");
    }

    /* ------------------------ 启动日志文案（F3） ------------------------ */

    /// Windows 的两条日志必须与改造前逐字一致（运维照这两个前缀筛日志）。
    #[test]
    fn windows_log_lines_are_unchanged() {
        let portable = DataDirPlan {
            dir: PathBuf::from("D:/portable/data"),
            source: DirSource::Exe,
            fallback_reason: None,
        };
        assert_eq!(
            plan_log_line(&portable, false),
            "[zgit] 便携模式：数据目录 = D:/portable/data"
        );

        let fallback = DataDirPlan {
            dir: PathBuf::from("C:/Users/u/AppData/Roaming/zgit"),
            source: DirSource::AppData,
            fallback_reason: Some("程序目录不可写：C:/Program Files/ZGit/data".to_string()),
        };
        assert_eq!(
            plan_log_line(&fallback, false),
            "[zgit] 数据目录回退到 C:/Users/u/AppData/Roaming/zgit（原因：程序目录不可写：C:/Program Files/ZGit/data）"
        );
    }

    /// mac 的正常路径不许说「回退」——它是设计中的固定位置。
    #[test]
    fn mac_normal_path_logs_neutrally() {
        let plan = DataDirPlan {
            dir: PathBuf::from("/Users/alice/Library/Application Support/zgit"),
            source: DirSource::AppData,
            fallback_reason: Some("macOS 的数据固定放在 ~/Library/Application Support/zgit".to_string()),
        };
        let line = plan_log_line(&plan, true);
        assert!(line.contains("macOS 固定位置"), "line={line}");
        assert!(!line.contains("回退"), "正常路径不该说回退：{line}");
        assert!(!line.contains("%APPDATA%"), "line={line}");
    }

    /// 真正降级到临时目录时才用「回退」，并带上原因。
    #[test]
    fn mac_degraded_path_still_says_fallback_with_reason() {
        let plan = DataDirPlan {
            dir: PathBuf::from("/var/folders/xx/T/zgit"),
            source: DirSource::Temp,
            fallback_reason: Some("读不到 HOME".to_string()),
        };
        let line = plan_log_line(&plan, true);
        assert!(line.contains("回退"), "line={line}");
        assert!(line.contains("读不到 HOME"), "要带上原因：{line}");
    }

    /* ------------------------ 日志轮转（trim_logs） ------------------------ */

    /// 单个文件就超过上限时，**最新的那个也必须留下**。
    ///
    /// 旧实现按「累加超限即删」一刀切，第一个文件（最新的、也就是出事那次的现场）
    /// 会被自己删掉 —— 行为与函数自述完全相反。
    #[test]
    fn trim_logs_always_keeps_the_newest_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        for name in ["a.log", "b.log", "c.log"] {
            std::fs::write(dir.path().join(name), vec![b'x'; 100]).expect("write");
        }
        // 上限比任何一个文件都小：只能保留一个
        trim_logs(dir.path(), 50);
        let left = std::fs::read_dir(dir.path()).expect("read_dir").count();
        assert_eq!(left, 1, "超限时至少要留一个文件（最新的现场）");
    }

    /// 没超上限时一个都不删（含边界：总量正好等于上限）。
    #[test]
    fn trim_logs_keeps_everything_under_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        for name in ["a.log", "b.log", "c.log"] {
            std::fs::write(dir.path().join(name), vec![b'x'; 10]).expect("write");
        }
        trim_logs(dir.path(), 30);
        let left = std::fs::read_dir(dir.path()).expect("read_dir").count();
        assert_eq!(left, 3, "总量等于上限时不该删任何文件");
    }

    /// 目录不存在 / 读不出来时安静返回，不 panic（启动路径不能因此崩）。
    #[test]
    fn trim_logs_is_silent_on_missing_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        trim_logs(&dir.path().join("nope"), 1024);
    }
}
