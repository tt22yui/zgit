//! 集成测试的公共夹具（**不是**测试二进制，`tests/common/mod.rs` 不会被 cargo 当成用例）。
//!
//! ## 为什么需要它
//!
//! `tests/*.rs` 每个都是**独立进程**（`<exe>` = `target/debug/deps/xxx.exe`），
//! 所以库里的 `cfg!(test)` 开关**不生效**——那条分支只有 lib 单测走得到。
//! 于是任何碰到 `prefs` 的集成用例都会真实执行 [`zgit_lib::paths`] 的目录决策：
//!
//! 1. 探针可写 → 在 `target/debug/deps/data/` 建目录（仓库里长文件）；
//! 2. `prefs::load()` 的迁移逻辑还会把开发者**真实的** `%APPDATA%\zgit\prefs.json`
//!    复制进去（读用户数据）。
//!
//! 这套夹具用环境变量 `ZGIT_DATA_DIR`（`paths.rs` 里的逃生口）把数据目录钉到
//! 系统临时目录下的**进程唯一**子目录，从而把这两个副作用一起挡掉。
//!
//! ## 用法
//!
//! ```ignore
//! mod common;
//!
//! #[test]
//! fn my_case() {
//!     common::setup_data_dir();   // 幂等；重复调用无副作用
//!     // ... 其余断言
//! }
//! ```
//!
//! 约定：**已存在的 `ZGIT_DATA_DIR` 绝不覆盖**——这样某个文件想自己指定目录
//! （`setup_data_dir_at`）时不会被这套默认逻辑覆盖。

#![allow(dead_code)] // 不是每个测试二进制都会用到全部导出

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Once, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// 保证初始化逻辑只跑一次（多线程并发调用安全）。
static INIT: Once = Once::new();
/// 本进程选定的目录（`Once` 里写入，便于在环境变量被外部清掉时仍能返回同一个值）。
static DIR: OnceLock<PathBuf> = OnceLock::new();
/// 同一进程内多次调用时用于生成唯一名字的计数器（`Once` 已保证只跑一次，这里是双保险）。
static COUNTER: AtomicU32 = AtomicU32::new(0);

/// 读当前生效的 `ZGIT_DATA_DIR`（空白值视为未设置）。
pub fn current() -> Option<PathBuf> {
    std::env::var_os("ZGIT_DATA_DIR")
        .map(|value| value.to_string_lossy().trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// 生成一个**进程唯一**的临时目录名：`zgit-test-<pid>-<nanos>-<counter>`。
fn unique_dir() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|delta| delta.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "zgit-test-{}-{nanos}-{seq}",
        std::process::id()
    ))
}

/// 幂等地把数据目录隔离到进程唯一的临时目录，返回该目录。
///
/// - 首次调用：建目录 + 设 `ZGIT_DATA_DIR`；
/// - 再次调用：直接返回已选定的目录（不重复建、不重复设）；
/// - 调用前已有 `ZGIT_DATA_DIR`（例如测试自己指定）：**沿用**，不覆盖。
pub fn setup_data_dir() -> PathBuf {
    if let Some(existing) = current() {
        return existing;
    }
    INIT.call_once(|| {
        // 二次检查：`call_once` 之外可能有别的线程/代码先设好了
        if current().is_some() {
            return;
        }
        let dir = unique_dir();
        if let Err(e) = std::fs::create_dir_all(&dir) {
            // 建不出来也不 panic：`paths` 侧会退化成临时目录，测试仍可跑
            eprintln!("[test] 无法创建隔离数据目录 {}：{e}", dir.display());
            return;
        }
        std::env::set_var("ZGIT_DATA_DIR", &dir);
        eprintln!("[test] 数据目录隔离到 {}", dir.display());
        let _ = DIR.set(dir);
    });
    current()
        .or_else(|| DIR.get().cloned())
        .unwrap_or_else(std::env::temp_dir)
}

/// 显式指定隔离目录（保留「指定具体目录」的能力）。
///
/// 已经是隔离过的进程（`ZGIT_DATA_DIR` 非空）时**沿用已有值**，避免两套目录不一致；
/// 想换目录的调用方应当自己先 `remove_var`。
pub fn setup_data_dir_at(dir: PathBuf) -> PathBuf {
    if let Some(existing) = current() {
        return existing;
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[test] 无法创建指定数据目录 {}：{e}", dir.display());
        return setup_data_dir();
    }
    std::env::set_var("ZGIT_DATA_DIR", &dir);
    eprintln!("[test] 数据目录隔离到（指定）{}", dir.display());
    let _ = DIR.set(dir.clone());
    dir
}

/// 把路径归一化成可以直接比较的字符串（比较前后应各调一次）。
///
/// ## 为什么需要
///
/// GitHub Actions 的 `windows-latest` 把 `%TEMP%` 配成 **8.3 短名**
/// （`C:\Users\RUNNER~1\AppData\Local\Temp`），`tempfile::tempdir()` 直接沿用这个前缀，
/// 于是测试手里的路径是 `.../runner~1/...`；而 `git rev-parse --show-toplevel`
/// （以及所有经过进程 cwd 被系统展开过的路径）报的是**长名** `.../runneradmin/...`。
/// 两边指向同一个目录，字符串却不相等 —— 断言在本地（TEMP 本来就是长名）绿、在 CI 红。
///
/// ## 做法
///
/// `canonicalize` 把短名解析成长名（顺带解掉 macOS 上 `/var` → `/private/var` 这层软链），
/// 去掉 Windows 的 `\\?\` verbatim 前缀，统一成正斜杠；大小写只在 Windows 上折叠
/// （不敏感文件系统，避免 `/tmp/Abc` 与 `/tmp/abc` 被误判为同一目录）。
pub fn normalize_path(raw: &str) -> String {
    let resolved = std::fs::canonicalize(raw).unwrap_or_else(|_| PathBuf::from(raw));
    let mut text = resolved.to_string_lossy().to_string();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        text = format!(r"\\{rest}");
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        text = rest.to_string();
    }
    let text = text.replace('\\', "/");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

/// 反证用：临时取消隔离（把 `ZGIT_DATA_DIR` 清掉），返回之前的值。
///
/// 只在「证明防线确实起作用」的探针里用，正常用例不要调。
pub fn disable_for_probe() -> Option<PathBuf> {
    let previous = current();
    std::env::remove_var("ZGIT_DATA_DIR");
    previous
}
