//! 单实例约束（v0.3.17，计划散条「只支持一个窗口启动，启动多个主进程时给个错误提示」）。
//!
//! **2026-11-24 调整**：那个「给个错误提示」被去掉了。第二个进程只写一个聚焦信号就退出，
//! 用户二次双击图标看到的是「已有窗口直接到前台」，而不是「先看到一个要点确定的对话框」。
//! 提示框本身不承担任何正确性职责——单实例的保证来自下面的文件锁，不来自用户读没读那句话。
//!
//! ## 为什么必须有这一层
//!
//! 两个 `zgit.exe` 同时跑会撞三样东西，其中两样是**数据风险**而不只是体验问题：
//!
//! 1. `data/prefs.json`：`AppState` 里的 `write_lock` 是 **进程内** 的 tokio Mutex，
//!    跨进程一点作用都没有。两份进程各自启动时读一份快照、之后各自整份写回 ——
//!    后写的那份会把对方刚改的东西（主题 / 最近仓库 / SSH 私钥 / 标签会话）**整段覆盖**。
//!    `prefs::write_to` 的原子写（temp + rename）只保证「文件不会是半截 JSON」，
//!    挡不住「后写的整份盖掉前一份」。
//! 2. WebView2 用户数据目录（`WEBVIEW2_USER_DATA_FOLDER` 被指到同一个 `data/webview`）：
//!    那里面装着前端的 `localStorage`（`zgit.prefs.v1` 等）。两个浏览器进程共用一个
//!    用户数据目录是 WebView2 明确不支持的做法，先起的那个会持有目录锁，后起的要么
//!    起不来、要么把缓存写坏。
//! 3. `logs/zgit.log`：两边都在追加，日志互相穿插（只是可读性问题，不影响正确性）。
//!
//! ## 方案（零新依赖）
//!
//! 用 **数据目录里的一个锁文件 + `std::fs::File::try_lock`**（Rust 1.89 起进标准库，
//! 本仓库 `rustc 1.96`）。进程活着期间一直持有这把锁，退出（含被强杀）时由内核释放，
//! 不会留下「上次崩了所以这次永远起不来」的僵尸锁 —— 这是选它而不是「写 pid 文件」的
//! 关键理由。
//!
//! 被否掉的方案：
//! - **固定端口占位**（绑 `127.0.0.1:<port>`）：零依赖也能用，但会真占一个端口，
//!   且端口被别的程序占着时会**误判**成「已有实例」，把一个正常启动挡在门外；
//! - **`tauri-plugin-single-instance`**：最省事，还能直接聚焦已有窗口，但要新增 Cargo
//!   依赖（本机 registry 缓存里没有该 crate，离线装不上）；
//! - **Windows 具名互斥 + POSIX `flock` 分平台手写**：结果与 `try_lock` 等价，却多两份
//!   `cfg` 代码和两套错误语义 —— 标准库已经把这件事做完了。
//!
//! ## 聚焦已有窗口（跨进程，零依赖）
//!
//! 第二个进程不可能直接操作第一个进程的窗口，所以走一个**信号文件**：
//! 第二个进程在数据目录里放一个 `zgit.focus`，已经在跑的实例起了一个 400ms 的轮询线程，
//! 看到它就删掉并把主窗口 `unminimize + show + set_focus`。轮询只是一次 `remove_file`
//! （`NotFound` 就继续睡），开销可以忽略。
//!
//! 为什么不做「第二个进程直接把窗口拉到前台」：那需要按窗口标题找 HWND（Windows）/
//! 走 `NSRunningApplication`（macOS），既要新依赖又要两套平台代码，而用户看到的效果
//! 是同一个 —— 他点图标，窗口就出现在眼前。

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use tauri::{AppHandle, Manager};

/// 锁文件（数据目录内）。**进程活着期间一直持有**，不要手动删它。
const LOCK_NAME: &str = "zgit.instance.lock";
/// 「请把窗口拉到前台」的信号文件。第二个进程写、第一个进程消费后删掉。
const FOCUS_NAME: &str = "zgit.focus";
/// 轮询间隔：人点完图标到看见窗口的延迟上限就在这个量级，不必更密。
const POLL_INTERVAL: Duration = Duration::from_millis(400);

/// 锁的持有者。**不要提前 drop** —— 一 drop 锁就释放，第二个进程就能进来了。
pub struct Guard {
    _file: File,
}

fn lock_path(dir: &Path) -> PathBuf {
    dir.join(LOCK_NAME)
}

fn focus_path(dir: &Path) -> PathBuf {
    dir.join(FOCUS_NAME)
}

