//! 本机打开：资源管理器 / 终端 / 编辑器（架构文档 §A3.1 #30、P0-12/AC-14/R-9）。
//!
//! ## 结构：先规划、再执行
//!
//! `plan()` 是**纯函数**：把「用哪个程序 + 什么参数 + 工作目录 + 窗口标志 + 要不要探退出码」
//! 算成一串候选 `Launch`；`run()` 再依次拉起，探测失败的换下一条候选。
//!
//! 为什么拆成两步：macOS 的命令表要能在 **Windows 上**跑单测（CI 只有一台机器），
//! 而且「回退顺序」（wt → cmd、code → explorer）被钉在纯函数里，不必真的弹出窗口来验证。
//!
//! ## Windows 三条硬规则（改造前后逐字一致）
//! 1. 路径**只走参数数组**，绝不拼 `cd /d xxx` 之类的 shell 字符串（中文 / 空格安全）；
//! 2. 终端：优先 `wt.exe -d <path>`，失败回退 `cmd.exe`（`current_dir` = 仓库路径，
//!    并用 `CREATE_NEW_CONSOLE` 保证一定弹出一个新的可见控制台）；
//! 3. 编辑器：`code` 是 `.cmd` 包装脚本，必须经 `cmd /c` 才能被 CreateProcess 找到；
//!    找不到（或返回非 0）时回退「系统默认打开该目录」（explorer）。
//!
//! ## macOS
//! - 目录 / 终端 / 编辑器统一经 `/usr/bin/open`（LaunchServices）拉起，不自己去猜 app 包
//!   内部的可执行文件名（那是安装器的事，猜错就是「打不开」）；
//! - `.app` 在文件系统里是**目录**，`is_file()` 永远为 false —— 所以 `accepts_target()`
//!   用「`is_dir()` 且（去掉尾部 `/` 后）以 `.app` 结尾」来认它；
//! - 不存在 `CREATE_NEW_CONSOLE`：`new_console` / `no_window` 只在 `#[cfg(windows)]` 块里
//!   转成 `creation_flags`，非 Windows 编译单元不引用 `std::os::windows::*`。
//!
//! ## 占位符
//! `%USER%`（Windows 取 `USERNAME`、mac 取 `USER`）与 `%HOME%`（取 `HOME`）。
//! 取不到值时**原样保留**：让用户看得见设置里写了什么，比悄悄换成空串更好排查。
//!
//! ## 空 program = legacy 分支
//! 设置里「系统默认」（Finder / 终端 / 系统默认程序）存的是**空串**，走各平台的固定命令，
//! 由系统自己解析目标 app —— 不写死 `/Applications` 或 `/System/Applications` 里那些
//! 会随 macOS 大版本搬家的路径。
//!
//! ## v0.3.17（三段式）：两个「文件类」kind
//! 详情面板右侧文件清单的右键菜单要「打开目录」与「打开文件」，目标从
//! **目录**变成了**文件**，于是：
//!
//! - `open()` 的存在性判据按 kind 分叉：目录类（`Dir`/`Term`/`Editor`）仍然要求 `is_dir()`，
//!   文件类（`Reveal`/`OpenFile`）只要求 `exists()` —— 已删除的文件交给这里如实报
//!   `PATH_MISSING`，前端不做额外判断（菜单里不预判，报错走既有 toast）。
//! - 命令表**不并进** `plan_windows` / `plan_mac` 的两套大 match，而是抽成
//!   `plan_file_open()`：输入只有「kind + 平台 + 路径」，输出候选 `Launch` 数组。
//!   这样三平台 × 两 kind 全部可单测（含 Linux，`Platform::Linux` 就是为它加的）。
//! - 平台落点：Win `explorer /select,"<path>"` 与 `cmd /C start "" "<path>"`，
//!   mac `open -R <path>` 与 `open <path>`，Linux `xdg-open <dir>` 与 `xdg-open <path>`
//!   （Linux 没有通用的「选中文件」入口，退回打开所在目录 —— 与菜单文案一致）。
//! - 这两个 kind **忽略**设置里配置的程序（`program`）：语义就是「系统默认」，
//!   而 `/select,` 只有 explorer 认。

use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::Duration;

use wait_timeout::ChildExt;

use crate::error::{AppError, ErrCode};
use crate::models::ShellKind;
use crate::platform::Platform;

/// 新建一个可见控制台（终端回退时用，仅 Windows）。
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
/// 不显示控制台窗口（`code` 启动器用，仅 Windows）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// 判断被探测的启动器是否成功拉起的最长等待（成功时它会立刻退出）。
const LAUNCH_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// v0.3.17：`ShellKind` 的两分类判据。
impl ShellKind {
    /// 目标是不是**文件**（`Reveal` / `OpenFile`）。
    ///
    /// 唯一用途是 `open()` 里那句存在性判据：文件类要求 `exists()`，目录类要求 `is_dir()`。
    /// 写成方法而不是在两处各判一次，是因为新增 kind 时漏掉一处就会得到「传文件路径
    /// 被判成目录不存在」这种现场很难看懂的错误。
    fn is_file_kind(self) -> bool {
        matches!(self, ShellKind::Reveal | ShellKind::OpenFile)
    }
}

/// 一次「拉起尝试」的完整描述（纯数据，可比较、可单测）。
///
/// `new_console` / `no_window` 只在 Windows 生效：macOS 的进程没有等价的创建标志，
/// `launch()` 里用 `#[cfg]` 把这两个字段在非 Windows 上显式消费掉（避免 dead_code 告警）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    /// 可执行文件（或 `.app`、`/usr/bin/open`）
    pub program: String,
    /// 参数数组（**永远不拼 shell 字符串**）
    pub args: Vec<String>,
    /// 工作目录（`None` = 继承当前进程的 cwd）
    pub cwd: Option<PathBuf>,
    /// 是否新开一个可见控制台（仅 Windows）
    pub new_console: bool,
    /// 是否隐藏控制台窗口（仅 Windows）
    pub no_window: bool,
    /// true = 拉起后最多等 10s 看退出码；非 0 视为失败，换下一条候选
    pub probe: bool,
    /// v0.3.17：`args` 已经是**最终命令行片段**，原样拼进命令行（Windows `raw_arg`）。
    ///
    /// 为什么需要：`explorer.exe` 只认 `/select,"<path>"` 这个写法 —— 逗号后面必须紧跟
    /// 一个**带引号**的路径。而 `Command::arg` 会按 CRT 规则自己加引号，对
    /// `/select,D:\a b\c.txt` 这种「引号在中间」的形状无能为力（它会把整个参数包成
    /// `"/select,D:\a b\c.txt"`，引号位置不对，explorer 找不到文件）。
    /// 于是这条候选把**含引号的完整片段**算在纯函数里（单测能一眼看到线上形态），
    /// 由 `launch()` 用 `raw_arg` 原样落地。其余所有候选（含 `cmd /C start "" <path>`
    /// 里的空标题参数）都走正常 `arg()`，不需要这个开关。
    pub raw: bool,
}

/// 按类型拉起本机程序（`program` 为空时走各平台的固定行为）。
pub fn open(path: &str, kind: ShellKind, program: Option<&str>) -> Result<(), AppError> {
    let target = Path::new(path);
    /*
     * v0.3.17：存在性判据按 kind 分叉。
     *
     * 目录类要求 `is_dir()`（照旧 —— 传文件路径过来必须报错，那是调用方用错了 kind）；
     * 文件类只要求 `exists()`：文件可能刚被删 / 被 git 挪走，这里如实报 `PATH_MISSING`，
     * 由前端统一的错误 toast 呈现，菜单里不做预判。
     */
    let present = if kind.is_file_kind() {
        target.exists()
    } else {
        target.is_dir()
    };
    if !present {
        return Err(AppError::path_missing(path));
    }
    let platform = Platform::current();
    let resolved = resolve_program_for(platform, program)?;
    let action = resolute_kind(kind, resolved.as_deref());
    let steps = plan(&action, platform, target);
    run(steps)
}

/// 解析后的动作。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    LegacyDir,
    LegacyTerm,
    LegacyEditor,
    DirWith(String),
    TermWith(String),
    EditorWith(String),
    /// v0.3.17：打开所在目录并选中该文件（`ShellKind::Reveal`）
    Reveal,
    /// v0.3.17：用系统默认程序打开该文件（`ShellKind::OpenFile`）
    OpenFile,
}

