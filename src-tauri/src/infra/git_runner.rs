//! git 子进程执行器（架构文档 §B4「子进程」）。
//!
//! 硬约束：
//! - **绝不拼 shell 字符串**，一律 `Command::new("git").args([...])`（R-9 中文/空格路径安全）；
//! - 环境：`GIT_TERMINAL_PROMPT=0`（R-11 避免卡死等输入）、`GCM_INTERACTIVE=never`
//!   （v1.2.x：连 GCM 自己的 GUI 登录窗一起按住，登录只走应用内那张表单）、`LC_ALL=C`、
//!   读操作 `GIT_OPTIONAL_LOCKS=0`（杜绝读命令触发 `index.lock` 与写操作互撞）、
//!   `-c core.quotepath=false`（路径以 UTF-8 原样输出）；
//!   用户在设置里指定了 SSH 私钥时，再注入 `GIT_SSH_COMMAND`（见 [`crate::ssh`]）；
//!   开了 Windows 系统代理时再注入 `HTTP(S)_PROXY` / `NO_PROXY`（见 [`crate::proxy`]）；
//! - Windows 下 `CREATE_NO_WINDOW`，不闪黑框；
//! - 超时 kill 子进程：本地 30s / 网络 120s（§B5-1）；
//! - stdout/stderr 用 lossy 兜底解码，中文不丢。

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use wait_timeout::ChildExt;

use crate::error::{failed_command, AppError, ErrCode};

/// 本地命令超时（§B5-1）。
pub const LOCAL_TIMEOUT: Duration = Duration::from_secs(30);
/// 网络命令超时（fetch / pull / push / update_all，§B5-1）。
pub const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);

/// 单条命令超过这个耗时记 WARN（= 用户开始觉得"卡"的量级）。
const SLOW_MS: u128 = 500;

/// 杀掉进程树之后，等读线程收尾的宽限时间。
///
/// 正常情况下管道会立刻 EOF；但孙进程可能仍握着写端（Windows 上 `taskkill`
/// 也可能被权限拒绝），这时 `join()` 会一直阻塞 —— 见 [`join_reader_bounded`]。
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// 把参数拼成一行日志用的命令描述（截断，避免超大参数把日志撑爆）。
///
/// 只记**参数**，不记 stdin：提交信息走 `git commit -F -` 的 stdin，
/// 所以这里不会把用户的提交信息写进日志。
fn command_line(args: &[&str]) -> String {
    let joined = args.join(" ");
    if joined.chars().count() > 160 {
        let head: String = joined.chars().take(160).collect();
        format!("{head}…")
    } else {
        joined
    }
}

/// `CREATE_NO_WINDOW`：不创建控制台窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 一次 git 调用的原始结果。
#[derive(Debug, Clone, Default)]
pub struct GitOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl GitOutput {
    /// 退出码为 0。
    pub fn ok(&self) -> bool {
        self.code == 0
    }

    /// 非空 stdout（去首尾空白）。
    pub fn text(&self) -> &str {
        self.stdout.trim()
    }

    /// 按行切分并丢弃空行（只用于非 `-z` 输出）。
    pub fn lines(&self) -> impl Iterator<Item = &str> {
        self.stdout.lines().map(str::trim_end).filter(|l| !l.is_empty())
    }
}

/// git 执行器（纯静态方法，无状态）。
pub struct GitRunner;

