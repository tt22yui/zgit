//! SSH 认证：可选的「指定私钥」注入（v0.6）。
//!
//! 背景：`git push` 走 SSH 时只会按 `~/.ssh` 的默认规则找钥匙，
//! 机器上装了同类客户端这类自带专属密钥的软件时，会出现
//! 「同类客户端能推、zgit 推不了（`Permission denied (publickey)`）」的割裂。
//! 这里让用户在 设置 → Git 里指一把私钥，zgit 所有 git 子进程就统一
//! 用 `GIT_SSH_COMMAND` 把 `-i <key>` 显式递给 ssh。
//!
//! 硬约束：
//! - **不关掉主机指纹校验**（`StrictHostKeyChecking=accept-new`：首次自动记，
//!   之后变了就报错），不像某些客户端直接 `no`；
//! - `NumberOfPasswordPrompts=0`：非交互进程没有 tty，让 ssh 立刻失败而不是
//!   卡在「Enter passphrase / password」上等 30 秒超时；
//! - `IdentitiesOnly=yes`：只用指定的这把，不让 ssh 再去挨个试 `~/.ssh` 里的默认钥匙；
//! - 路径统一成 `/` 分隔（`GIT_SSH_COMMAND` 由 git 交给 sh 解析，反斜杠容易被吃掉）。
//!
//! 全局状态（`OnceLock<RwLock<..>>`）而不是塞进 `AppState`：`GitRunner` 是纯静态的，
//! `sync.rs` / `refs.rs` 等十来个模块直接 `GitRunner::run_write(..)`，改成层层传参会污染
//! 所有签名；私钥路径是「整进程一份」的配置，用全局最贴合。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{OnceLock, RwLock};

use crate::error::{AppError, ErrCode};

/// 判断「像不像私钥」时最多读的字节数。
///
/// `-----BEGIN OPENSSH PRIVATE KEY-----` 之类的头就在前十来字节，
/// 120 是改造前就用的值，保持语义不变，只是不再把整个文件读进内存。
const HEAD_BYTES: usize = 120;

/// 进程级私钥路径（`None` = 不注入，按系统默认查找）。
static SSH_KEY: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn slot() -> &'static RwLock<Option<String>> {
    SSH_KEY.get_or_init(|| RwLock::new(None))
}

/// 设置当前私钥（`None` / 空串 = 取消注入）。
///
/// 值有变化时打一行日志：排查「为什么推送还是被拒」时，
/// 第一件事就是确认进程里到底用没用上私钥。
pub fn set_key(value: Option<String>) {
    let normalized = normalize(value);
    let changed = key() != normalized;
    if let Ok(mut guard) = slot().write() {
        *guard = normalized.clone();
    }
    if changed {
        match &normalized {
            Some(path) => eprintln!("[zgit] SSH 私钥 = {path}"),
            None => eprintln!("[zgit] SSH 私钥 = 未指定（按系统 ~/.ssh 的默认规则查找）"),
        }
    }
}

/// 当前生效的私钥路径。
pub fn key() -> Option<String> {
    slot().read().ok().and_then(|guard| guard.clone())
}

/// 是否配置了私钥（错误文案据此给不同建议）。
pub fn has_key() -> bool {
    key().is_some()
}

/// 归一化：去空白、去首尾引号、`\` → `/`；空串变 `None`。
pub fn normalize(key: Option<String>) -> Option<String> {
    let raw = key?;
    let text = raw.trim().trim_matches('"').trim();
    if text.is_empty() {
        return None;
    }
    Some(text.replace('\\', "/"))
}

/// 校验用户填的路径确实是一把可用私钥；返回归一化后的绝对路径。
///
/// 只做「读得到 + 内容像私钥」两步，**不解析密码学格式**（那要 ssh-keygen，
/// 还要区分 RSA / ed25519 / PuTTY ppk，收益不大）。
pub fn validate(key: &str) -> Result<String, AppError> {
    let Some(path) = normalize(Some(key.to_string())) else {
        return Err(AppError::new(ErrCode::PathMissing, "私钥路径是空的"));
    };
    let file = PathBuf::from(&path);
    if !file.is_file() {
        return Err(AppError::new(ErrCode::PathMissing, "找不到这个私钥文件")
            .with_detail(format!("{path}：不是文件或不可读")));
    }
    // 只读开头一小段就够判断「像不像私钥」：`std::fs::read` 会把用户误选的大文件
    // （几个 GB 的镜像 / 数据库文件）整个读进内存，而这里只用到前 120 字节。
    let head = std::fs::File::open(&file)
        .and_then(|file| {
            let mut buf = Vec::with_capacity(HEAD_BYTES);
            file.take(HEAD_BYTES as u64).read_to_end(&mut buf)?;
            Ok(buf)
        })
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .map_err(|e| AppError::new(ErrCode::PathMissing, "私钥文件读不出来").with_detail(format!("{path}：{e}")))?;
    if !head.contains("PRIVATE KEY") {
        return Err(AppError::new(ErrCode::GitFailed, "这个文件不像 SSH 私钥")
            .with_detail(format!("{path}：开头没有 `PRIVATE KEY`，是不是选成 .pub 了？")));
    }
    Ok(path)
}

