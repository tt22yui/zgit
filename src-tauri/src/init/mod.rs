//! ZGit 后端入口（**lib crate 根**，物理位置 `src-tauri/src/init/mod.rs`）。
//!
//! 目录结构（`src/` 下没有中间容器，各包直接平铺）：
//! ```text
//! src/
//! ├── main.rs        bin 入口（只有 6 行）
//! ├── init/          装配套：本文件（crate 根）+ app.rs（Builder / run）
//! ├── commands/      104 条 IPC 命令
//! ├── infra/ system/ model/ git/   四个领域包
//! ```
//!
//! 硬约束：`src/` 根下只允许 `main.rs`，其余 `.rs` 全部按模块归进包。
//! lib 根在本文件，由 `Cargo.toml` 的 `[lib] path = "src/init/mod.rs"` 指定；
//! `[lib] name` 仍是 `zgit_lib`，所以 `main.rs` 的 `zgit_lib::run()` 与
//! `tests/` 里 42 处 `zgit_lib::…` 不受影响。
//!
//! 为什么下面每个 `mod` 都带 `#[path = "../<包>/mod.rs"]`：crate 根在 `src/init/`，
//! rustc 默认只在这个目录里找直接子模块，而各包与它平级 —— `#[path]` 是让
//! 「根下只留 `main.rs`」与「包直接放在 `src/` 下」同时成立的最小写法。
//! 新增包时照抄这 5 条的形式（**不要**把包塞回 `init/` 里）。
//!
//! 包分工：
//! - `infra/`  能力层（错误码 / 平台 / 数据目录 / base64 / DPI / 单实例 / 进度行 / 子进程）
//! - `system/` 机器与用户环境（偏好文件 / 起外部程序 / 自更新 / 凭据 / 私钥 / git 路径）
//! - `model/`  前后端共享 DTO 与全局状态
//! - `git/`    git 领域本体（读 + 写，含 `parse/`）
//! - `commands/` 装配套：104 条 `#[tauri::command]`
//!
//! 新增模块的正确姿势（**不要再往 `src/` 根放 `.rs`**）：
//! ① 文件落到目标包，例如 `src/git/bisect.rs`；
//! ② 该包的 `mod.rs` 加一行 `pub mod bisect;`；
//! ③ 只有需要 `crate::bisect` 短路径时才在本文件补 `pub use git::bisect;`。
//! **新代码优先写全路径 `crate::<包>::<mod>::…`**；下方 `pub use` 是留给既有调用点的兼容别名，
//! 因为 `tests/` 与全仓 300+ 处 `crate::<mod>` 都依赖这些短路径。
//!
//! 最后一行 `pub use app::run;` 是 `main.rs` 里 `zgit_lib::run()` 的唯一入口，**不要改它的名字**。
//!
//! 命令总数不在这里写死（写过一次「41 条」，后来涨到 104 条也没人回来改）——
//! 以 `commands/*.rs` 里 `#[tauri::command]` 的实数与 `app.rs` 注册表条目数为准（当前 **104 条**）；
//! 前端 `src/lib/ipc.ts` 必须逐条对应。
//!
//! 设计约定（沿用）：
//! - 命令层**不做业务逻辑**，只做「参数搬移 + 线程切换 + 写锁 + 状态读写」；
//! - 所有命令返回 `Result<T, AppError>`（`probe_git` 例外：失败即 `found:false`）；
//! - 阻塞的 git 调用统一走 `commands::support::off_thread()`（`tokio::task::spawn_blocking`）；
//! - 写命令第一步 `try_begin_write()`，拿不到立即 `Err(BUSY)`（不排队）。

mod app;

// 领域包与命令层都在 `src/` 下（与 `init/` 平级）。crate 根在 `src/init/`，
// rustc 默认只在 `src/init/` 里找直接子模块，所以用 `#[path]` 指到上一级目录。
// `#[path]` 相对**本文件所在目录**（`src/init/`），不是相对 crate 根。
#[path = "../commands/mod.rs"]
mod commands;
#[path = "../git/mod.rs"]
mod git;
#[path = "../infra/mod.rs"]
mod infra;
#[path = "../model/mod.rs"]
mod model;
#[path = "../system/mod.rs"]
mod system;

