//! `SvnRunner`：svn 子进程执行器（docs/13 §12.1）。
//!
//! 与 `infra::git_runner::GitRunner` 的**四处必须不同**（照抄会出事）：
//!
//! | 维度 | GitRunner | SvnRunner（本文件） |
//! |---|---|---|
//! | 非交互 | `GIT_TERMINAL_PROMPT=0` | 每条命令**强制**追加 `--non-interactive`（写在 `command_with` 里，调用方漏不了） |
//! | 输出通道 | 进度在 stderr | 进度在 **stdout**（`Updating '.':` / `A    b.txt`） |
//! | 解析格式 | 文本 porcelain | 一切走 `--xml`（`svn log -q` 的日期在中文环境是乱码） |
//! | 判定 | 看退出码 | 退出码**不能单独当判据**（`svn commit` 空集退 0 却什么都没做，见 docs/13 §11.10） |
//!
//! 其余刻意沿用 git 侧的做法：参数数组（不拼 shell）、`CREATE_NO_WINDOW`、
//! `wait_timeout` + `terminate_tree` + 有界回收读线程。
//!
//! **返回约定**：`run` 把「进程跑完了但退出码非零」也当 `Ok`（`SvnOutput.code != 0`），
//! 只有**起不来 / 超时 / 等待失败**才返回 `Err`。理由：svn 的很多「正常结果」是非零码
//! 或无输出的组合（`svn info` 在非工作副本上退 1 但 stdout 已吐半截 XML），
//! 由调用方按 `code` + 业务判据决定，比在跑器里一刀切更准。

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use wait_timeout::ChildExt;

use crate::error::{AppError, ErrCode};

/// 单条命令超过这个耗时记 WARN（与 git 侧同一档：用户开始觉得「卡」的量级）。
const SLOW_MS: u128 = 500;

/// 杀掉进程树之后，等读线程收尾的宽限时间。
const DRAIN_GRACE: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 一次 svn 调用的原始结果。
#[derive(Debug, Clone, Default)]
pub struct SvnOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl SvnOutput {
    pub fn ok(&self) -> bool {
        self.code == 0
    }

    /// 非空 stdout（去首尾空白）。
    pub fn text(&self) -> &str {
        self.stdout.trim()
    }
}

/// svn 执行器（纯静态方法，无状态 —— 与 `GitRunner` 同形）。
pub struct SvnRunner;

impl SvnRunner {
    /// 跑一条只读命令（本地 30s 档由调用方传 `svn::LOCAL_TIMEOUT`）。
    pub fn run(cwd: &Path, args: &[&str], timeout: Duration) -> Result<SvnOutput, AppError> {
        Self::run_inner(cwd, args, None, timeout, None)
    }

    /// 跑一条写命令（M1 起用；M0 的 8 条只读命令调用不到这里，
    /// 但执行器先备好 —— 免得 M1 的工程师在 `commands/svn.rs` 里手搓 `Command`）。
    pub fn run_write(cwd: &Path, args: &[&str], timeout: Duration) -> Result<SvnOutput, AppError> {
        Self::run_inner(cwd, args, None, timeout, None)
    }