impl GitRunner {
    /// 执行只读命令（注入 `GIT_OPTIONAL_LOCKS=0`）。
    pub fn run(
        repo: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<GitOutput, AppError> {
        Self::run_with(repo, args, stdin, timeout, true)
    }

    /// 执行写命令（`GIT_OPTIONAL_LOCKS=1`，允许刷新 index）。
    pub fn run_write(
        repo: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<GitOutput, AppError> {
        Self::run_with(repo, args, stdin, timeout, false)
    }

    /// 执行写命令，并把 **stderr 逐段回调**出去（长任务上报进度用）。
    ///
    /// 回调拿到的是一「段」而不是一行：git 的进度用 `\r` 原地刷新，按行切会
    /// 一次读到一大坨（见 `spawn_progress_reader`）。传进来的闭包只该做轻活
    /// （解析 + emit），它在**读取线程**上跑，阻塞会拖慢 git 的输出。
    ///
    /// 完整 stderr 仍然会被收集进 `GitOutput`：回调是旁路，不影响失败诊断。
    pub fn run_write_progress(
        repo: &Path,
        args: &[&str],
        timeout: Duration,
        on_line: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Result<GitOutput, AppError> {
        Self::run_inner_with(repo, args, None, timeout, false, None, Some(on_line))
    }

    /// 用**指定**的 `GIT_SSH_COMMAND` 跑一次只读命令（设置页「测试连接」用）。
    ///
    /// 与 [`Self::run`] 的唯一区别是 SSH 认证方式：这里不读全局私钥，
    /// 而是把调用方给的命令直接塞进环境，做到「先测后加」。
    pub fn run_with_ssh(
        repo: &Path,
        args: &[&str],
        timeout: Duration,
        ssh_command: &str,
    ) -> Result<GitOutput, AppError> {
        Self::run_inner(repo, args, None, timeout, true, Some(ssh_command))
    }

    /// 跑一条只读命令，把 **stdout 原样当字节**返回（v0.3.1 文件预览用）。
    ///
    /// 为什么不能复用 [`Self::run`]：`run` 的 stdout 是 `String`，非 UTF-8 字节会被
    /// lossy 替换成 `�` —— 图片（PNG/JPEG）经这一道就彻底废了。
    /// 这里 stdout 一字节不动，只有 **stderr** 走 lossy 解码（错误信息是给人看的）。
    ///
    /// 非零退出码转成用户可见错误（与 [`Self::run`] + [`Self::failure`] 同口径）。
    pub fn run_bytes(repo: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, AppError> {
        let mut cmd = Self::command_with(repo, true, None);
        cmd.arg("-c").arg("core.quotepath=false");
        cmd.args(args);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let started = std::time::Instant::now();
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                ::log::error!("git {} 启动失败：{e}", command_line(args));
                return Err(spawn_error(repo, args, &e));
            }
        };

        let out_handle = child.stdout.take().map(spawn_reader);
        let err_handle = child.stderr.take().map(spawn_reader);

        let status = match child.wait_timeout(timeout) {
            Ok(Some(status)) => status,
            Ok(None) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::warn!("git {} 超时 {}s，已终止", command_line(args), timeout.as_secs());
                return Err(AppError::new(
                    ErrCode::Timeout,
                    format!("操作超过 {} 秒，已终止", timeout.as_secs()),
                ));
            }
            Err(e) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::error!("git {} 等待进程失败：{e}", command_line(args));
                return Err(
                    AppError::new(ErrCode::GitFailed, "无法等待 git 进程结束").with_detail(e.to_string())
                );
            }
        };

        let stdout = join_reader(out_handle);
        let stderr = decode(join_reader(err_handle));
        let code = status.code().unwrap_or(-1);
        let elapsed_ms = started.elapsed().as_millis();
        if elapsed_ms >= SLOW_MS {
            ::log::warn!("git {} 慢：{elapsed_ms}ms（退出码 {code}）", command_line(args));
        } else {
            ::log::debug!("git {} 完成：{elapsed_ms}ms（退出码 {code}）", command_line(args));
        }

        if code != 0 {
            return Err(Self::failure(
                args.first().copied().unwrap_or("git"),
                &GitOutput { stdout: String::new(), stderr, code },
            ));
        }
        Ok(stdout)
    }

    /// 把一次失败结果包装为 `AppError`（记日志 + 分类 + 保留 stderr）。
    pub fn failure(command: &str, out: &GitOutput) -> AppError {
        log_failure(command, out);
        failed_command(command, &out.stderr)
    }

    fn run_with(
        repo: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
        read_only: bool,
    ) -> Result<GitOutput, AppError> {
        Self::run_inner(repo, args, stdin, timeout, read_only, None)
    }

    /// `run_inner` 的原签名保持不变（现有调用点一个都不动），内部转发到带回调的版本。
    fn run_inner(
        repo: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
        read_only: bool,
        ssh_override: Option<&str>,
    ) -> Result<GitOutput, AppError> {
        Self::run_inner_with(repo, args, stdin, timeout, read_only, ssh_override, None)
    }

