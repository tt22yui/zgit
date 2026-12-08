//! 与「这台机器 / 这个用户的环境」打交道：偏好文件、起外部程序、自更新、凭据助手、私钥、git 可执行路径。

pub mod credential;
pub mod git_path;
pub mod github_device;
pub mod identity;
pub mod prefs;
pub mod shell;
pub mod ssh;
pub mod tools;
pub mod update;