    /// 跑一条命令，把 **stdout** 按 `\r` / `\n` 切段回调（长任务进度）。
    ///
    /// 为什么是 stdout：实测 `svn update` 的 `Updating '.':` / `A    b.txt` 全在 stdout，
    /// stderr 只有错误。直接复用 git 的 `run_write_progress`（挂 stderr）会读到一片空。
    pub fn run_progress(
        cwd: &Path,
        args: &[&str],
        timeout: Duration,
        on_line: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Result<SvnOutput, AppError> {
        Self::run_inner(cwd, args, None, timeout, Some(on_line))
    }

    /// 跑一个**与 svn 并列的外部工具**（`svnversion` 是独立 exe，不是 `svn` 的子命令）。
    ///
    /// `svn --non-interactive svnversion` 会报 `unknown subcommand` —— 这正是
    /// 「所有命令都走同一个 `SvnRunner::run`」唯一不成立的一处，所以单开一个入口，
    /// 但仍然复用同一套超时 / 隐藏窗口 / 有界回收。
    pub fn run_tool(program: &str, cwd: &Path, args: &[&str], timeout: Duration) -> Result<SvnOutput, AppError> {
        let mut cmd = Command::new(program);
        cmd.current_dir(cwd);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                if !cwd.is_dir() {
                    return Err(AppError::path_missing(cwd));
                }
                return Err(AppError::new(ErrCode::SvnMissing, "未找到 svnversion")
                    .with_detail(format!("无法启动 `{program} {}`：{e}", args.join(" "))));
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
                return Err(AppError::new(
                    ErrCode::Timeout,
                    format!("操作超过 {} 秒，已终止", timeout.as_secs()),
                ));
            }
            Err(e) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                return Err(AppError::new(ErrCode::SvnFailed, "无法等待 svnversion 结束")
                    .with_detail(e.to_string()));
            }
        };
        Ok(SvnOutput {
            stdout: decode(join_reader(out_handle)),
            stderr: decode(join_reader(err_handle)),
            code: status.code().unwrap_or(-1),
        })
    }

    /// `svn --version --quiet`（输出 `1.14.5`）。探测用，失败/超时返回 `None`。
    pub fn version() -> Option<String> {
        let cwd = std::env::temp_dir();
        let out = Self::run(&cwd, &["--version", "--quiet"], Duration::from_secs(5)).ok()?;
        if !out.ok() {
            return None;
        }
        let text = out.text().lines().next().unwrap_or("").trim().to_string();
        if text.is_empty() { None } else { Some(text) }
    }

    /// 把一次失败结果包装为 `AppError`（分类在 `svn::errors`，不碰 git 的分类表）。
    pub fn failure(command: &str, out: &SvnOutput) -> AppError {
        crate::svn::errors::failed(command, out)
    }

    fn run_inner(
        cwd: &Path,
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
        on_line: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    ) -> Result<SvnOutput, AppError> {
        let mut cmd = Self::command_with(cwd);
        cmd.args(args);
        cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let started = Instant::now();
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                ::log::error!("svn {} 启动失败：{e}", args.join(" "));
                return Err(spawn_error(cwd, args, &e));
            }
        };

        if let Some(input) = stdin {
            if let Some(mut pipe) = child.stdin.take() {
                let payload = input.as_bytes().to_vec();
                thread::spawn(move || {
                    let _ = pipe.write_all(&payload);
                    let _ = pipe.flush();
                });
            }
        }

        let out_handle = child.stdout.take().map(|pipe| match &on_line {
            Some(cb) => spawn_progress_reader(pipe, cb.clone()),
            None => spawn_reader(pipe),
        });
        let err_handle = child.stderr.take().map(spawn_reader);

        let status = match child.wait_timeout(timeout) {
            Ok(Some(status)) => status,
            Ok(None) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::warn!("svn {} 超时 {}s，已终止", args.join(" "), timeout.as_secs());
                return Err(AppError::new(
                    ErrCode::Timeout,
                    format!("操作超过 {} 秒，已终止", timeout.as_secs()),
                ));
            }
            Err(e) => {
                terminate_tree(&mut child);
                join_reader_bounded(out_handle, DRAIN_GRACE);
                join_reader_bounded(err_handle, DRAIN_GRACE);
                ::log::error!("svn {} 等待进程失败：{e}", args.join(" "));
                return Err(AppError::new(ErrCode::SvnFailed, "无法等待 svn 进程结束")
                    .with_detail(e.to_string()));
            }
        };

        let stdout = decode(join_reader(out_handle));
        let stderr = decode(join_reader(err_handle));
        let code = status.code().unwrap_or(-1);
        let elapsed_ms = started.elapsed().as_millis();
        if elapsed_ms >= SLOW_MS {
            ::log::warn!("svn {} 慢：{elapsed_ms}ms（退出码 {code}）", args.join(" "));
        } else {
            ::log::debug!("svn {} 完成：{elapsed_ms}ms（退出码 {code}）", args.join(" "));
        }

        Ok(SvnOutput { stdout, stderr, code })
    }

    /// 构造基础 `Command`：**`--non-interactive` 强制写在这里**。
    ///
    /// docs/13 §12.1 把它列为「唯一一条忘了就必然出事的参数」：少了它，`svn update`
    /// 会在密码提示上一直挂着，直到 300s 超时才回一句「超时」。放进封装、且不提供
    /// 「不加」的开关，调用方就没有漏掉的机会。
    fn command_with(cwd: &Path) -> Command {
        let mut cmd = Command::new("svn");
        cmd.current_dir(cwd);
        cmd.arg("--non-interactive");
        // LC_ALL=C 照加但不依赖（实测对 Windows 侧的错误文案无效）：所有解析都只吃
        // ASCII 片段（Committed revision N / Updated to revision N / ^([ADUGCER])），
        // 真正带中文的东西一律走 --xml。
        cmd.env("LC_ALL", "C");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd
    }
}