/// 拼 `GIT_SSH_COMMAND`（纯函数，供单测与命令回显）。
pub fn build_command(key: &str) -> String {
    let path = key.replace('\\', "/").replace('"', "");
    format!(
        "ssh -i \"{path}\" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o NumberOfPasswordPrompts=0"
    )
}

/// 给一个 git `Command` 注入 SSH 环境（没配置私钥时什么都不做）。
pub fn apply(cmd: &mut Command) {
    if let Some(key) = key() {
        cmd.env("GIT_SSH_COMMAND", build_command(&key));
    }
}

/// 用**指定**私钥探测一次远端（设置页「测试连接」）：`git ls-remote --heads <remote>`。
///
/// 不依赖全局状态：传进来的 key 直接生效，用户可以「先测再加」。
pub fn probe_remote(repo: &Path, remote: &str, key: &str) -> Result<String, AppError> {
    let command = build_command(key);
    let args = ["ls-remote", "--heads", remote];
    let out = crate::git_runner::GitRunner::run_with_ssh(
        repo,
        &args,
        crate::git_runner::NETWORK_TIMEOUT,
        &command,
    )?;
    if !out.ok() {
        return Err(crate::git_runner::GitRunner::failure("ls-remote", &out));
    }
    let branches = out.lines().count();
    Ok(format!("认证通过：{remote} 有 {branches} 个分支"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_trims_quotes_and_backslashes() {
        assert_eq!(
            normalize(Some("  \"C:\\Users\\me\\.ssh\\id_ed25519\"  ".to_string())),
            Some("C:/Users/me/.ssh/id_ed25519".to_string())
        );
        assert_eq!(normalize(Some("   ".to_string())), None);
        assert_eq!(normalize(None), None);
    }

    #[test]
    fn build_command_quotes_path_and_disables_prompts() {
        let text = build_command("C:/Users/张 三/.ssh/id_ed25519");
        assert!(text.starts_with("ssh -i \"C:/Users/张 三/.ssh/id_ed25519\""), "{text}");
        assert!(text.contains("IdentitiesOnly=yes"), "{text}");
        assert!(text.contains("NumberOfPasswordPrompts=0"), "{text}");
        // 不能把关掉指纹校验的写法带进来
        assert!(!text.contains("StrictHostKeyChecking=no"), "{text}");
    }

    #[test]
    fn build_command_has_exactly_two_quotes() {
        // 路径里的引号被剥掉，剩下的只有包路径的那一对
        assert_eq!(build_command("C:/a\"b/id_ed25519").matches('"').count(), 2);
    }

    #[test]
    fn validate_rejects_missing_and_non_key_files() {
        assert_eq!(validate("").unwrap_err().code, ErrCode::PathMissing);
        assert_eq!(validate("D:/nope/id_ed25519").unwrap_err().code, ErrCode::PathMissing);

        let dir = tempfile::tempdir().expect("tempdir");
        let not_a_key = dir.path().join("id_rsa.pub");
        std::fs::write(&not_a_key, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... me@host\n").expect("write");
        let err = validate(&not_a_key.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("不像 SSH 私钥"), "{}", err.message);
    }

    #[test]
    fn validate_accepts_key_like_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let key = dir.path().join("id_ed25519");
        std::fs::write(&key, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n")
            .expect("write");
        let path = validate(&key.to_string_lossy()).expect("应通过");
        assert!(path.ends_with("id_ed25519"));
    }

    /// 误选了一个超大文件：只读开头 120 字节，但「头里有 PRIVATE KEY」依然要认成私钥。
    ///
    /// 这条守的是 [`HEAD_BYTES`] 的读取上限不会把正常私钥判死；同时它跑得飞快 ——
    /// 旧实现会把整个 4 MB 内容读进内存只为看前 120 字节。
    #[test]
    fn validate_reads_only_the_head_of_a_large_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let key = dir.path().join("big_key");
        let mut content = Vec::from("-----BEGIN OPENSSH PRIVATE KEY-----\n".as_bytes());
        content.extend(std::iter::repeat(b'A').take(4 * 1024 * 1024));
        std::fs::write(&key, &content).expect("write");
        assert!(validate(&key.to_string_lossy()).is_ok(), "头部有关键字就应通过");
    }

    #[test]
    fn global_slot_round_trips() {
        // 全局槽是进程级的，这里只用「设 → 读 → 清」验证语义，避免污染其它用例的假设
        set_key(Some("D:/tmp/k".to_string()));
        assert!(has_key());
        assert_eq!(key(), Some("D:/tmp/k".to_string()));
        set_key(Some("  ".to_string()));
        assert!(!has_key());
    }
}
