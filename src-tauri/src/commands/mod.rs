//! IPC 命令层：按业务域分文件，一条 `#[tauri::command]` 就是前端能调的一个动作。
//!
//! 拆分口径**以注册表（`app.rs` 的 `generate_handler![]`）里的分段注释为准**：
//!
//! | 文件 | 域 | 条数 |
//! |---|---|---|
//! | `env` | 环境与偏好（探测 git / 偏好 / 最近仓库 / SSH 私钥 / 凭据 / Git 路径 / 署名） | 15 |
//! | `repo` | 打开 / 刷新 / 初始化 / 克隆 | 4 |
//! | `read` | 只读数据（refs / log / 提交总数 / status / 提交详情 / 贮藏列表 / 预览 / 远端 tag） | 9 |
//! | `diff_window` | 对比窗口（开窗 / 取标签 / 关标签 / 忽略空白 / 全文件） | 5 |
//! | `stage` | 暂存与提交 / 放弃更改 / 忽略 | 9 |
//! | `sync` | 同步（fetch / pull ×3 / push / push_all / update ×2 / force ×2 / 推送上下文） | 14 |
//! | `branch` | 分支与 tag 的检出 / 推送 / 删除 / 改名 | 11 |
//! | `stash` | 贮藏 | 7 |
//! | `history` | 提交级写操作（标签 / 补丁 / 回滚 / 重置 / 检出 / 改信息 / 拣选 / 合并 / 变基） | 13 |
//! | `conflict` | 冲突解决 | 8 |
//! | `prefs` | 标签页会话 + 日志级别 | 4 |
//! | `system` | 本机打开 / 数据目录 / 版本 / 更新 / 退出 | 6 |
//!
//! 合计 **105 条**，与 `app.rs` 的注册表逐条对应。
//!
//! 为什么是 `pub(crate) mod` 而不是私有 `mod`：`generate_handler![]` 在 `app.rs`（本模块的
//! **兄弟模块**）里，它必须能取到 `commands::<域>::<fn>` 与 `#[tauri::command]` 生成的
//! `__cmd__<fn>` 包装函数。私有 `mod` 会把可见性封在本模块内，注册表就编译不过。
//! `pub(crate)` 只放到 crate 边界，不对外暴露 —— 对 `zgit_lib` 的消费者仍是不可见的。
//!
//! 命令名与模块路径无关（Tauri 用 `#[tauri::command]` 生成的 `__tauri_command_name_*`
//! 宏给出线上名字，路径只决定调哪个包装函数），所以前端 `src/lib/ipc.ts` 一个字都不用改。

mod support;
pub(crate) mod env;
pub(crate) mod repo;
pub(crate) mod read;
pub(crate) mod diff_window;
pub(crate) mod stage;
pub(crate) mod sync;
pub(crate) mod branch;
pub(crate) mod stash;
pub(crate) mod history;
pub(crate) mod conflict;
pub(crate) mod prefs;
pub(crate) mod system;

// 各命令文件统一从这里取这几个工具（`use super::{off_thread, require_dir};`）。
// `git_missing` 只在 `support::ensure_git` 内部用，故不在此再导出（导出未被使用的
// 名字会触发 `unused_imports`）。
pub(crate) use support::{ensure_git, off_thread, require_dir};