// ---------------------------------------------------------------------------
// 能力层（`infra/`）：不含业务动词，只提供可复用的能力。
// 对外仍以 `crate::<模块名>` 暴露 —— 这些 `pub use` 就是旧路径的别名，
// 因此 `crate::error::AppError`、`crate::platform::Platform` 等调用点无需改动。
// 下面每个包同理：包只是目录，模块的对外名字不变。
// ---------------------------------------------------------------------------

/// 标准 base64 编码（文件预览里的图片走 `data:` URL，只需编码方向）。
pub use infra::b64;
pub use infra::error;
pub use infra::git_runner;
/// 便携模式：数据目录解析（`exe/data` 优先，回退 `%APPDATA%/zgit`）+ WebView2 目录注入。
pub use infra::paths;
/// 运行平台判定（`Platform::current()` + `is_mac()`），供本机打开 / 占位符按平台分叉。
pub use infra::platform;
pub use infra::progress;
/// v1.2.x：系统代理 → git 子进程环境变量（`ProxyOverride` → `NO_PROXY` 的换算在这里）。
pub use infra::proxy;
/// v0.3.17：单实例约束（锁文件 + 聚焦信号）。
pub use infra::single_instance;
/// DPI 适配：把配置里的逻辑像素尺寸收进当前显示器工作区（`fit()` 为纯函数，带单测）。
pub use infra::window_fit;

// ---------------------------------------------------------------------------
// 系统层（`system/`）：与「这台机器 / 这个用户的环境」打交道。
// ---------------------------------------------------------------------------

/// v0.3.4 凭据登录：探测凭据助手 + 把访问令牌写进系统助手（首次推送 401 的闭环）。
pub use system::credential;
/// v0.3.9（计划第 9 条）：指定 Git 可执行文件路径（设置在非默认安装位置时用）。
pub use system::git_path;
/// v0.3.18 账号管理 V1：提交署名（`git config --global user.name / user.email`）读写。
pub use system::identity;
pub use system::prefs;
pub use system::shell;
/// SSH 认证：可选「指定私钥」注入 `GIT_SSH_COMMAND`（v0.6，解决同类客户端能推、zgit 推不了）。
pub use system::ssh;
/// v1.3 设置 → 工具：按候选表探测本机装了哪些预设程序（按 exe 名在 PATH 里兜底）。
pub use system::tools;
/// 自动更新：从 GitHub Releases 取新版本 → 同目录落地 → 起替换器换位重启。
pub use system::update;

// ---------------------------------------------------------------------------
// 模型层（`model/`）：前后端共享 DTO + 应用全局状态，不含业务动词。
// ---------------------------------------------------------------------------

pub use model::models;
pub use model::state;

// ---------------------------------------------------------------------------
// git 领域（`git/`）：读 + 写本体，外加 `parse/` 的 git 输出解析。
// 不按 read/write 二分 —— stash 既读又写、history 既读提交又改工作区。
// ---------------------------------------------------------------------------

pub use git::branch;
pub use git::commit;
/// 冲突解决：仓库中间状态、三段内容、写盘与继续/放弃。
pub use git::conflict;
pub use git::diff;
pub use git::diff_window;
/// v0.7 历史列表右键：提交级写操作（标签 / 补丁 / 回滚 / 重置 / 检出 / 改信息 / 拣选 / 合并 / 变基）。
pub use git::history;
pub use git::ignore;
pub use git::log;
pub use git::ops;
pub use git::parse;
/// v0.3.1：单文件内容预览（工作区 / 暂存区两份内容分开读）。
pub use git::preview;
pub use git::refs;
pub use git::repo;
pub use git::stash;
pub use git::status;
pub use git::sync;
/// v0.6 侧栏右键：标签的检出 / 推送 / 删除（独立成模块，见文件头说明）。
pub use git::tag;

pub use app::run;
