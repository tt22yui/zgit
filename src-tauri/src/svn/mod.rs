//! SVN 领域包（docs/13 §10 / docs/14 §2）。
//!
//! **本包只读 svn，不碰 git**：`grep -rn "crate::git" src-tauri/src/svn/` 必须为空，
//! `git/` 反向也不许出现 `svn`。唯一的跨包依赖是能力层（`crate::infra::error`、
//! `crate::infra::git_runner`）与契约层（`crate::model::models`）——
//! 前者是错误模型与子进程执行器，后者是 DTO，都不含 git 业务。
//!
//! 范围（产品口径 2026-12-01）：**只做更新、提交、看历史**，其余都不做。
//! 于是本包只有 `probe` / `info` / `status` / `log` / `diff` / `update` / `commit` 七块业务，
//! 配 `runner` / `xml` / `errors` 三块地基。**没有 `refs`** —— 侧栏分支 / 标签区在 svn 下
//! 只显示工作副本当前挂的那个目录，不再去 `svn list` 拉分支与标签。

pub mod checkout;
pub mod commit;
pub mod diff;
pub mod errors;
pub mod ignore;
pub mod info;
pub mod log;
pub mod probe;
pub mod runner;
pub mod status;
pub mod update;
pub mod xml;

/// 本地只读命令的超时（docs/13 §12.2：与 git 的 `LOCAL_TIMEOUT` 同一档）。
///
/// 单独写一个常量而不复用 `crate::infra::git_runner::LOCAL_TIMEOUT`：
/// 那一档是 git 的调参空间，svn 迟早会分叉（`svn status` 在巨型工作副本上明显更慢），
/// 复用会让「调 git 的超时」变成「顺手改了 svn」。
pub const LOCAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 网络命令的超时（update / commit / log 走 http(s) 时）。
///
/// docs/13 §12.2 给了 svn 单独一档 300s：`svn update` 不像 `git fetch` 有增量协商，
/// 首次更新一个老工作副本可能真的跑几分钟。
pub const NETWORK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// 真夹具测试的**全局互斥锁**（QA 复核 #1/#2 的根因）。
///
/// `tmp/svn-probe/wc` 是一个**共享工作副本**，而 svn 会给 WC 加写锁：cargo 默认并行跑
/// 测试，两个 `svn status` / `svn update` 撞在同一个 WC 上就会出现
/// `E155004 Working copy locked`，表现是「同一份代码，单跑绿、全量红」。
/// 所以每个碰真夹具的用例都先 `let _guard = crate::svn::fixture_guard();`。
///
/// 不用 `serial_test` 这类新依赖：一把进程内 `Mutex` 就够，且在 `cfg(test)` 下零成本。
#[cfg(test)]
pub fn fixture_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    // 上一个用例 panic 会毒化锁：这里直接取回内部值，不让一次失败连带后面全部失败
    LOCK.lock().unwrap_or_else(|poison| poison.into_inner())
}
