//! 指定的 Git 可执行文件路径（`prefs.json.gitPath`）—— 计划第 9 条。
//!
//! ## 为什么需要这个模块
//!
//! 应用的启动探测是 `git --version`。用户把 Git 装在非默认位置（或干脆没进 PATH）时，
//! 探测必然失败，界面就停在「未找到 Git」那一页，**没有任何出路** —— 他总不能为了这个
//! 应用去改系统环境变量。设置里给一个显式路径，是这个死局唯一的出口。
//!
//! ## 与 `ssh` 模块同构
//!
//! 同样是「整进程一份」的配置：git 子进程只能从全局槽读取，所以用
//! `OnceLock<RwLock<Option<String>>>`。`git_runner::command_with` 里把
//! `Command::new("git")` 换成 [`program()`]，一条改动就覆盖了 probe / status / log /
//! fetch / push 全部路径 —— 因为它们都经过那个函数。
//!
//! ## 校验口径
//!
//! 只认「是个文件」+「`--version` 能跑通且输出里有 `git version`」。不认目录、不认
//! `.bat` 包装器（那种也可能跑通，但错误信息会更难解释，先不做）。

use std::path::Path;
use std::process::Command;
use std::sync::{OnceLock, RwLock};

use crate::error::{AppError, ErrCode};

/// 进程级 Git 可执行文件路径（`None` = 用 PATH 里的 `git`）。
static GIT_PATH: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn slot() -> &'static RwLock<Option<String>> {
    GIT_PATH.get_or_init(|| RwLock::new(None))
}

/// 归一化：去空白，空串与 `None` 等价（= 恢复默认）。
pub fn normalize(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// 设置当前 Git 路径（`None` / 空串 = 恢复默认，走 PATH）。
///
/// 值有变化时打一行日志：排查「为什么还是找不到 git」时，第一件事就是看这一行。
pub fn set(value: Option<String>) {
    let normalized = normalize(value);
    let changed = get() != normalized;
    if let Ok(mut guard) = slot().write() {
        *guard = normalized.clone();
    }
    if changed {
        match &normalized {
            Some(path) => eprintln!("[zgit] Git 可执行文件 = {path}"),
            None => eprintln!("[zgit] Git 可执行文件 = 未指定（用 PATH 里的 git）"),
        }
    }
}

/// 当前生效的 Git 路径（`None` = 用 PATH）。
pub fn get() -> Option<String> {
    slot().read().ok().and_then(|guard| guard.clone())
}

/// 真正启动 git 时用的程序名：指定了就用它，否则 `"git"`（交给系统 PATH 解析）。
///
/// 返回 `String` 而不是 `&'static str`：`Command::new` 对两者都接受，
/// 但这里要跨越 `RwLock` 的读锁作用域，克隆一份最省事（每次 spawn 一次，成本可忽略）。
pub fn program() -> String {
    get().unwrap_or_else(|| "git".to_string())
}

/// 按候选路径**重新播种**：`None` / 无效路径 → 回落到 PATH（`None`）。
///
/// ## 为什么需要它（v0.3.9 修复，QA 报的缺陷 1）
///
/// 进程级路径原先只在 `AppState::new()` 播种一次。如果启动那一刻 prefs 里的 exe
/// **读不到**（移动盘没挂上、被杀软临时锁住、安装目录正在被替换），播种会静默回落到
/// `None`；之后盘恢复了，用户点「未找到 Git」页的**重新检测**，`repo::probe()` 仍然
/// 按 PATH 找 git → 依旧失败；而设置里那个输入框显示的还是原路径、值没变，
/// 失焦也不打 IPC —— 用户除了重启没有第二条路。
///
/// 所以 `probe_git` 在**缓存未命中**（= 这次真的要重新探测）时先调本函数，
/// 把 prefs 里的路径重新读一遍。命中缓存时不调用，所以不会每次 probe 都读盘。
pub fn reseed(candidate: Option<&str>) {
    set(candidate.and_then(|path| validate(path).ok()));
}

/// 校验一个候选路径，通过则返回归一化后的值。
///
/// 三道检查，顺序按「便宜的先做」：
/// 1. 空 → 报错（调用方要表达「恢复默认」应该传 `None`，而不是空串走到这里）；
/// 2. 不是文件（目录 / 拼错）→ `PathMissing`，文案直接给用户看；
/// 3. `--version` 跑不通 → `GitFailed`，把 stderr 带进 `detail`。
pub fn validate(path: &str) -> Result<String, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(ErrCode::PathMissing, "请填一个 git 可执行文件的路径"));
    }
    let candidate = Path::new(trimmed);
    if !candidate.is_file() {
        return Err(AppError::new(ErrCode::PathMissing, "这个路径不是文件（是不是选成目录了？）")
            .with_detail(trimmed.to_string()));
    }

    let mut cmd = Command::new(candidate);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 与 `git_runner` 同一个理由：控制台窗口会在界面上闪一下
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd
        .output()
        .map_err(|e| AppError::new(ErrCode::GitFailed, "这个文件跑不起来").with_detail(format!("{trimmed}：{e}")))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() || !stdout.to_lowercase().contains("git version") {
        let detail = if stderr.trim().is_empty() { stdout.trim().to_string() } else { stderr.trim().to_string() };
        return Err(
            AppError::new(ErrCode::GitFailed, "这个文件不是可用的 git").with_detail(detail)
        );
    }
    Ok(trimmed.to_string())
}