/// 在 `dir` 上尝试成为唯一实例（显式目录版，便于单测）。
///
/// - `Ok(Some(guard))`：拿到了，调用方必须让它活到进程结束（见 [`hold`]）；
/// - `Ok(None)`：已有实例在跑；
/// - `Err(_)`：锁文件建不出来（只读目录 / 权限）—— 调用方应当**降级为不检测**，
///   绝不能因为「防重复」而让主程序起不来。
pub fn acquire_at(dir: &Path) -> io::Result<Option<Guard>> {
    std::fs::create_dir_all(dir)?;
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(lock_path(dir))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(Guard { _file: file })),
        Err(TryLockError::WouldBlock) => Ok(None),
        // 平台不支持 / 文件系统不支持锁：按「没法判断」处理，交给调用方降级
        Err(TryLockError::Error(e)) => Err(e),
    }
}

/// 在当前数据目录上尝试成为唯一实例。
pub fn acquire() -> io::Result<Option<Guard>> {
    acquire_at(&crate::paths::data_dir())
}

/// 把 guard 留在进程生命周期里。
///
/// 必须这么放：`Guard` 一旦被 drop，文件锁立刻释放，第二个进程就能拿到锁进来了。
/// 放进 `OnceLock` 而不是「调用方拿变量」是为了让它**不依赖任何函数栈帧**存活。
pub fn hold(guard: Guard) {
    static HELD: OnceLock<Guard> = OnceLock::new();
    let _ = HELD.set(guard);
}

/// 第二个进程用：给已在跑的实例留一条「请把窗口拿到前台」的信号。
pub fn request_focus_at(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(focus_path(dir), b"1")
}

/// 第二个进程用（当前数据目录版）。
pub fn request_focus() -> io::Result<()> {
    request_focus_at(&crate::paths::data_dir())
}

/// 消费一次聚焦信号：有就删掉并返回 `true`（纯文件语义，可单测）。
pub fn take_focus_request_at(dir: &Path) -> bool {
    matches!(std::fs::remove_file(focus_path(dir)), Ok(()))
}

/// 已在跑的实例：起一个轮询线程，收到信号就把主窗口拉到前台。
///
/// 线程不设退出条件：进程结束时它跟着消失（`std::process::exit` / 窗口全关后退出都由
/// OS 回收）。为此加一套 `RunEvent::Exit` + `AtomicBool` 只会多两条容易忘记维护的路径。
pub fn watch_focus_requests(app: AppHandle) {
    let dir = crate::paths::data_dir();
    // 先清掉上一轮可能残留的信号（上次可能恰好在「写完信号」和「被消费」之间被强杀）
    let _ = std::fs::remove_file(focus_path(&dir));
    std::thread::spawn(move || loop {
        std::thread::sleep(POLL_INTERVAL);
        if !take_focus_request_at(&dir) {
            continue;
        }
        if let Some(window) = app.get_webview_window("main") {
            // 顺序有讲究：先取消最小化（否则 set_focus 对最小化窗口无效），再显示，最后聚焦
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 同一个目录第二次 `acquire_at` 必须拿不到锁（这就是「第二个进程」的判据）。
    #[test]
    fn second_acquire_on_same_dir_is_refused_until_first_drops() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = acquire_at(dir.path()).expect("第一次应成功").expect("第一次应拿到锁");
        assert!(
            acquire_at(dir.path()).expect("第二次不该报错").is_none(),
            "锁被持有时必须拒绝第二个实例"
        );
        drop(first);
        // 释放之后又能拿到 —— 这正是「进程被强杀也不会留僵尸锁」的保证
        assert!(
            acquire_at(dir.path()).expect("释放后应成功").is_some(),
            "锁释放后应能重新获取"
        );
    }

    /// 不同目录互不影响（两个便携副本各带一份 data/ → 各自都能开）。
    #[test]
    fn different_dirs_do_not_share_the_lock() {
        let one = tempfile::tempdir().expect("tempdir");
        let two = tempfile::tempdir().expect("tempdir");
        let guard = acquire_at(one.path()).expect("应成功").expect("应拿到");
        assert!(acquire_at(two.path()).expect("应成功").is_some(), "另一个目录不该被牵连");
        drop(guard);
    }

    /// 聚焦信号是「一次性」的：消费一次之后就没了（不会反复把窗口抢到前台）。
    #[test]
    fn focus_request_is_consumed_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(!take_focus_request_at(dir.path()), "没有信号时不该误报");
        request_focus_at(dir.path()).expect("写信号");
        assert!(take_focus_request_at(dir.path()), "第一次应消费到");
        assert!(!take_focus_request_at(dir.path()), "同一条信号不该被消费两次");
    }
}