/// 依据 kind 与程序路径决定具体动作（纯函数，便于单测）。
///
/// 「Legacy」= 设置里选的是「系统默认」（空串），走各平台的固定命令。
fn resolute_kind(kind: ShellKind, program: Option<&str>) -> Action {
    /*
     * v0.3.17：两个文件类 kind 先返回 —— 它们**不看** `program`。
     *
     * 理由：`Reveal` 的 `/select,` 只有 explorer 认、`OpenFile` 的语义本身就是「系统默认
     * 程序」，把设置里配的编辑器 / 文件管理器塞进去只会得到「用编辑器打开一个目录」这类
     * 荒谬命令。放在最前面而不是 `match` 的末尾，是为了让「文件类 kind 与 program 无关」
     * 这件事在函数第一屏就能读到。
     */
    match kind {
        ShellKind::Reveal => return Action::Reveal,
        ShellKind::OpenFile => return Action::OpenFile,
        ShellKind::Dir | ShellKind::Term | ShellKind::Editor => {}
    }
    let Some(prog) = program else {
        return match kind {
            ShellKind::Dir => Action::LegacyDir,
            ShellKind::Term => Action::LegacyTerm,
            ShellKind::Editor => Action::LegacyEditor,
            // 上面已经 return 过，这里只是让 match 穷尽
            ShellKind::Reveal | ShellKind::OpenFile => unreachable!("文件类 kind 已提前返回"),
        };
    };
    match kind {
        ShellKind::Dir => Action::DirWith(prog.to_string()),
        ShellKind::Term => Action::TermWith(prog.to_string()),
        ShellKind::Editor => Action::EditorWith(prog.to_string()),
        ShellKind::Reveal | ShellKind::OpenFile => unreachable!("文件类 kind 已提前返回"),
    }
}

/* ============================== 命令规划 ============================== */

/// 一条「最朴素」的启动：无 cwd、无窗口标志、拉起即放手（不探测）。
fn plain(program: &str, args: Vec<String>) -> Launch {
    Launch {
        program: program.to_string(),
        args,
        cwd: None,
        new_console: false,
        no_window: false,
        probe: false,
        raw: false,
    }
}

/// 把动作规划成一串候选启动命令（纯函数，**主测点**）。
///
/// 返回的第一条是首选，后面的都是回退。`run()` 会依次尝试。
fn plan(action: &Action, platform: Platform, path: &Path) -> Vec<Launch> {
    // 必须先转成目标平台的原生分隔符再进 argv（见 `native_path`）；
    // `cwd` 走 `PathBuf`，本来就对，不经这一步。
    let target = native_path(path, platform);
    /*
     * v0.3.17：两个文件类动作在**这里**分流给 `plan_file_open()`，不进下面两张按平台
     * 铺开的命令表 —— 那两张表是按「目录 / 终端 / 编辑器」组织的，把文件类硬塞进去会让
     * 三平台口径散落在四处。分流放在 native_path 之后，纯函数拿到的就是线上真实形态
     * （Windows 反斜杠 / POSIX 斜杠），单测断言即线上行为。
     */
    if matches!(action, Action::Reveal | Action::OpenFile) {
        return plan_file_open(action, platform, &target);
    }
    if platform.is_mac() {
        return plan_mac(action, &target, path);
    }
    plan_windows(action, &target, path)
}

/* ------------------ v0.3.17：文件类动作（三平台纯函数） ------------------ */

/// 「kind + 平台 + 路径」→ 候选命令（**纯函数，本轮主测点**）。
///
/// 输入 `target` 必须是 `native_path()` 之后的形态（Windows 反斜杠、POSIX 斜杠）。
/// 三平台各自的落点：
///
/// | kind | Windows | macOS | Linux |
/// |---|---|---|---|
/// | `Reveal` | `explorer.exe /select,"<path>"` | `/usr/bin/open -R <path>` | `xdg-open <dir>` |
/// | `OpenFile` | `cmd.exe /C start "" "<path>"` | `/usr/bin/open <path>` | `xdg-open <path>` |
///
/// 几处必须照抄的写法：
/// - **`/select,"<path>"`**：逗号后面必须紧跟**带引号**的路径，所以整段是「含引号的
///   一个 argv 元素」+ `raw: true`（`launch()` 走 `raw_arg`）。见 `Launch::raw` 的注释。
/// - **`start "" <path>`**：`start` 是 cmd 内建命令，第一个被引号包住的参数会被当成
///   **窗口标题**，省掉那个空标题，带空格的路径就会被吃掉、打开一个空 cmd 窗口。
///   这条能走正常 `arg()`：`arg("")` 由 Rust 拼成 `""`，形状恰好正确。
/// - **Linux 的 `Reveal` 退回打开所在目录**：那一侧没有一个「选中文件」的通用入口
///   （nautilus / dolphin / thunar 各有各的参数），能保证跑通的只有「打开目录」。
/// - explorer / start 两条**不探测**：explorer 的退出码不可靠（成功也常返回 1），
///   `start` 拉起后立刻返回、退出码说明不了任何事 —— 探测只会把成功报成失败。
fn plan_file_open(action: &Action, platform: Platform, target: &str) -> Vec<Launch> {
    match (action, platform) {
        (Action::Reveal, Platform::Windows) => vec![Launch {
            // 引号在**中间**，交给 CRT 加引号会变成 `"/select,D:\a b\c.txt"` → explorer 找不到
            raw: true,
            ..plain("explorer.exe", vec![format!("/select,\"{target}\"")])
        }],
        (Action::Reveal, Platform::MacOS) => {
            vec![plain("/usr/bin/open", vec!["-R".to_string(), target.to_string()])]
        }
        (Action::Reveal, Platform::Linux) => {
            vec![plain("xdg-open", vec![parent_dir(target)])]
        }
        (Action::OpenFile, Platform::Windows) => {
            // 空标题参数不能省（见上面注释）：`/C start "" "<path>"`
            vec![plain(
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    "start".to_string(),
                    String::new(),
                    target.to_string(),
                ],
            )]
        }
        (Action::OpenFile, Platform::MacOS) => vec![Launch {
            // 探测退出码：`open` 会立刻返回，拿它能区分「打开了」与「没有关联程序」
            probe: true,
            ..plain("/usr/bin/open", vec![target.to_string()])
        }],
        (Action::OpenFile, Platform::Linux) => {
            vec![plain("xdg-open", vec![target.to_string()])]
        }
        // 目录 / 终端 / 编辑器不归这里管（`plan()` 已经把文件类动作挑走了）
        (Action::LegacyDir, _)
        | (Action::LegacyTerm, _)
        | (Action::LegacyEditor, _)
        | (Action::DirWith(_), _)
        | (Action::TermWith(_), _)
        | (Action::EditorWith(_), _) => Vec::new(),
    }
}

/// 路径的所在目录（字符串切片，**不依赖宿主平台的 `Path` 语义**）。
///
/// 为什么不用 `Path::parent()`：这些单测在 Windows 机器上跑，却要断言 Linux 分支的
/// POSIX 路径（`/Users/me/a b/c.txt`）—— 用 `Path` 就等于把宿主平台的解析规则混进来。
/// 这里只认「最后一个 `/` 或 `\`」，三平台的路径形态都能切开：
/// `D:\a b\c.txt` → `D:\a b`；`/Users/me/x.txt` → `/Users/me`；
/// `/x.txt` → `/`（根目录本身）；没有分隔符（相对路径）→ `.`（当前目录）。
fn parent_dir(target: &str) -> String {
    match target.rfind(['/', '\\']) {
        Some(0) => "/".to_string(),
        Some(index) => target[..index].to_string(),
        None => ".".to_string(),
    }
}

