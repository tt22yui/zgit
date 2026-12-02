//! 运行平台判定（发布目标：Windows 与 macOS）。
//!
//! 为什么单独成模块：
//! 1. `shell.rs::plan()` 需要一个**可注入**的平台值 —— 这样 macOS 的命令表可以在 Windows
//!    上跑单测（CI 只有一台机器，不能靠 `cfg!(target_os)` 判，否则 mac 分支永远没人验证过）；
//! 2. `%USER%` 的取值来源也跟平台走（Windows `USERNAME` / mac `USER`），放在同一处收口，
//!    避免两套判断慢慢漂移。
//!
//! `current()` 用编译期的 `cfg(target_os)` 决定。
//!
//! ## v0.3.17（三段式）：为什么多出 `Linux`
//!
//! 发布目标仍然只有 Windows / macOS，旧命令表（目录 / 终端 / 编辑器）在 Linux 上照旧
//! 「按 Windows 处理」，一个字没改。新增的两条**文件类** kind（`reveal` / `openFile`）
//! 则必须有 Linux 落点：`xdg-open` 是那一侧的唯一通用入口，而目录 / 文件两条命令不同
//! （前者要退回「打开所在目录」）。与其在 `shell.rs` 里塞 `cfg!(target_os = "linux")`
//! 的隐式判断（单测就再也测不到那一段），不如把「第三档平台」显式写进枚举 —— 三平台
//! 的命令表可以在任意一台机器上跑单测，这正是本模块存在的第一个理由。
//!
//! 注意：`Linux` **不**参与 `%USER%` 取值与程序解析 —— 那两处仍只按 `is_mac()` 分流
//! （Linux 落 Windows 分支，与「不在发布目标」一致）。也没有引入第二套 `cfg` 判定：
//! `current()` 依旧是编译期一个常量。

/// 目标平台。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    /// Windows（含未显式支持的其它系统，见模块注释）
    Windows,
    /// macOS
    MacOS,
    /// v0.3.17：只服务于两个文件类 kind 的落点（`xdg-open`），旧 kind 不走这里
    Linux,
}

impl Platform {
    /// 当前运行平台（编译期决定）。
    ///
    /// 用 `cfg!` 而不是 `#[cfg]` 属性：属性加在块表达式上在 Rust 里是受限写法，
    /// 而 `cfg!` 展开成常量布尔，两个分支都会被类型检查、零运行时代价。
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Platform::MacOS
        } else if cfg!(target_os = "linux") {
            Platform::Linux
        } else {
            Platform::Windows
        }
    }

    /// 是否是 macOS。
    pub fn is_mac(self) -> bool {
        matches!(self, Platform::MacOS)
    }

    /// 是否是 Linux（v0.3.17：只被两个文件类 kind 的命令表读）。
    pub fn is_linux(self) -> bool {
        matches!(self, Platform::Linux)
    }

    /// 是否用 POSIX 路径分隔符（macOS / Linux 都是 `/`）。
    ///
    /// 抽这一个判据而不是到处写 `is_mac() || is_linux()`：`native_path()` 的语义就是
    /// 「这侧需不需要把 `/` 换成 `\`」，让调用点读起来是这件事本身。
    pub fn is_posix(self) -> bool {
        self.is_mac() || self.is_linux()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_matches_compile_target() {
        let platform = Platform::current();
        assert_eq!(platform.is_mac(), platform == Platform::MacOS);
        #[cfg(target_os = "macos")]
        assert_eq!(platform, Platform::MacOS);
        #[cfg(target_os = "linux")]
        assert_eq!(platform, Platform::Linux);
        #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
        assert_eq!(platform, Platform::Windows);
    }

    /// v0.3.17：POSIX 判据必须覆盖 mac 与 Linux 两档，且 Windows 为假。
    #[test]
    fn posix_separator_only_on_mac_and_linux() {
        assert!(Platform::MacOS.is_posix());
        assert!(Platform::Linux.is_posix());
        assert!(!Platform::Windows.is_posix());
        assert!(!Platform::Windows.is_mac());
        assert!(!Platform::Windows.is_linux());
        assert!(!Platform::MacOS.is_linux());
    }
}