/// 串行化「改进程级全局路径」的用例（v0.3.9，QA 补）。
///
/// `cargo test --lib` 是**一个进程里多线程**跑全部用例，而 `GIT_PATH` 只有一份。
/// 本模块与 `state::tests` 里凡是要 `set` / `replace_git_path` 并断言 `program()`
/// 的用例都必须先拿这把锁：否则 A 刚设好、B 一句恢复默认就把 A 的断言打成假红。
#[cfg(test)]
pub(crate) fn global_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// PATH 里第一个真的 git 可执行文件的完整路径（只认 `git` / `git.exe`，不认 `.cmd` 包装器）。
///
/// 供 `validate` 的「正向分支」与 `state` 的落盘用例共用 —— 那两个分支必须拿一个
/// **真实**的 exe 才验证得了（假文件会被 `--version` 挡在门外）。
#[cfg(test)]
pub(crate) fn real_git_exe() -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_treats_blank_as_none() {
        assert_eq!(normalize(None), None);
        assert_eq!(normalize(Some(String::new())), None);
        assert_eq!(normalize(Some("   ".to_string())), None);
        assert_eq!(normalize(Some("  C:/Git/cmd/git.exe  ".to_string())), Some("C:/Git/cmd/git.exe".to_string()));
    }

    #[test]
    fn program_falls_back_to_bare_git() {
        // 每个用例都跑在同一条进程里，这里只断言「没设置时」的回落值；
        // 设置之后的形态由 `set` + `program` 的成对语义保证（见下一条）。
        let before = get();
        if before.is_none() {
            assert_eq!(program(), "git");
        }
    }

    #[test]
    fn set_then_get_roundtrip_and_reset() {
        let _global = global_guard();
        let original = get();
        set(Some("  C:/Git/cmd/git.exe ".to_string()));
        assert_eq!(get(), Some("C:/Git/cmd/git.exe".to_string()));
        assert_eq!(program(), "C:/Git/cmd/git.exe");
        // 空串等价于恢复默认
        set(Some(String::new()));
        assert_eq!(get(), None);
        assert_eq!(program(), "git");
        // 还原成用例开始前的状态，避免影响同进程内的其它用例
        set(original);
    }

    #[test]
    fn validate_rejects_missing_file() {
        let err = validate("D:/definitely/not/here/git.exe").expect_err("不存在的路径必须报错");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    #[test]
    fn validate_rejects_blank() {
        let err = validate("   ").expect_err("空路径必须报错");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    /// 目录是用户最容易传错的东西（「选择…」对话框可以选中文件夹）。
    ///
    /// `is_file()` 挡住它，并且**不能**把它当成「跑不起来」（`GitFailed`）——
    /// 那是「文件在但不像 git」的错，文案完全不同，混起来用户没法自查。
    #[test]
    fn validate_rejects_directory() {
        let dir = tempfile::tempdir().expect("tempdir");
        let err = validate(&dir.path().to_string_lossy()).expect_err("目录必须报错");
        assert_eq!(err.code, ErrCode::PathMissing);
        assert!(
            err.message.contains("目录"),
            "文案要点出「选成目录了」，实际：{}",
            err.message
        );
    }

    /// 存在、也能 `output()` 起来，但 `--version` 输出里没有 `git version` → `GitFailed`。
    ///
    /// 用 `.txt` 而不是随便造个 exe：Windows 上 `Command::new` 会直接报
    /// 「不是有效的 Win32 应用」（走 `跑不起来` 那条），Linux 上是 EACCES ——
    /// 两种都必须落在 `GitFailed` 上，绝不能当成「有效路径」写进偏好。
    #[test]
    fn validate_rejects_file_that_is_not_git() {
        let dir = tempfile::tempdir().expect("tempdir");
        let fake = dir.path().join("not-git.txt");
        std::fs::write(&fake, b"hello, this is not git\n").expect("写临时文件");
        let err = validate(&fake.to_string_lossy()).expect_err("非 git 文件必须报错");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    /// QA 缺陷 1 的回归：启动播种失败（全局 `None`）之后，按 prefs 重新播种必须能恢复。
    ///
    /// 这条用例打的就是 `probe_git` 缓存未命中时调的那个 seam ——
    /// 只要 `reseed` 能把全局槽从 `None` 拉回真实路径，盘恢复后「重新检测」就能成功。
    #[test]
    fn reseed_recovers_after_failed_startup() {
        let _global = global_guard();
        let Some(exe) = real_git_exe() else {
            eprintln!("跳过 reseed_recovers_after_failed_startup：PATH 里找不到 git");
            return;
        };
        // 模拟「启动那一刻 exe 不可读」→ 播种点退回 None，git 子进程走 PATH
        set(None);
        assert_eq!(get(), None);
        assert_eq!(program(), "git");

        // probe_git 未命中 → 按 prefs 重新播种
        reseed(Some(&exe));
        assert_eq!(get(), Some(exe.clone()), "重新播种后必须指向 prefs 里那个 exe");
        assert_eq!(program(), exe, "之后的 git 子进程要走这个路径");

        set(None);
    }

    /// 候选失效时**不能**把一个坏路径钉进全局槽 —— 回落到 PATH，让错误在探测里出现。
    #[test]
    fn reseed_falls_back_to_path_when_candidate_invalid() {
        let _global = global_guard();
        set(Some("C:/some/valid/looking/git.exe".to_string()));
        reseed(Some("D:/definitely/not/here/git.exe"));
        assert_eq!(get(), None);
        assert_eq!(program(), "git");
        set(None);
    }

    /// 正向分支：真 git 必须通过，并且**返回去空白后的值**（用户常带尾随空格粘贴）。
    #[test]
    fn validate_accepts_real_git_and_trims() {
        let Some(exe) = real_git_exe() else {
            // 不静默当绿：把跳过原因打出来（CI 上 PATH 一定有 git，这里只防裸环境）
            eprintln!("跳过 validate_accepts_real_git_and_trims：PATH 里找不到 git 可执行文件");
            return;
        };
        let padded = format!("  {exe}  ");
        assert_eq!(validate(&padded).expect("真 git 必须通过"), exe);
    }
}