    /// 真正的执行体；`ssh_override` 非空时用它替代全局私钥（测试连接）。
    ///
    /// `on_line` 非空时 stderr 会边读边回调（进度上报），否则沿用原来的
    /// 「读完再 join」—— 绝大多数命令不需要进度，不该为此多一层开销。
    fn run_inner_with(
        repo: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
        read_only: bool,
        ssh_override: Option<&str>,
        on_line: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    ) -> Result<GitOutput, AppError> {
        let mut cmd = Self::command_with(repo, read_only, ssh_override);
        // core.quotepath=false：中文/空格路径不做八进制转义（R-9）
        cmd.arg("-c").arg("core.quotepath=false");
        cmd.args(args);
        cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        // 埋点从 spawn 前开始算：用户抱怨的"卡住"包含启动进程本身
        let started = std::time::Instant::now();
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                ::log::error!("git {} 启动失败：{e}", command_line(args));
                return Err(spawn_error(repo, args, &e));
            }
        };

        // 提交信息走 stdin（`git commit -F -`）：独立线程写入，避免大 message 阻塞读取
        if let Some(input) = stdin {
            if let Some(mut pipe) = child.stdin.take() {
                let payload = input.as_bytes().to_vec();
                thread::spawn(move || {
                    let _ = pipe.write_all(&payload);
                    let _ = pipe.flush();
                    // pipe 在此 drop → 关闭 stdin，git 才会结束
                });
            }
        }

        // stdout / stderr 必须边跑边读，否则管道写满会死锁
        let out_handle = child.stdout.take().map(spawn_reader);
        // 有回调时 stderr 走进度读取器（按 \r/\n 切段），否则原样整段读
        let err_handle = child.stderr.take().map(|pipe| match on_line {
            Some(cb) => spawn_progress_reader(pipe, cb),
            None => spawn_reader(pipe),
        });

        let status = match child.wait_timeout(timeout) {
            Ok(Some(status)) => status,
            Ok(None) => {
                // 超时：杀进程树 + 有界回收读线程（见 `terminate_tree` / `join_reader_bounded`）
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::warn!(
                    "git {} 超时 {}s，已终止（等待 {}ms）",
                    command_line(args),
                    timeout.as_secs(),
                    started.elapsed().as_millis()
                );
                return Err(AppError::new(
                    ErrCode::Timeout,
                    format!("操作超过 {} 秒，已终止", timeout.as_secs()),
                ));
            }
            Err(e) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::error!("git {} 等待进程失败：{e}", command_line(args));
                return Err(AppError::new(ErrCode::GitFailed, "无法等待 git 进程结束").with_detail(e.to_string()));
            }
        };

        let stdout = decode(join_reader(out_handle));
        let stderr = decode(join_reader(err_handle));

        let code = status.code().unwrap_or(-1);
        let elapsed_ms = started.elapsed().as_millis();
        if elapsed_ms >= SLOW_MS {
            // 慢命令记 WARN 而不是 DEBUG：用户报"卡"的时候，这一条要能在默认级别看到
            ::log::warn!("git {} 慢：{elapsed_ms}ms（退出码 {code}）", command_line(args));
        } else {
            ::log::debug!("git {} 完成：{elapsed_ms}ms（退出码 {code}）", command_line(args));
        }

        Ok(GitOutput {
            stdout,
            stderr,
            code,
        })
    }

    /// 构造基础 `Command`（环境变量 + Windows 隐藏窗口）。
    ///
    /// SSH 私钥只影响联网命令（fetch / pull / push / ls-remote），
    /// 但**每条** git 命令都注入一次的成本为零，换来「调用方不用判断」的简单性。
    fn command_with(repo: &Path, read_only: bool, ssh_override: Option<&str>) -> Command {
        // v0.3.9（计划第 9 条）：程序名走 `git_path`（设置里指定的 exe；没指定就是 "git"）。
        // 换一处即可：`repo::probe()`、status、log 等全部经过本函数。
        let mut cmd = Command::new(crate::git_path::program());
        cmd.current_dir(repo);
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        /*
         * v1.2.x：再按住 **凭据助手自己的弹窗**。
         *
         * `GIT_TERMINAL_PROMPT=0` 只挡「终端里问用户名」，挡不住 GCM 的 GUI 登录窗
         * （`Git Credential Manager` 那张）。两者叠在一起就是双登录框：应用内弹一个、
         * GCM 又弹一个，用户在 GCM 上点取消后 git 直接失败，看起来像应用坏了。
         * `never` 只关「提示」，已保存的凭据照常取用；没有凭据时 GCM 直接返回空，
         * git 随即报 `could not read Username … terminal prompts disabled`，
         * 正好落进应用内那条「登录 → 存凭据 → 重试」的路。
         */
        cmd.env("GCM_INTERACTIVE", "never");
        cmd.env("LC_ALL", "C");
        cmd.env("GIT_OPTIONAL_LOCKS", if read_only { "0" } else { "1" });
        match ssh_override {
            Some(text) => {
                cmd.env("GIT_SSH_COMMAND", text);
            }
            None => crate::ssh::apply(&mut cmd),
        }
        /*
         * v1.2.x：跟随 Windows 系统代理。
         *
         * git 的 libcurl 不读 WinINET 的「系统代理」，浏览器能上网、git 却直连 ——
         * 国内最常见的后果就是克隆 / 拉取时报 `SSL_ERROR_SYSCALL, errno 0`，
         * 用户还以为是私有仓库要登录。细节（优先级、`ProxyOverride` → `NO_PROXY`
         * 的换算、TUN 模式为什么不能注入）见 [`crate::proxy`]。
         *
         * 只影响子进程，不动本进程也不动 git 全局配置。
         */
        crate::proxy::apply(&mut cmd);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd
    }
}