/// Windows 命令表。
fn plan_windows(action: &Action, target: &str, path: &Path) -> Vec<Launch> {
    let dir = || Some(path.to_path_buf());
    match action {
        // 资源管理器：explorer 的退出码不可靠（成功也常返回 1）→ 不探测
        Action::LegacyDir => vec![plain("explorer.exe", vec![target.to_string()])],
        Action::DirWith(program) => vec![plain(program, vec![target.to_string()])],
        // 终端：wt 优先（`-d` 直接开在仓库目录），失败回退 cmd + 新控制台
        Action::LegacyTerm => vec![
            plain("wt.exe", vec!["-d".to_string(), target.to_string()]),
            Launch {
                program: "cmd.exe".to_string(),
                args: vec!["/k".to_string()],
                cwd: dir(),
                new_console: true,
                no_window: false,
                probe: false,
                raw: false,
            },
        ],
        Action::TermWith(program) => vec![windows_term(program, target, dir())],
        // 编辑器：`code` 是 .cmd 包装脚本（经 cmd /c），探测失败回退系统默认
        Action::LegacyEditor => vec![
            Launch {
                program: "cmd.exe".to_string(),
                args: vec!["/c".to_string(), "code".to_string(), target.to_string()],
                cwd: dir(),
                new_console: false,
                no_window: true,
                probe: true,
                raw: false,
            },
            plain("explorer.exe", vec![target.to_string()]),
        ],
        Action::EditorWith(program) => vec![windows_editor(program, target)],
        /*
         * v0.3.17：文件类动作正常由 `plan()` 拦下、走 `plan_file_open()`；
         * 这里补一条委托只为让 match 穷尽（万一将来有人直接从别处调 `plan_windows`，
         * 拿到的也是正确命令，而不是一条空候选）。
         */
        Action::Reveal | Action::OpenFile => plan_file_open(action, Platform::Windows, target),
    }
}

/// 指定 shell 的终端启动（按可执行文件名分流参数）。
///
/// 全部带 `new_console`：不新开控制台的话，cmd / bash 会挂在一个看不见的控制台上
/// （GUI 进程本身没有控制台），用户只会觉得「点了没反应」。
fn windows_term(program: &str, target: &str, cwd: Option<PathBuf>) -> Launch {
    let lower = program.to_lowercase();
    let name = lower.rsplit(['\\', '/']).next().unwrap_or(&lower).to_string();
    let mut args: Vec<String> = Vec::new();
    let mut workdir = cwd;
    if name.starts_with("powershell") || name.starts_with("pwsh") {
        args.push("-NoExit".to_string());
    } else if name.starts_with("bash") || name.starts_with("sh.exe") {
        // Git Bash：只靠 current_dir 起一个交互 shell
    } else if name.starts_with("wt") {
        args.push("-d".to_string());
        args.push(target.to_string());
        // wt 自己解析 `-d`；再设 current_dir 反而会让 WindowsApps 别名找不到工作目录
        workdir = None;
    } else if name.starts_with("cmd") {
        args.push("/k".to_string());
    }
    // 其余（alacritty / conemu…）：只设 cwd，参数交给程序自己决定
    Launch {
        program: program.to_string(),
        args,
        cwd: workdir,
        new_console: true,
        no_window: false,
        probe: false,
        raw: false,
    }
}

/// 指定编辑器的启动（`.cmd` / `.bat` 必须经 `cmd /c`：CreateProcess 找不到脚本）。
fn windows_editor(program: &str, target: &str) -> Launch {
    let lower = program.to_lowercase();
    if lower.ends_with(".cmd") || lower.ends_with(".bat") {
        Launch {
            program: "cmd.exe".to_string(),
            args: vec!["/c".to_string(), program.to_string(), target.to_string()],
            cwd: None,
            new_console: false,
            no_window: true,
            probe: false,
            raw: false,
        }
    } else {
        plain(program, vec![target.to_string()])
    }
}

/// macOS 命令表。
///
/// 探测（`probe`）只给编辑器用：`open` 与 `code` 之类的启动器都会**立刻退出**，
/// 拿退出码能区分「真的打开了」和「LaunchServices 找不到这个 app」。
/// 目录 / 终端不探测：那两条命令没有有意义的失败信息，多等 10s 只会让人觉得卡。
fn plan_mac(action: &Action, target: &str, path: &Path) -> Vec<Launch> {
    const OPEN: &str = "/usr/bin/open";
    match action {
        // 系统默认打开目录 = Finder（`open <dir>` 由系统解析，不写死 Finder.app 路径）
        Action::LegacyDir => vec![plain(OPEN, vec![target.to_string()])],
        Action::DirWith(program) => {
            if is_app_bundle(program) {
                vec![plain(OPEN, vec!["-a".to_string(), program.to_string(), target.to_string()])]
            } else {
                vec![plain(program, vec![target.to_string()])]
            }
        }
        // 系统默认终端：`open -a Terminal <dir>` 会开一个新窗口并 cd 进去
        Action::LegacyTerm => vec![plain(
            OPEN,
            vec!["-a".to_string(), "Terminal".to_string(), target.to_string()],
        )],
        Action::TermWith(program) => {
            if is_app_bundle(program) {
                vec![plain(OPEN, vec!["-a".to_string(), program.to_string(), target.to_string()])]
            } else {
                // 可执行文件（如 /bin/zsh）：`open` 无法给子进程指定 cwd，只能自己起 + 设 cwd
                vec![Launch {
                    program: program.to_string(),
                    args: Vec::new(),
                    cwd: Some(path.to_path_buf()),
                    new_console: false,
                    no_window: false,
                    probe: false,
                    raw: false,
                }]
            }
        }
        // 系统默认程序打开目录：一条就够，没有可回退的候选
        Action::LegacyEditor => vec![Launch {
            probe: true,
            ..plain(OPEN, vec![target.to_string()])
        }],
        Action::EditorWith(program) => {
            if is_app_bundle(program) {
                vec![Launch {
                    probe: true,
                    ..plain(OPEN, vec!["-a".to_string(), program.to_string(), target.to_string()])
                }]
            } else {
                vec![Launch {
                    probe: true,
                    ..plain(program, vec![target.to_string()])
                }]
            }
        }
        // v0.3.17：文件类动作由 `plan_file_open()` 规划（同 `plan_windows` 末尾那条）
        Action::Reveal | Action::OpenFile => plan_file_open(action, Platform::MacOS, target),
    }
}

/// 路径是不是 `.app` 应用包（去掉尾部 `/` 再判，兼容 `/Applications/Cursor.app/`）。
fn is_app_bundle(path: &str) -> bool {
    path.trim_end_matches('/').to_lowercase().ends_with(".app")
}

/// 传给**外部程序**的路径必须用目标平台的原生分隔符。
///
/// 为什么需要这一步：`repo.path` 统一是**正斜杠**（`repo.rs::to_forward_slashes`，
/// 为的是前端 / git 一套口径），可 `explorer.exe` 与 `wt.exe -d` 不认正斜杠 ——
/// 进程能起来、没有报错、窗口就是不出现，现场表现就是「点了没反应」。
/// （编辑器那条没事，是因为 `cmd /c code` 用的是 `cwd`，不是 argv 里的字符串。）
///
/// 只做「逐字符替换」，不动其它结构，因此两种边界天然成立：
/// - UNC 前缀 `//?/C:/x`、`//server/share` → `\\?\C:\x`、`\\server\share`
///   （每个 `/` 换**一个** `\`，不会留下 `\\\\`）；
/// - 已经是反斜杠的路径不被二次处理（幂等：没有 `/` 就原样返回）。
///
/// 只用于 argv。`cwd` 走 `PathBuf` + `Command::current_dir`，不需要转换。
fn native_path(path: &Path, platform: Platform) -> String {
    let text = path.to_string_lossy().to_string();
    // v0.3.17：`is_posix()`（mac + Linux）原样返回，只有 Windows 侧做替换
    if platform.is_posix() {
        return text;
    }
    text.replace('/', "\\")
}

/* ============================== 执行 ============================== */

/// 依次尝试每一候选，第一个成功即返回。
///
/// 「成功」的定义：进程拉起成功；若该条要求探测，还要退出码为 0（超时未退出也算成功 ——
/// 说明它是个常驻 GUI 程序，用户已经看到窗口了）。
fn run(steps: Vec<Launch>) -> Result<(), AppError> {
    if steps.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有可用的启动方式"));
    }
    let names: Vec<String> = steps.iter().map(|step| step.program.clone()).collect();
    let mut last_reason: Option<String> = None;
    for step in steps {
        match launch(&step) {
            Ok(()) => return Ok(()),
            Err(reason) => last_reason = Some(format!("{}：{reason}", step.program)),
        }
    }
    let message = if names.len() == 1 {
        format!("无法启动 {}", names[0])
    } else {
        format!("无法打开（已尝试 {}）", names.join("、"))
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(last_reason.unwrap_or_default()))
}