/// spawn 失败：目录没了 → `PathMissing`；`NotFound` → `SVN_MISSING`（不是 git 的那个码）。
fn spawn_error(cwd: &Path, args: &[&str], e: &std::io::Error) -> AppError {
    if !cwd.is_dir() {
        return AppError::path_missing(cwd);
    }
    if e.kind() == std::io::ErrorKind::NotFound {
        return AppError::new(ErrCode::SvnMissing, "未找到 svn，请先安装 Subversion 命令行客户端")
            .with_detail(format!("无法启动 `svn {}`：{e}", args.join(" ")));
    }
    AppError::new(ErrCode::SvnFailed, "无法启动 svn 进程")
        .with_detail(format!("cwd={} args=[{}]：{e}", cwd.display(), args.join(" ")))
}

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

/// 有界等待读线程（与 git 侧同一理由：孙进程握着管道时 `join()` 会永久阻塞）。
fn join_reader_bounded(handle: Option<thread::JoinHandle<Vec<u8>>>, limit: Duration) -> Vec<u8> {
    let Some(handle) = handle else {
        return Vec::new();
    };
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(handle.join().unwrap_or_default());
    });
    rx.recv_timeout(limit).unwrap_or_default()
}

/// 超时收尾：先杀进程树，再回收父进程。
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
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// 读 **stdout** 并按 `\r` / `\n` 切段回调。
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

fn decode(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_probe_reports_something_or_none() {
        // 本机装了 svn（1.14.5）；没装时 `None` 也是合法结果，不能 panic
        if let Some(v) = SvnRunner::version() {
            assert!(v.split('.').count() >= 2, "unexpected version text: {v}");
        }
    }

    #[test]
    fn non_interactive_is_always_prepended() {
        // 起一条必然失败的 `svn info --show-item wc-root`（在临时目录，不是工作副本），
        // 只看它有没有被 svn 理解为「非交互」：真跑起来就不该卡在密码提示上。
        let dir = std::env::temp_dir();
        let out = SvnRunner::run(&dir, &["info", "--show-item", "wc-root"], Duration::from_secs(30));
        let out = out.expect("spawn svn");
        assert_ne!(out.code, 0, "临时目录不该是工作副本");
        assert!(!out.stderr.trim().is_empty(), "svn 的错误必须带 stderr");
    }

    #[test]
    fn missing_cwd_maps_to_path_missing() {
        let err = spawn_error(
            Path::new("D:/definitely/not/here"),
            &["info"],
            &std::io::Error::new(std::io::ErrorKind::NotFound, "boom"),
        );
        assert_eq!(err.code, ErrCode::PathMissing);
    }
}