/// spawn 失败：仓库目录没了 → `PathMissing`；`NotFound` 即 R-1（git.exe 不存在）。
fn spawn_error(repo: &Path, args: &[&str], e: &std::io::Error) -> AppError {
    let command = args.first().copied().unwrap_or("git");
    // `current_dir` 不存在时各平台报的错不同：Windows 是 `NotADirectory`（os error 267），
    // macOS/Linux 是 `NotFound`（ENOENT）。只看 kind 会把「仓库目录没了」在 macOS 上说成
    // 「没装 Git」、在 Windows 上说成「无法启动 git 进程」—— 两种都不指向真正的原因。
    // （别改成按 kind 匹配：267 在旧版 Rust 里映射成 `Other`，跨版本不稳。）
    // ops / sync / shell 早就在入口处 is_dir() 前置判定并返回 PathMissing，这里补齐，
    // 让所有走 GitRunner 的路径口径一致（PathMissing 也会被前端映射成「路径不存在或无法读取」）。
    if !repo.is_dir() {
        return AppError::path_missing(repo);
    }
    if e.kind() == std::io::ErrorKind::NotFound {
        return AppError::new(ErrCode::GitMissing, "未找到 Git，请先安装 Git for Windows")
            .with_detail(format!("无法启动 `git {command}`：{e}"));
    }
    let err = AppError::new(ErrCode::GitFailed, "无法启动 git 进程")
        .with_detail(format!("cwd={} args=[{}]：{e}", repo.display(), args.join(" ")));
    log_failure(command, &GitOutput {
        stdout: String::new(),
        stderr: err.detail.clone().unwrap_or_default(),
        code: -1,
    });
    err
}

/// 起一个线程把管道读到底。
fn spawn_reader<R: Read + Send + 'static>(mut pipe: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::with_capacity(8192);
        let _ = pipe.read_to_end(&mut buf);
        buf
    })
}

fn join_reader(handle: Option<thread::JoinHandle<Vec<u8>>>) -> Vec<u8> {
    match handle {
        Some(h) => h.join().unwrap_or_default(),
        None => Vec::new(),
    }
}