/// 拉起一条命令。
///
/// - `probe == false`：spawn 后立刻放手（不等待、不杀掉）；
/// - `probe == true`：最多等 10s 取退出码，非 0 视为失败（由 `run` 换下一条候选）。
fn launch(step: &Launch) -> Result<(), String> {
    let mut cmd = Command::new(&step.program);
    /*
     * v0.3.17：`raw == true` 时参数原样拼命令行（见 `Launch::raw`）。
     *
     * 只有 Windows 有 `raw_arg`（CRT 转义的唯一绕道）：`explorer /select,"<path>"`
     * 需要「引号在参数中间」。非 Windows 编译单元没有这条通路，也不会有 raw 候选
     * （`plan_file_open` 只给 explorer 打这个标记），所以直接按普通参数入列。
     */
    for arg in &step.args {
        #[cfg(windows)]
        {
            if step.raw {
                use std::os::windows::process::CommandExt;
                cmd.raw_arg(arg);
                continue;
            }
        }
        cmd.arg(arg);
    }
    if let Some(dir) = &step.cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if step.new_console {
            cmd.creation_flags(CREATE_NEW_CONSOLE);
        } else if step.no_window {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
    }
    #[cfg(not(windows))]
    {
        // macOS 没有 creation_flags：这两个字段只为 Windows 存在（见 `Launch` 注释），
        // 这里显式消费一次，免得编译器报「字段从未被读取」；`raw` 同理（只有 Windows 认）。
        let _ = (step.new_console, step.no_window, step.raw);
    }

    let child = cmd.spawn().map_err(|e| e.to_string())?;
    if !step.probe {
        drop(child);
        return Ok(());
    }
    match exit_code_within(child, LAUNCH_PROBE_TIMEOUT) {
        Some(0) => Ok(()),
        Some(code) => Err(format!("退出码 {code}")),
        // 还在跑（GUI 程序）：当成成功，别把用户已经看到的窗口再关掉
        None => Ok(()),
    }
}

/// 最多等 `timeout`，取退出码；超时返回 None（视为已成功拉起）。
fn exit_code_within(mut child: Child, timeout: Duration) -> Option<i32> {
    match child.wait_timeout(timeout) {
        Ok(Some(status)) => Some(status.code().unwrap_or(-1)),
        Ok(None) => None,
        Err(_) => None,
    }
}

/* ============================== 占位符 ============================== */

/// 替换 `%USER%` / `%HOME%` 占位符（纯函数，可单测）。
///
/// 取值为 `None` 或空串时**保持原样**（见文件头「占位符」）。
pub fn expand_placeholders(text: &str, user: Option<&str>, home: Option<&str>) -> String {
    let mut out = text.to_string();
    if let Some(name) = user {
        if !name.is_empty() {
            out = out.replace("%USER%", name);
        }
    }
    if let Some(dir) = home {
        if !dir.is_empty() {
            out = out.replace("%HOME%", dir);
        }
    }
    out
}

/// 只替换 `%USER%`（保留旧名字，内部委托 `expand_placeholders`）。
pub fn expand_user(text: &str, username: Option<&str>) -> String {
    expand_placeholders(text, username, None)
}

/* ============================== 程序解析 ============================== */

/// 平台相关的 `%USER%` 取值。
///
/// Windows 是 `USERNAME`、macOS 是 `USER`；互相兜底一次（某些 CI / 终端会同时设两个），
/// 全都取不到就返回 `None`，让占位符原样保留。
pub fn current_username(platform: Platform) -> Option<String> {
    let primary = if platform.is_mac() { "USER" } else { "USERNAME" };
    let secondary = if platform.is_mac() { "USERNAME" } else { "USER" };
    std::env::var(primary)
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var(secondary).ok().filter(|value| !value.is_empty()))
}

/// 目标是否可被当作「程序」拉起（纯函数，可单测）。
///
/// - 普通文件：两个平台都接受（`code` 这类启动器、原生可执行文件）；
/// - mac 的 `.app`：**是目录**，必须单独认，否则用户在设置里选中的应用会永远被判「不存在」；
/// - Windows 不认任何目录（explorer.exe 也不接受「用目录当程序」）。
fn accepts_target(is_file: bool, is_dir: bool, is_app_bundle: bool, platform: Platform) -> bool {
    if is_file {
        return true;
    }
    platform.is_mac() && is_dir && is_app_bundle
}

/// 这个**已展开**的路径现在能不能当程序拉起（查文件系统，只做判定，不改值）。
fn accepts_program_path(expanded: &str, platform: Platform) -> bool {
    let target = Path::new(expanded);
    accepts_target(target.is_file(), target.is_dir(), is_app_bundle(expanded), platform)
}

/// 去掉粘贴带来的双引号（Windows 资源管理器 Shift+右键「复制为路径」给的就是这个形态）。
///
/// 两种都要认，与前端 `tools.ts::stripQuotes` 同口径 —— 两边判断不一致就会回到
/// 「气泡说用 CodeBuddy 打开、点下去报找不到」那种自相矛盾：
/// 1. 首尾成对的引号：`"D:\App\CodeBuddy\CodeBuddy.exe"`；
/// 2. 落单的一侧：用户手动删了一半。`"` 在 Windows 文件名里是非法字符，
///    粘进来的引号不可能是名字的一部分。
///
/// 不用 `replace('"', "")` 整串删：路径中间的引号虽然罕见，但那是**真的**路径内容。
fn strip_pasted_quotes(value: &str) -> &str {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        // 剥完再 trim 一次：`" D:\x\y.exe "` 这种连空白一起粘进来的写法
        return trimmed[1..trimmed.len() - 1].trim();
    }
    trimmed.trim_start_matches('"').trim_end_matches('"').trim()
}

/// 把设置里的程序路径变成可执行路径：替换占位符、按平台校验存在。
///
/// - `None` / `""` / 纯空白 → `Ok(None)`（走 legacy 固定行为）；
/// - 不存在 → `GIT_FAILED "找不到 <program>，请在 设置 → 工具 里重新选择"`（X-07），
///   macOS 追加「（可以是 .app 或可执行文件）」—— 那里 `.app` 是目录，提示必须说清楚。
///
/// ## 为什么要处理「带引号的粘贴」
///
/// 用户在设置里粘的常常是资源管理器「复制为路径」的原样输出
/// （`"D:\App\CodeBuddy\CodeBuddy.exe"`）。前端显示名会把它剥成 `CodeBuddy`
/// （`tools.ts::toolName`），可启动这边若只认字面量，`is_file()` 就是 false ——
/// 于是「气泡说用 CodeBuddy 打开」「点下去报找不到」，两句话互相打脸。
///
/// ## 为什么是「先按原样判、失败才剥」
///
/// 零风险优先：第一步不动任何既有行为（正确路径一个字节都不变），
/// 剥引号只发生在原本**必然失败**的分支上，不可能把一条今天能用的路径改成不能用。
pub fn resolve_program_for(
    platform: Platform,
    program: Option<&str>,
) -> Result<Option<String>, AppError> {
    let raw = program.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return Ok(None);
    }
    let username = current_username(platform);
    let home = std::env::var("HOME").ok().filter(|value| !value.is_empty());
    let expanded = expand_placeholders(raw, username.as_deref(), home.as_deref());
    // 第一步：原样判定。命中就原样返回（既有路径行为完全不变）。
    if accepts_program_path(&expanded, platform) {
        return Ok(Some(expanded));
    }
    /*
     * 第二步：只给「粘贴引号」一次重试机会。
     *
     * 返回的必须是**剥过引号的**那份：调用方要拿它去 `Command::new` / 拼命令行，
     * 只用于判定等于没修 —— 进程照样会因为路径里那个 `"` 起不来。
     */
    let unquoted = strip_pasted_quotes(&expanded);
    if unquoted != expanded.as_str() && accepts_program_path(unquoted, platform) {
        return Ok(Some(unquoted.to_string()));
    }
    /*
     * 两次都不中 → 照旧报 GIT_FAILED，但**展示**剥过引号的那份：
     * 用户要看到的是 `D:\App\...\CodeBuddy.exe`，而不是他自己粘进来的引号 ——
     * 否则他会以为程序名里真的带引号，改也改不对。
     *
     * 边界：剥完是空串（粘了个 `"` 或 `""`）时退回原来的展开值，
     * 免得提示语变成「找不到 ，请在……」。这类输入本来就没有可读形态。
     */
    let shown = if unquoted.is_empty() { expanded.as_str() } else { unquoted };
    let hint = if platform.is_mac() { "（可以是 .app 或可执行文件）" } else { "" };
    Err(
        AppError::new(ErrCode::GitFailed, format!("找不到 {shown}，请在 设置 → 工具 里重新选择{hint}"))
            .with_detail(shown.to_string()),
    )
}

