//! 能力层：不含业务动词，只提供可复用的「能力」。
//! 错误码 / 平台判定 / 数据目录 / base64 / DPI 适配 / 单实例 / git 进度行解析 / 子进程执行器。

pub mod b64;
pub mod error;
pub mod git_runner;
pub mod paths;
pub mod platform;
pub mod progress;
pub mod proxy;
pub mod single_instance;
pub mod window_fit;