/// 有界等待读线程：超过 `limit` 就放弃，返回已拿到的空结果。
///
/// 为什么不能直接 `join()`：`fetch` / `push` 会派生 `git-remote-http` / `ssh`
/// 这类**孙进程**，它们继承并一直握着 stdout/stderr 的写端。杀掉父进程后管道
/// 依然不会 EOF，`read_to_end` 卡在读取线程里，`join()` 于是永久阻塞 —— 「超时」
/// 这个错误码就永远发不出来，还白占一个线程。
///
/// 代价：放弃时泄漏一个读取线程和它的管道句柄（由杀进程与进程退出兜底回收）。
/// 这笔账是划算的：宁可漏一个已死的读取器，也要保证超时真的会返回。
fn join_reader_bounded(handle: Option<thread::JoinHandle<Vec<u8>>>, limit: Duration) -> Vec<u8> {
    let Some(handle) = handle else {
        return Vec::new();
    };
    let (tx, rx) = std::sync::mpsc::channel();
    // 另起一层线程去 join：`JoinHandle` 没有 `join_timeout`，只能这样给等待加上限。
    thread::spawn(move || {
        let _ = tx.send(handle.join().unwrap_or_default());
    });
    rx.recv_timeout(limit).unwrap_or_default()
}

/// 超时收尾：先杀**进程树**，再回收父进程。
///
/// `Child::kill()` 只作用于直接子进程（Windows 是 `TerminateProcess`），
/// git 的网络助手进程（`git-remote-http` / `ssh`）仍是活的，并且握着管道 ——
/// 这正是上面 [`join_reader_bounded`] 要存在的另一半原因。
///
/// Windows 用 `taskkill /T` 摘掉整棵树；Unix 侧 git 与本进程同属一个进程组，
/// 按组 kill 会连应用自己一起杀掉，所以这里只保证「父进程必死 + 读取有上限」，
/// 不引入 libc 依赖去做 `setpgid` 那一套。
fn terminate_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id().to_string();
        let mut cmd = Command::new("taskkill");
        cmd.args(["/T", "/F", "/PID", pid.as_str()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        // taskkill 自身失败不算问题：下面的 kill 仍然会收掉父进程
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// 读 stderr 并**按 `\r` 或 `\n` 切段**回调（进度上报专用）。
///
/// 为什么不能按行读：git 的进度是用 `\r` 回到行首原地刷新的，
/// 一次 `Receiving objects: 0%\r…40%\r…100%` 全在同一「行」里。
/// 用 `read_to_end` + 按 `\n` 切，要么等到进程结束才拿到，要么只拿到最后一段。
///
/// 返回值和 `spawn_reader` 一致（完整 stderr），失败诊断照旧。
fn spawn_progress_reader<R: Read + Send + 'static>(
    mut pipe: R,
    on_line: Arc<dyn Fn(&str) + Send + Sync>,
) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut all: Vec<u8> = Vec::with_capacity(8192);
        let mut pending: Vec<u8> = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    all.extend_from_slice(&buf[..n]);
                    for &byte in &buf[..n] {
                        if byte == b'\r' || byte == b'\n' {
                            if !pending.is_empty() {
                                let text = String::from_utf8_lossy(&pending).to_string();
                                on_line(text.trim_end());
                                pending.clear();
                            }
                        } else {
                            pending.push(byte);
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            on_line(String::from_utf8_lossy(&pending).trim_end());
        }
        all
    })
}

