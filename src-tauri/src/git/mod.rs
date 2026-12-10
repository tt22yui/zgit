//! git 领域本体（读 + 写）。不按 read/write 二分：stash 既读又写、history 既读提交又改工作区。

pub mod branch;
pub mod commit;
pub mod conflict;
pub mod diff;
pub mod diff_window;
/// v1.2.6：打开仓库时后台补一次 commit-graph（`--all --date-order` 的历史首屏快 3 倍）。
pub mod graph_cache;
pub mod history;
pub mod ignore;
pub mod log;
pub mod ops;
pub mod parse;
pub mod preview;
/// v0.3.18：推送上下文（只读、不打网络）+ 强制推送（`--force-with-lease`）。
/// 单独成文件而不是塞进 `sync.rs`：那份已经 2000+ 行，且本模块是**唯一**会用
/// `--force-with-lease` 的地方，独立出来才扫得清「有没有人偷加裸 `--force`」。
pub mod push_ctx;
pub mod refs;
pub mod repo;
pub mod stash;
pub mod status;
pub mod sync;
pub mod tag;
