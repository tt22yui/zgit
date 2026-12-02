//! 纯解析器集合（架构文档 §A2）。
//!
//! 全部是**纯函数 + `#[cfg(test)]` 单测**，不碰文件系统、不起子进程，
//! 夹具字符串直接来自实测的 git 输出（`-z` 用 `\0`，记录分隔用 `\x1f`/`\x1e`）。

pub mod log_fmt;
pub mod numstat;
pub mod porcelain_v2;
pub mod refs_fmt;

/// 记录内字段分隔符（`%x1f`）。
pub const FIELD_SEP: char = '\u{1f}';
/// 记录之间分隔符（`%x1e`）。
pub const RECORD_SEP: char = '\u{1e}';
/// NUL，`-z` 模式的路径/记录分隔符。
pub const NUL: char = '\0';