/// UTF-8 解码；非法字节用 lossy 兜底（中文不丢）。
fn decode(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

/// 失败日志：只记命令名、退出码、stderr 前 200 字符（不记文件内容/提交信息全文）。
fn log_failure(command: &str, out: &GitOutput) {
    let head: String = out.stderr.chars().take(200).collect();
    eprintln!(
        "[zgit] git {} 失败 · 退出码 {} · {}",
        command,
        out.code,
        head.replace(['\n', '\r'], " ")
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_keeps_short_args_and_truncates_long_ones() {
        assert_eq!(command_line(&["log", "-1", "--format=%H"]), "log -1 --format=%H");
        // 超长参数截到 160 字并加省略号：日志里不该出现整段 diff / 长路径
        let long = "a".repeat(400);
        let text = command_line(&["show", long.as_str()]);
        assert!(text.ends_with('…'));
        assert_eq!(text.chars().count(), 161);
    }

    /// 读线程永不结束时，有界等待必须按时返回。
    ///
    /// 这条守的是「超时真的会返回」：真实现里读者卡在 `read_to_end` 等一个
    /// 被孙进程握住的管道，`join()` 会无限阻塞（见 `join_reader_bounded` 的注释）。
    #[test]
    fn bounded_join_gives_up_instead_of_blocking_forever() {
        let handle = thread::spawn(|| {
            thread::sleep(Duration::from_secs(2));
            Vec::new()
        });
        let started = std::time::Instant::now();
        let got = join_reader_bounded(Some(handle), Duration::from_millis(50));
        assert!(got.is_empty());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "有界等待应在 50ms 量级返回，实测 {:?}",
            started.elapsed()
        );
    }

    /// 在系统临时目录跑，避免依赖仓库路径。
    fn temp_dir() -> std::path::PathBuf {
        std::env::temp_dir()
    }

    #[test]
    fn runs_git_version_and_reports_exit_code() {
        let out = GitRunner::run(&temp_dir(), &["--version"], None, LOCAL_TIMEOUT).expect("spawn git");
        assert_eq!(out.code, 0, "git --version 应成功：{}", out.stderr);
        assert!(out.stdout.contains("git version"), "unexpected: {}", out.stdout);
    }

    /// 子进程必须拿到「两把锁」：终端提问关掉 + 凭据助手的 GUI 弹窗关掉。
    ///
    /// 用 git 别名跑一句 `echo`，把子进程真实继承到的环境变量读回来 ——
    /// 这条守的是「登录框只出现一次」：`GCM_INTERACTIVE` 漏了，GCM 会自己再弹一个窗
    /// （用户删掉凭据后就会看到它，和 ZGit 的表单抢焦点）。
    #[test]
    fn child_processes_never_prompt_for_credentials() {
        let out = GitRunner::run(
            &temp_dir(),
            &[
                "-c",
                "alias.zenv=!printf '%s|%s' \"$GIT_TERMINAL_PROMPT\" \"$GCM_INTERACTIVE\"",
                "zenv",
            ],
            None,
            LOCAL_TIMEOUT,
        )
        .expect("spawn git");
        assert_eq!(out.code, 0, "别名执行失败：{}", out.stderr);
        assert_eq!(out.text(), "0|never", "凭据提示必须两把都关：{}", out.text());
    }

    #[test]
    fn captures_stderr_and_nonzero_code() {
        let out = GitRunner::run(&temp_dir(), &["rev-parse", "--show-toplevel"], None, LOCAL_TIMEOUT)
            .expect("spawn git");
        assert_ne!(out.code, 0);
        assert!(!out.stderr.trim().is_empty());
    }

    #[test]
    fn timeout_kills_child() {
        // git 没有 sleep，用 --paginate + 无输入的 help 不可靠，这里用一个必定超时的短超时跑大命令
        let start = std::time::Instant::now();
        let result = GitRunner::run(
            &temp_dir(),
            &["log", "--all", "--max-count=1", "--format=%H"],
            None,
            Duration::from_millis(1),
        );
        // 极小超时下可能是 Timeout，也可能在 1ms 内就完成（无仓库时立刻失败），两者都可接受
        match result {
            Err(err) => assert_eq!(err.code, ErrCode::Timeout, "应报超时：{:?}", err),
            Ok(_) => assert!(start.elapsed() < Duration::from_secs(30)),
        }
    }

    #[test]
    fn decodes_non_utf8_lossy() {
        let text = decode(vec![0x61, 0xff, 0x62]);
        assert!(text.starts_with('a'));
        assert!(text.ends_with('b'));
    }

    #[test]
    fn missing_program_maps_to_git_missing() {
        // 目录必须**真的存在**：spawn_error 现在先判 `is_dir()`，用 `"."` 的话
        // 一旦测试进程的 cwd 被删（临时目录回收竞态）就会误判成 PathMissing。
        let dir = tempfile::tempdir().expect("tempdir");
        let err = spawn_error(
            dir.path(),
            &["--version"],
            &std::io::Error::new(std::io::ErrorKind::NotFound, "boom"),
        );
        assert_eq!(err.code, ErrCode::GitMissing);
    }
}
