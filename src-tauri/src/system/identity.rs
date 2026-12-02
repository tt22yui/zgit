//! 提交署名（`git config --global user.name / user.email`）的读写（v0.3.18 · 账号管理 V1）。
//!
//! ## 为什么单独成模块
//!
//! 这是账号页里唯一会**写用户全局 git 配置**的地方。写坏一次的后果不是「设置没生效」，
//! 而是之后所有仓库的提交署名都变了 —— 所以校验、trim、错误文案都收在一处，
//! 命令层只做参数搬运。
//!
//! ## 作用域
//!
//! - 写入固定 `--global`：账号页管的是「这个人是谁」，不是某个仓库的例外；
//! - 读取除全局值外，还会顺带读当前仓库的 `--local` 覆盖，供界面提示
//!   「这个仓库单独设过，提交以仓库为准」。这只是提示，不改变写入作用域。
//!
//! ## 不碰仓库
//!
//! `git config --global` 不需要工作区，子进程统一在系统临时目录里跑。

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};

/// 姓名 / 邮箱的长度上限：只是防手滑粘进一整段文本，不是 git 的限制。
const MAX_IDENTITY_CHARS: usize = 200;

/// 账号页「署名」区块的数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitIdentity {
    /// 全局 `user.name`；未设置时是空串
    pub name: String,
    /// 全局 `user.email`；未设置时是空串
    pub email: String,
    /// 当前仓库的 `--local user.name`（没有仓库 / 没覆盖时为 `None`）
    pub local_name: Option<String>,
    /// 当前仓库的 `--local user.email`
    pub local_email: Option<String>,
}

/// 读全局署名 + 当前仓库的局部覆盖。
///
/// 读失败一律降级成空串：账号页不该因为「某台机器的 git 配置读不出来」整页打不开；
/// 真正的写错误会在 [`write`] 里如实报出来。
pub fn read(repo: Option<&Path>) -> GitIdentity {
    let dir = working_dir(repo);
    let name = get(&dir, &["config", "--global", "--get", "user.name"]).unwrap_or_default();
    let email = get(&dir, &["config", "--global", "--get", "user.email"]).unwrap_or_default();
    let local_name = repo
        .filter(|path| path.is_dir())
        .and_then(|path| get(path, &["config", "--local", "--get", "user.name"]));
    let local_email = repo
        .filter(|path| path.is_dir())
        .and_then(|path| get(path, &["config", "--local", "--get", "user.email"]));
    GitIdentity {
        name,
        email,
        local_name,
        local_email,
    }
}

/// 写全局署名，成功后返回重新读出来的完整结果。
///
/// 两步是分开的：姓名写成功、邮箱写失败时，磁盘上会留下「新姓名 + 旧邮箱」。
/// 与其做事务（git config 没有），不如把失败如实抛给用户再改一次 —— 半套身份
/// 至少是可读的，静默回滚反而会让人以为没点中。
pub fn write(name: &str, email: &str) -> Result<GitIdentity, AppError> {
    let (name, email) = validate(name, email)?;
    let dir = working_dir(None);
    for (key, value) in [("user.name", name.as_str()), ("user.email", email.as_str())] {
        let args = ["config", "--global", key, value];
        let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            return Err(GitRunner::failure("config", &out));
        }
    }
    Ok(read(None))
}

/// 校验并归一化姓名 / 邮箱（纯函数，可单测）。
///
/// 只拦「一定写不进 git」的形状：空、纯空白、带换行、超长。邮箱不强制含 `@` ——
/// git 本身不校验，有人确实用 `name@localhost` 这类内部标识，硬拦只会挡住合法用法。
pub fn validate(name: &str, email: &str) -> Result<(String, String), AppError> {
    let name = name.trim();
    let email = email.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写提交署名"));
    }
    if email.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "请填写邮箱"));
    }
    for (value, label) in [(name, "署名"), (email, "邮箱")] {
        if value.contains(['\n', '\r']) {
            return Err(AppError::new(
                ErrCode::GitFailed,
                format!("{label}里不能有换行"),
            ));
        }
        if value.chars().count() > MAX_IDENTITY_CHARS {
            return Err(AppError::new(
                ErrCode::GitFailed,
                format!("{label}太长了（上限 {MAX_IDENTITY_CHARS} 个字符）"),
            ));
        }
    }
    Ok((name.to_string(), email.to_string()))
}

/// 跑一次只读 `git config --get`；未设置（退出码 1）与失败都返回 `None`。
fn get(dir: &Path, args: &[&str]) -> Option<String> {
    let out = GitRunner::run(dir, args, None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// 子进程工作目录：`git config --global` 不需要仓库，统一在临时目录跑。
fn working_dir(repo: Option<&Path>) -> PathBuf {
    match repo {
        Some(path) if path.is_dir() => path.to_path_buf(),
        _ => std::env::temp_dir(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_trims_and_accepts_normal_identity() {
        let (name, email) = validate("  张三 ", " zhang@example.com\n").expect("应通过");
        assert_eq!(name, "张三");
        assert_eq!(email, "zhang@example.com");
    }

    #[test]
    fn validate_rejects_empty_fields() {
        assert!(validate(" ", "a@b.c").unwrap_err().message.contains("署名"));
        assert!(validate("张三", "  ").unwrap_err().message.contains("邮箱"));
    }

    #[test]
    fn validate_rejects_newlines_and_overlong_text() {
        assert!(validate("张\n三", "a@b.c").is_err());
        assert!(validate("张三", "a@b.c\nx").is_err());
        let long = "x".repeat(MAX_IDENTITY_CHARS + 1);
        assert!(validate(&long, "a@b.c").unwrap_err().message.contains("太长"));
    }

    #[test]
    fn working_dir_falls_back_to_temp() {
        assert_eq!(working_dir(None), std::env::temp_dir());
        assert_eq!(
            working_dir(Some(Path::new("D:/nope/not-a-dir"))),
            std::env::temp_dir()
        );
    }
}