/// `resolve_program_for(Platform::current(), program)` 的便捷包装。
///
/// 保留这个名字是为了既有的调用点 / 单测零改动（它们只关心「本机能不能用」）。
pub fn resolve_program(program: Option<&str>) -> Result<Option<String>, AppError> {
    resolve_program_for(Platform::current(), program)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试用仓库路径（前端 / `repo.rs` 给的统一格式：**正斜杠**）。
    const REPO: &str = "D:/work/demo";
    /// 同一路径进 Windows argv 时的形态（`native_path` 之后）。
    ///
    /// 这两个常量分开写是刻意的：输入固定为正斜杠，期望值固定为反斜杠，
    /// 谁要是把 `native_path` 去掉，断言立刻炸。
    const REPO_ARG: &str = "D:\\work\\demo";
    /// mac 用例的仓库路径。
    const MAC_REPO: &str = "/Users/me/project";

    /// 构造一条「最朴素」的期望值（无 cwd、无窗口标志、不探测、不 raw）。
    fn plain_launch(program: &str, args: &[&str]) -> Launch {
        Launch {
            program: program.to_string(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            cwd: None,
            new_console: false,
            no_window: false,
            probe: false,
            raw: false,
        }
    }

    /* ------------------------- 既有用例（语义不变） ------------------------- */

    #[test]
    fn missing_path_is_rejected_before_launching() {
        let err = open("D:/definitely/not/a/repo", ShellKind::Dir, None).expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
        let err = open("D:/definitely/not/a/repo", ShellKind::Term, None).expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
        let err = open("D:/definitely/not/a/repo", ShellKind::Editor, None).expect_err("应失败");
        assert_eq!(err.code, ErrCode::PathMissing);
    }

    #[test]
    fn empty_program_keeps_legacy_behaviour() {
        assert_eq!(resolve_program(None).expect("应通过"), None);
        assert_eq!(resolve_program(Some("")).expect("应通过"), None);
        assert_eq!(resolve_program(Some("   ")).expect("应通过"), None);
        assert_eq!(resolute_kind(ShellKind::Dir, None), Action::LegacyDir);
        assert_eq!(resolute_kind(ShellKind::Term, None), Action::LegacyTerm);
        assert_eq!(resolute_kind(ShellKind::Editor, None), Action::LegacyEditor);
    }

    #[test]
    fn missing_program_is_reported_readably() {
        let err = resolve_program(Some("C:/nope/x.exe")).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("找不到"), "message={}", err.message);
        assert!(err.message.contains("设置 → 工具"), "message={}", err.message);
    }

    #[test]
    fn expands_user_placeholder() {
        assert_eq!(
            expand_user("%USER%\\AppData\\Local\\x.exe", Some("alice")),
            "alice\\AppData\\Local\\x.exe"
        );
        assert_eq!(expand_user("%USER%\\x", None), "%USER%\\x");
        assert_eq!(expand_user("%USER%\\x", Some("")), "%USER%\\x");
        assert_eq!(expand_user("C:/plain/x.exe", Some("u")), "C:/plain/x.exe");
    }

    #[test]
    fn resolves_existing_program() {
        // 用一个一定存在的可执行文件：本进程自己
        let exe = std::env::current_exe().expect("current_exe");
        let text = exe.to_string_lossy().to_string();
        let resolved = resolve_program_for(Platform::current(), Some(&text)).expect("应通过");
        assert_eq!(resolved.as_deref(), Some(text.as_str()));
        assert_eq!(
            resolute_kind(ShellKind::Term, Some(&text)),
            Action::TermWith(text.clone())
        );
        assert_eq!(
            resolute_kind(ShellKind::Editor, Some(&text)),
            Action::EditorWith(text)
        );
    }

    /* ------------------------- Windows 命令表 ------------------------- */

    #[test]
    fn plan_windows_dir() {
        let path = Path::new(REPO);
        // legacy：explorer.exe <path>，不探测（explorer 成功也常返回 1）
        assert_eq!(
            plan(&Action::LegacyDir, Platform::Windows, path),
            vec![plain_launch("explorer.exe", &[REPO_ARG])]
        );
        // 指定程序：直接拉，detached（无窗口标志、无 cwd）
        assert_eq!(
            plan(&Action::DirWith("C:\\Tools\\fm.exe".to_string()), Platform::Windows, path),
            vec![plain_launch("C:\\Tools\\fm.exe", &[REPO_ARG])]
        );
    }

    #[test]
    fn plan_windows_term_legacy_prefers_wt_then_cmd() {
        let steps = plan(&Action::LegacyTerm, Platform::Windows, Path::new(REPO));
        assert_eq!(steps.len(), 2, "必须先 wt 再 cmd");
        // argv 里必须是反斜杠：`wt.exe -d D:/work/demo` 是非法参数，但 spawn 会成功，
        // 于是「不报错也不弹窗」—— 正是现场那个 bug
        assert_eq!(steps[0], plain_launch("wt.exe", &["-d", REPO_ARG]));
        assert_eq!(
            steps[1],
            Launch {
                program: "cmd.exe".to_string(),
                args: vec!["/k".to_string()],
                cwd: Some(PathBuf::from(REPO)),
                new_console: true,
                no_window: false,
                probe: false,
                raw: false,
            }
        );
    }

    #[test]
    fn plan_windows_term_with_program_splits_by_name() {
        let path = Path::new(REPO);
        let cwd = Some(PathBuf::from(REPO));

        // cmd → /k + cwd + 新控制台
        assert_eq!(
            plan(
                &Action::TermWith("C:\\Windows\\System32\\cmd.exe".to_string()),
                Platform::Windows,
                path
            ),
            vec![Launch {
                args: vec!["/k".to_string()],
                cwd: cwd.clone(),
                new_console: true,
                ..plain_launch("C:\\Windows\\System32\\cmd.exe", &[])
            }]
        );

        // powershell / pwsh → -NoExit + cwd
        assert_eq!(
            plan(
                &Action::TermWith("C:\\Program Files\\PowerShell\\7\\pwsh.exe".to_string()),
                Platform::Windows,
                path
            ),
            vec![Launch {
                args: vec!["-NoExit".to_string()],
                cwd: cwd.clone(),
                new_console: true,
                ..plain_launch("C:\\Program Files\\PowerShell\\7\\pwsh.exe", &[])
            }]
        );

        // bash → 只设 cwd（参数为空）
        assert_eq!(
            plan(
                &Action::TermWith("C:\\Program Files\\Git\\bin\\bash.exe".to_string()),
                Platform::Windows,
                path
            ),
            vec![Launch {
                args: Vec::new(),
                cwd: cwd.clone(),
                new_console: true,
                ..plain_launch("C:\\Program Files\\Git\\bin\\bash.exe", &[])
            }]
        );

        // wt → -d <path>，不设 cwd
        let wt = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";
        assert_eq!(
            plan(&Action::TermWith(wt.to_string()), Platform::Windows, path),
            vec![Launch {
                args: vec!["-d".to_string(), REPO_ARG.to_string()],
                cwd: None,
                new_console: true,
                ..plain_launch(wt, &[])
            }]
        );

        // 其它（alacritty 之类）→ 只设 cwd
        assert_eq!(
            plan(&Action::TermWith("C:\\Tools\\alacritty.exe".to_string()), Platform::Windows, path),
            vec![Launch {
                args: Vec::new(),
                cwd: cwd.clone(),
                new_console: true,
                ..plain_launch("C:\\Tools\\alacritty.exe", &[])
            }]
        );
    }

    #[test]
    fn plan_windows_editor_legacy_probes_code_then_falls_back() {
        let steps = plan(&Action::LegacyEditor, Platform::Windows, Path::new(REPO));
        assert_eq!(steps.len(), 2, "code 探测失败必须回退 explorer");
        assert_eq!(
            steps[0],
            Launch {
                program: "cmd.exe".to_string(),
                args: vec!["/c".to_string(), "code".to_string(), REPO_ARG.to_string()],
                cwd: Some(PathBuf::from(REPO)),
                new_console: false,
                no_window: true,
                probe: true,
                raw: false,
            }
        );
        assert_eq!(steps[1], plain_launch("explorer.exe", &[REPO_ARG]));
    }

    #[test]
    fn plan_windows_editor_with_program_wraps_scripts() {
        let path = Path::new(REPO);

        // .cmd / .bat 必须经 cmd /c（CreateProcess 找不到脚本）
        for script in ["C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd", "D:/tools/run.bat"] {
            assert_eq!(
                plan(&Action::EditorWith(script.to_string()), Platform::Windows, path),
                vec![Launch {
                    program: "cmd.exe".to_string(),
                    args: vec!["/c".to_string(), script.to_string(), REPO_ARG.to_string()],
                    cwd: None,
                    new_console: false,
                    no_window: true,
                    probe: false,
                    raw: false,
                }]
            );
        }

        // 原生 exe：直接拉
        assert_eq!(
            plan(
                &Action::EditorWith("C:\\Program Files\\Sublime Text\\sublime_text.exe".to_string()),
                Platform::Windows,
                path
            ),
            vec![plain_launch(
                "C:\\Program Files\\Sublime Text\\sublime_text.exe",
                &[REPO_ARG]
            )]
        );
    }

    /* ------------------- 路径分隔符（native_path） ------------------- */

    #[test]
    fn native_path_converts_to_native_separator() {
        // Windows：正斜杠 → 反斜杠（`repo.path` 就是这个格式）
        assert_eq!(
            native_path(Path::new("D:/repo/demo"), Platform::Windows),
            "D:\\repo\\demo"
        );
        // 空格原样保留：引号由 `Command::arg` 负责，绝不在这里拼引号
        assert_eq!(
            native_path(Path::new("D:/a b/c"), Platform::Windows),
            "D:\\a b\\c"
        );
        // UNC / 长路径前缀：每个 `/` 只换一个 `\`，不会留下 `\\\\`
        assert_eq!(
            native_path(Path::new("//?/D:/x"), Platform::Windows),
            "\\\\?\\D:\\x"
        );
        assert_eq!(
            native_path(Path::new("//server/share/repo"), Platform::Windows),
            "\\\\server\\share\\repo"
        );
        // 幂等：已经是反斜杠的路径不被二次破坏
        assert_eq!(
            native_path(Path::new("D:\\repo\\my"), Platform::Windows),
            "D:\\repo\\my"
        );
        // macOS：原样返回（POSIX 只有一种分隔符）
        assert_eq!(
            native_path(Path::new("/Users/me/project"), Platform::MacOS),
            "/Users/me/project"
        );
        assert_eq!(
            native_path(Path::new("/Users/me/a b"), Platform::MacOS),
            "/Users/me/a b"
        );
    }

    #[test]
    fn plan_windows_argv_uses_backslashes() {
        // 端到端：plan() 出口的 argv 必须是原生分隔符（否则 explorer / wt 静默不弹窗）
        let dir_steps = plan(&Action::LegacyDir, Platform::Windows, Path::new(REPO));
        assert_eq!(dir_steps[0].args[0], REPO_ARG);
        assert!(!dir_steps[0].args[0].contains('/'), "argv 里不能残留正斜杠");

        let term_steps = plan(&Action::LegacyTerm, Platform::Windows, Path::new(REPO));
        assert_eq!(term_steps[0].program, "wt.exe");
        assert_eq!(term_steps[0].args, vec!["-d".to_string(), REPO_ARG.to_string()]);

        let editor_steps = plan(&Action::LegacyEditor, Platform::Windows, Path::new(REPO));
        assert_eq!(editor_steps[0].args[2], REPO_ARG);
        // cwd 走 PathBuf，不做分隔符替换
        assert_eq!(editor_steps[0].cwd, Some(PathBuf::from(REPO)));
    }

    #[test]
    fn plan_mac_argv_keeps_posix_separator() {
        // mac 侧不能被 Windows 的替换污染
        let steps = plan(&Action::LegacyDir, Platform::MacOS, Path::new(MAC_REPO));
        assert_eq!(steps[0].args, vec![MAC_REPO.to_string()]);
        // 反过来：给 mac 传一个反斜杠路径也不会被「修正」成别的样子（原样透传）
        assert_eq!(native_path(Path::new("/Users/me/a\\b"), Platform::MacOS), "/Users/me/a\\b");
    }

    /* ------------------------- macOS 命令表 ------------------------- */

    #[test]
    fn plan_mac_dir() {
        let path = Path::new(MAC_REPO);
        // legacy：open <dir>（系统默认 = Finder）
        assert_eq!(
            plan(&Action::LegacyDir, Platform::MacOS, path),
            vec![plain_launch("/usr/bin/open", &[MAC_REPO])]
        );
        // .app → open -a <app> <dir>
        assert_eq!(
            plan(&Action::DirWith("/Applications/ForkLift.app".to_string()), Platform::MacOS, path),
            vec![plain_launch(
                "/usr/bin/open",
                &["-a", "/Applications/ForkLift.app", MAC_REPO]
            )]
        );
        // 非 .app（TUI 文件管理器）：直接拉起
        assert_eq!(
            plan(&Action::DirWith("/usr/local/bin/vifm".to_string()), Platform::MacOS, path),
            vec![plain_launch("/usr/local/bin/vifm", &[MAC_REPO])]
        );
    }

    #[test]
    fn plan_mac_term() {
        let path = Path::new(MAC_REPO);
        assert_eq!(
            plan(&Action::LegacyTerm, Platform::MacOS, path),
            vec![plain_launch("/usr/bin/open", &["-a", "Terminal", MAC_REPO])]
        );
        assert_eq!(
            plan(&Action::TermWith("/Applications/iTerm.app".to_string()), Platform::MacOS, path),
            vec![plain_launch("/usr/bin/open", &["-a", "/Applications/iTerm.app", MAC_REPO])]
        );
        // 可执行文件（非 .app）：自己起 + cwd = 仓库；mac 上不探测（open 立刻返回）
        assert_eq!(
            plan(&Action::TermWith("/bin/zsh".to_string()), Platform::MacOS, path),
            vec![Launch {
                cwd: Some(PathBuf::from(MAC_REPO)),
                ..plain_launch("/bin/zsh", &[])
            }]
        );
    }

    #[test]
    fn plan_mac_editor() {
        let path = Path::new(MAC_REPO);
        // 系统默认程序：一条 open，没有回退；探测只为把「打不开」报出来
        assert_eq!(
            plan(&Action::LegacyEditor, Platform::MacOS, path),
            vec![Launch {
                probe: true,
                ..plain_launch("/usr/bin/open", &[MAC_REPO])
            }]
        );
        assert_eq!(
            plan(
                &Action::EditorWith("/Applications/Visual Studio Code.app".to_string()),
                Platform::MacOS,
                path
            ),
            vec![Launch {
                probe: true,
                ..plain_launch(
                    "/usr/bin/open",
                    &["-a", "/Applications/Visual Studio Code.app", MAC_REPO]
                )
            }]
        );
        // 可执行文件（homebrew 装的 code 启动器）：直接拉起 + 探测
        assert_eq!(
            plan(&Action::EditorWith("/opt/homebrew/bin/code".to_string()), Platform::MacOS, path),
            vec![Launch {
                probe: true,
                ..plain_launch("/opt/homebrew/bin/code", &[MAC_REPO])
            }]
        );
    }

    /* ------------------------- 目标类型 / 占位符 ------------------------- */

    #[test]
    fn accepts_target_by_platform() {
        // 普通文件：两个平台都收
        assert!(accepts_target(true, false, false, Platform::Windows));
        assert!(accepts_target(true, false, false, Platform::MacOS));
        // `.app` 是目录：只有 mac 收
        assert!(accepts_target(false, true, true, Platform::MacOS));
        // 普通目录：都不收
        assert!(!accepts_target(false, true, false, Platform::MacOS));
        assert!(!accepts_target(false, true, false, Platform::Windows));
        // Windows 即使传了 is_app_bundle 也不认目录
        assert!(!accepts_target(false, true, true, Platform::Windows));
    }

    #[test]
    fn app_bundle_suffix_is_detected_with_trailing_slash() {
        assert!(is_app_bundle("/Applications/Cursor.app"));
        assert!(is_app_bundle("/Applications/Cursor.app/"));
        assert!(is_app_bundle("/Applications/Cursor.APP"));
        assert!(!is_app_bundle("/Applications"));
        assert!(!is_app_bundle("/opt/homebrew/bin/code"));
    }

    #[test]
    fn expands_user_and_home_placeholders() {
        assert_eq!(
            expand_placeholders("%HOME%/.local/bin/code", Some("me"), Some("/Users/me")),
            "/Users/me/.local/bin/code"
        );
        assert_eq!(
            expand_placeholders("%USER%/bin/%HOME%", Some("me"), Some("/Users/me")),
            "me/bin//Users/me"
        );
        // 无值 → 原样保留（让用户看得见设置里写了什么）
        assert_eq!(expand_placeholders("%USER%/bin", None, None), "%USER%/bin");
        assert_eq!(expand_placeholders("%HOME%/bin", Some("me"), Some("")), "%HOME%/bin");
        // expand_user 委托后语义不变
        assert_eq!(expand_user("%USER%\\x", Some("u")), "u\\x");
        assert_eq!(expand_user("%HOME%/x", Some("u")), "%HOME%/x");
    }

    #[test]
    fn resolve_program_for_mac_accepts_app_bundle_directory() {
        // 造一个以 .app 结尾的真实目录（`.app` 在文件系统里就是目录）
        let bundle = tempfile::Builder::new()
            .prefix("ZGitProbe")
            .suffix(".app")
            .tempdir()
            .expect("tempdir");
        let text = bundle.path().to_string_lossy().to_string();

        // mac：目录 + .app 后缀 → 认
        assert_eq!(
            resolve_program_for(Platform::MacOS, Some(&text))
                .expect("应通过")
                .as_deref(),
            Some(text.as_str())
        );
        // Windows：只认文件 → 目录被拒（错误码仍是 GIT_FAILED）
        let err = resolve_program_for(Platform::Windows, Some(&text)).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("找不到"), "message={}", err.message);
    }

    #[test]
    fn missing_program_message_on_mac_mentions_app_bundle() {
        let err = resolve_program_for(Platform::MacOS, Some("/definitely/not/here")).expect_err("应失败");
        assert!(err.message.contains("找不到"), "message={}", err.message);
        assert!(err.message.contains(".app"), "message={}", err.message);
    }

    /* ------------------ 粘贴引号：显示名与启动必须同口径（v1.2.7） ------------------ */

    /// 造一个真实存在的临时文件，返回它的路径字符串（`TempPath` 随返回值一起交给调用方，
    /// 出作用域即删除 —— 不能只返回 `String`，那样临时文件会活到进程退出）。
    fn temp_program(suffix: &str) -> (tempfile::TempPath, String) {
        let file = tempfile::Builder::new()
            .prefix("ZGitProgram")
            .suffix(suffix)
            .tempfile()
            .expect("tempfile");
        let text = file.path().to_string_lossy().to_string();
        (file.into_temp_path(), text)
    }

    /// 资源管理器「复制为路径」给的是**带成对引号**的形态。
    ///
    /// 前端显示名会把它剥成 `CodeBuddy`（`tools.ts::stripQuotes`），启动这边不剥就是
    /// 「气泡说用 CodeBuddy 打开、点下去报找不到」。断言的是**返回值**而不只是「不报错」：
    /// 调用方要拿这个字符串去 `Command::new`，返回带引号的等于没修。
    #[test]
    fn quoted_program_path_is_unquoted_before_launching() {
        let (_guard, real) = temp_program(".exe");
        let quoted = format!("\"{real}\"");
        let resolved = resolve_program_for(Platform::Windows, Some(&quoted)).expect("带引号路径应能解析");
        assert_eq!(resolved.as_deref(), Some(real.as_str()), "应返回剥过引号的那份");
        // 两侧引号都被剥掉，不能只剥一边
        assert!(!resolved.as_deref().unwrap_or_default().contains('"'), "resolved={resolved:?}");
    }

    /// 落单的一侧引号（用户手动删了一半）同样要认 —— 与前端 `stripQuotes` 同口径。
    #[test]
    fn dangling_quote_is_tolerated_as_well() {
        let (_guard, real) = temp_program(".exe");
        for pattern in [format!("\"{real}"), format!("{real}\"")] {
            let resolved = resolve_program_for(Platform::Windows, Some(&pattern))
                .unwrap_or_else(|e| panic!("pattern={pattern} 应能解析：{}", e.message));
            assert_eq!(resolved.as_deref(), Some(real.as_str()), "pattern={pattern}");
        }
    }

    /// 第一步（按原样判定）的既有行为必须一个字节都不变：正确路径原样返回，不改写。
    ///
    /// 这条是「加了引号重试」之后最容易被顺手改坏的地方（比如实现成「无条件先剥」，
    /// 那会把路径首尾**真的**带引号这种极端值也改写掉）。
    #[test]
    fn plain_existing_program_path_is_returned_verbatim() {
        let (_guard, real) = temp_program(".exe");
        assert_eq!(
            resolve_program_for(Platform::Windows, Some(&real)).expect("应通过").as_deref(),
            Some(real.as_str())
        );
        // 前后空白仍按既有行为裁掉
        let padded = format!("  {real}  ");
        assert_eq!(
            resolve_program_for(Platform::Windows, Some(&padded)).expect("应通过").as_deref(),
            Some(real.as_str())
        );
    }

    /// 两次都不命中 → 仍是原来那条 `GIT_FAILED`，但**展示**剥过引号的那份路径。
    ///
    /// 用户看到的必须是 `D:\...\CodeBuddy.exe`：把引号一起显示出来，他会以为
    /// 程序名里真带引号，怎么改都改不对。
    #[test]
    fn quoted_missing_program_still_fails_and_reports_unquoted_path() {
        let quoted = "\"D:\\definitely\\not\\here\\CodeBuddy.exe\"";
        let err = resolve_program_for(Platform::Windows, Some(quoted)).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("找不到"), "message={}", err.message);
        assert!(
            err.message.contains("D:\\definitely\\not\\here\\CodeBuddy.exe"),
            "message={}",
            err.message
        );
        assert!(!err.message.contains('"'), "提示语里不该出现引号：message={}", err.message);
        // detail 也必须是剥过引号的那份（前端日志 / 排障看的是它）
        assert_eq!(err.detail.as_deref(), Some("D:\\definitely\\not\\here\\CodeBuddy.exe"));
    }

    /// 剥完只剩空串（粘了个 `"`）不能让提示语退化成「找不到 ，请在……」。
    #[test]
    fn quote_only_program_still_reports_a_readable_path() {
        let err = resolve_program_for(Platform::Windows, Some("\"")).expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("找不到"), "message={}", err.message);
        // 没有出现「找不到 ，」（空路径插进去的那个形态）
        assert!(!err.message.contains("找不到 ，"), "message={}", err.message);
    }

    /* --------------------- [QA] 验收补充用例 --------------------- */

    /// [QA] 带空格的 `.app` 路径必须**是一个** argv 元素（不能被空格拆成多个参数）。
    ///
    /// `/Applications/Visual Studio Code.app` 里有空格，一旦实现改成拼字符串再交给 shell，
    /// 就会变成 `/Applications/Visual` + `Code.app` 两个参数 → `open -a` 必然失败。
    #[test]
    fn qa_mac_editor_app_bundle_with_spaces_stays_one_argv() {
        const APP: &str = "/Applications/Visual Studio Code.app";
        let steps = plan(
            &Action::EditorWith(APP.to_string()),
            Platform::MacOS,
            Path::new(MAC_REPO),
        );
        assert_eq!(steps.len(), 1, "mac 编辑器只有一条候选");
        let step = &steps[0];
        assert_eq!(step.program, "/usr/bin/open");
        assert_eq!(
            step.args,
            vec!["-a".to_string(), APP.to_string(), MAC_REPO.to_string()]
        );
        assert_eq!(step.args.len(), 3, "带空格的应用路径不能被拆开");
        assert_eq!(step.args[1], APP, "argv[1] 必须是完整的 .app 路径");
        assert!(step.probe, "mac 编辑器必须探测退出码，才能把「打不开」报出来");
        assert!(!step.new_console && !step.no_window, "mac 不设 Windows 窗口标志");
        assert_eq!(step.cwd, None, "open 不接受 cwd，目录由它自己转交");
    }

    /// [QA] 带尾斜杠的 `.app/` 也要认成应用包，并且**原样**作为 `-a` 的参数。
    #[test]
    fn qa_mac_dir_app_bundle_with_trailing_slash() {
        const APP: &str = "/Applications/ForkLift.app/";
        let steps = plan(
            &Action::DirWith(APP.to_string()),
            Platform::MacOS,
            Path::new(MAC_REPO),
        );
        assert_eq!(
            steps,
            vec![plain_launch("/usr/bin/open", &["-a", APP, MAC_REPO])]
        );
        // 同一串若被当成普通可执行文件（后缀判定漏掉尾斜杠），program 就会是 APP 本身
        assert_eq!(steps[0].program, "/usr/bin/open");
    }

    /* ------------- v0.3.17：文件类 kind（三平台 × 两 kind × 路径形态） ------------- */

    /// 带**空格 + 中文**的文件路径（前端口径：正斜杠）。
    ///
    /// 这两个形态是本轮唯一的现场风险点：`explorer /select,` 的引号、`start ""` 的
    /// 空标题参数都是为它们存在的 —— 纯 ASCII 且无空格的路径两条写法都能跑通，测了等于没测。
    const FILE_FWD: &str = "D:/资料 备份/周报 2026.md";
    /// 同一路径进 Windows argv 时的形态（`native_path` 之后）：反斜杠，空格中文原样。
    const FILE_ARG: &str = "D:\\资料 备份\\周报 2026.md";
    /// 同一文件在 mac / Linux 侧的形态。
    const POSIX_FILE: &str = "/Users/me/我的 项目/周报 2026.md";
    /// 它的所在目录（Linux 的 `Reveal` 落点）。
    const POSIX_DIR: &str = "/Users/me/我的 项目";

    /// Windows：`/select,"<path>"` 与 `cmd /C start "" "<path>"`。
    #[test]
    fn plan_windows_file_kinds() {
        // ① Reveal = explorer /select,"<path>"
        let steps = plan(&Action::Reveal, Platform::Windows, Path::new(FILE_FWD));
        assert_eq!(steps.len(), 1, "explorer 只有一条候选");
        assert_eq!(steps[0].program, "explorer.exe");
        assert_eq!(steps[0].args, vec![format!("/select,\"{FILE_ARG}\"")]);
        assert!(steps[0].raw, "引号在参数中间，必须走 raw_arg 原样落地");
        assert!(!steps[0].probe, "explorer 成功也常返回 1，不能探测退出码");
        assert!(
            !steps[0].args[0]["/select,\"".len()..].contains('/'),
            "argv 里的路径部分必须是反斜杠：`explorer /select,D:/…` 不认"
        );
        // `/select,` 与路径之间不能有空格，且路径两侧的引号必须各出现一次
        assert!(steps[0].args[0].starts_with("/select,\""));
        assert!(steps[0].args[0].ends_with('"'));
        assert_eq!(steps[0].args[0].matches('"').count(), 2);

        // ② OpenFile = cmd /C start "" "<path>"
        let steps = plan(&Action::OpenFile, Platform::Windows, Path::new(FILE_FWD));
        assert_eq!(steps.len(), 1, "start 没有可回退的候选");
        assert_eq!(steps[0].program, "cmd.exe");
        assert_eq!(
            steps[0].args,
            vec![
                "/C".to_string(),
                "start".to_string(),
                String::new(),
                FILE_ARG.to_string(),
            ]
        );
        assert_eq!(
            steps[0].args[2], "",
            "空标题参数不能省：省掉后带空格的路径会被 start 当成窗口标题"
        );
        assert_eq!(steps[0].args[3], FILE_ARG, "路径必须是**一个** argv 元素（空格不被拆开）");
        assert!(!steps[0].raw, "start 那条走正常 arg()：Rust 会把空串拼成 \"\"");
        assert!(!steps[0].probe, "start 拉起即返回，退出码说明不了任何事");
        assert_eq!(steps[0].cwd, None, "文件类 kind 不设 cwd（目标由参数给）");
    }

    /// macOS：`open -R <path>` 与 `open <path>`。
    #[test]
    fn plan_mac_file_kinds() {
        // ① Reveal = open -R（Finder 里选中该文件）
        assert_eq!(
            plan(&Action::Reveal, Platform::MacOS, Path::new(POSIX_FILE)),
            vec![plain_launch("/usr/bin/open", &["-R", POSIX_FILE])]
        );
        // ② OpenFile = open <path>，探测退出码（「没有关联程序」要能报出来）
        assert_eq!(
            plan(&Action::OpenFile, Platform::MacOS, Path::new(POSIX_FILE)),
            vec![Launch {
                probe: true,
                ..plain_launch("/usr/bin/open", &[POSIX_FILE])
            }]
        );
    }

    /// Linux：`Reveal` 退回打开所在目录，`OpenFile` 交给 `xdg-open`。
    #[test]
    fn plan_linux_file_kinds() {
        // ① Reveal：那一侧没有通用的「选中文件」入口 → 退回打开所在目录
        assert_eq!(
            plan(&Action::Reveal, Platform::Linux, Path::new(POSIX_FILE)),
            vec![plain_launch("xdg-open", &[POSIX_DIR])]
        );
        // ② OpenFile：xdg-open 直接把文件交给默认程序
        assert_eq!(
            plan(&Action::OpenFile, Platform::Linux, Path::new(POSIX_FILE)),
            vec![plain_launch("xdg-open", &[POSIX_FILE])]
        );
    }

    /// 纯 ASCII 且无空格的路径：两条命令的骨架与带空格时一致，只有参数内容不同
    /// （回归护栏：别为了让空格用例过而给普通路径塞多余引号）。
    #[test]
    fn plan_file_kinds_plain_ascii_path_keeps_a_single_quoted_segment() {
        const PLAIN: &str = "D:/work/demo/a.txt";
        const PLAIN_ARG: &str = "D:\\work\\demo\\a.txt";
        let steps = plan(&Action::Reveal, Platform::Windows, Path::new(PLAIN));
        assert_eq!(steps[0].args, vec![format!("/select,\"{PLAIN_ARG}\"")]);
        let steps = plan(&Action::OpenFile, Platform::Windows, Path::new(PLAIN));
        assert_eq!(steps[0].args[2], "");
        assert_eq!(steps[0].args[3], PLAIN_ARG);
        // POSIX 侧不转分隔符（`native_path` 的 is_posix 分支）
        assert_eq!(
            plan(&Action::Reveal, Platform::Linux, Path::new("/work/demo/a.txt")),
            vec![plain_launch("xdg-open", &["/work/demo"])]
        );
    }

    /// `parent_dir` 的三平台形态（Linux Reveal 的落点靠它算）。
    #[test]
    fn parent_dir_handles_all_platform_shapes() {
        assert_eq!(parent_dir(FILE_ARG), "D:\\资料 备份");
        assert_eq!(parent_dir(POSIX_FILE), POSIX_DIR);
        // 根目录下的文件 → 根目录本身
        assert_eq!(parent_dir("/x.txt"), "/");
        // 没有分隔符（相对路径）→ 当前目录
        assert_eq!(parent_dir("x.txt"), ".");
        // 非法混入正斜杠的 Windows 路径也切得开（不依赖宿主平台 Path 语义）
        assert_eq!(parent_dir("D:/a/b"), "D:/a");
    }

    /// 两个文件类 kind **不看**设置里配的程序（`/select,` 只有 explorer 认，
    /// 「默认程序打开」的语义也不允许被设置改写成某个编辑器）。
    #[test]
    fn file_kinds_ignore_configured_program() {
        assert_eq!(resolute_kind(ShellKind::Reveal, None), Action::Reveal);
        assert_eq!(
            resolute_kind(ShellKind::Reveal, Some("C:\\Tools\\fm.exe")),
            Action::Reveal
        );
        assert_eq!(resolute_kind(ShellKind::OpenFile, None), Action::OpenFile);
        assert_eq!(
            resolute_kind(ShellKind::OpenFile, Some("/Applications/Cursor.app")),
            Action::OpenFile
        );
    }

    /// 目标不存在 → 如实报 `PATH_MISSING`（前端不预判，报错走既有 toast）。
    #[test]
    fn file_kinds_require_the_target_to_exist() {
        for kind in [ShellKind::Reveal, ShellKind::OpenFile] {
            let err = open("D:/definitely/not/a/file.txt", kind, None).expect_err("应失败");
            assert_eq!(err.code, ErrCode::PathMissing);
            assert!(kind.is_file_kind(), "{kind:?} 应被判成文件类");
        }
        // 目录类判据不变：传文件路径给 `dir` 仍然报错（`is_dir()` 那条老防线）
        assert!(!ShellKind::Dir.is_file_kind());
        assert!(!ShellKind::Term.is_file_kind());
        assert!(!ShellKind::Editor.is_file_kind());
    }

    // 说明：真正的「拉起 explorer / open / code」不作为单测执行 ——
    // 跑测试时弹出资源管理器 / Finder 窗口是污染。`plan()` 已经把「用什么程序、什么参数、
    // 什么 cwd、什么窗口标志」全部钉死，执行层只剩 `Command::spawn`。
}
