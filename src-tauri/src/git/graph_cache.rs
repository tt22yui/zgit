//! commit-graph 后台预热（v1.2.6 · 「休眠仓库历史加载特别慢」）。
//!
//! ## 为什么需要它
//!
//! 历史首屏默认走 `git log --all --date-order --max-count=N`（`rev = None`），而
//! `--date-order` 在 git 内部走 `limit_list()`：必须把可达提交全部读出来排序，
//! `--max-count` **起不到提前终止的作用**。成本因此约等于 O(仓库总提交数)，
//! 取 10 条和取 2000 条一样慢（实测 60000 提交：都是 254ms）。
//!
//! 有 `.git/objects/info/commit-graph` 时，git 靠 generation number 能提前收敛：
//! 同一仓库、同一条命令，254ms → 85ms（约 3 倍）。活跃仓库常被 IDE / `git gc`
//! 顺手写过这个文件，**休眠仓库通常没有** —— 这正是「很久没打开的项目首屏特别慢」
//! 的主要来源之一。
//!
//! ## 三条硬约束
//!
//! 1. **绝不阻塞、绝不影响快照**：后台线程 + 失败静默（老 git 不认识子命令、
//!    lock 被占用、超时，一律当没发生）；
//! 2. **不重复写**：同一进程内每个仓库只判一次（`seen`）；磁盘上的 graph 足够新也不写；
//! 3. **写命令走 `run_write`**（`GIT_OPTIONAL_LOCKS=1`），与其余写操作同一口径。
//!
//! 为什么不是「每次打开都写」：`commit-graph write` 本身是 O(全部提交) 的写操作，
//! 几十万提交要几秒。每次打开都跑等于用后台 IO 换一次首屏。一天一次足够 ——
//! graph 落后的那部分提交 git 会回落到逐个读对象，结果**永远正确**，只是慢一点。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use crate::git_runner::GitRunner;

/// commit-graph 超过这个年龄、且 HEAD 的 reflog 比它新，才重写一次。
const REGRAPH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// 后台写 commit-graph 的超时。大仓库（百万提交）实测几秒，给足余量。
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);

/// 这个进程里已经「判过并处理过」的仓库（同一仓库切标签 / 反复刷新不再起线程）。
///
/// 只记路径不记结果：失败也记账 —— 每次都重试一个必然失败的写（比如只读盘上的仓库）
/// 只会把后台线程变成噪音。
fn seen() -> &'static Mutex<HashSet<PathBuf>> {
    static SEEN: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 纯函数：要不要给这个仓库写 commit-graph。
///
/// - `graph_exists`：`.git/objects/info/commit-graph` 在不在；
/// - `graph_age`：它的年龄（读不到 mtime 时为 `None`）；
/// - `head_log_newer`：`.git/logs/HEAD` 的 mtime 比 graph 新（= 之后有过提交 / 切分支）。
pub fn should_write(graph_exists: bool, graph_age: Option<Duration>, head_log_newer: bool) -> bool {
    if !graph_exists {
        return true;
    }
    match graph_age {
        // 文件够新：不写。
        Some(age) if age < REGRAPH_AFTER => false,
        // 文件旧了，但之后没有任何 ref/提交变动：重写也还是同一份内容。
        Some(_) => head_log_newer,
        // mtime 读不到（权限 / 竞态）：当作「不需要」，别在这种仓库上反复起进程。
        None => false,
    }
}

/// 仓库的 `.git` 目录；`.git` 是文件（worktree / submodule）时返回 `None`。
///
/// 为什么直接跳过而不是 `rev-parse --git-dir`：多一个进程就抵消了这条优化的意义，
/// 而 worktree / submodule 属于少数场景，它们的历史加载慢一点不影响主流程。
fn git_dir(root: &Path) -> Option<PathBuf> {
    let dot = root.join(".git");
    dot.is_dir().then_some(dot)
}

fn mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok().and_then(|meta| meta.modified().ok())
}

/// 打开 / 刷新仓库时后台补一次 commit-graph：不阻塞、失败静默。
///
/// 调用点只有 `repo::snapshot`（打开 / 切标签 / 刷新都经过它），所以一个仓库在一个
/// 进程里最多只会被判一次。
pub fn warm_in_background(root: &Path) {
    let Some(git) = git_dir(root) else {
        return;
    };
    let graph = git.join("objects").join("info").join("commit-graph");
    let graph_mtime = mtime(&graph);
    let head_mtime = mtime(&git.join("logs").join("HEAD"));
    let head_log_newer = match (graph_mtime, head_mtime) {
        (Some(graph_at), Some(head_at)) => head_at > graph_at,
        // graph 不存在时这条判据无意义；存在但 HEAD 的 reflog 读不到时按「不新」处理
        _ => false,
    };
    let age = graph_mtime.and_then(|at| SystemTime::now().duration_since(at).ok());
    if !should_write(graph.is_file(), age, head_log_newer) {
        return;
    }

    // 同一进程内同一仓库只处理一次（并发 open + refresh 也不会写两遍）
    let key = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    match seen().lock() {
        Ok(mut set) => {
            if !set.insert(key) {
                return;
            }
        }
        // 锁中毒（上一次持锁线程 panic）：宁可不写，也不能把恐慌带进打开仓库的路径
        Err(_) => return,
    }

    let target = root.to_path_buf();
    std::thread::spawn(move || {
        // 结果一概不看：失败 = 这个仓库继续走慢路径，用户无感，列表照样正确
        let _ = GitRunner::run_write(
            &target,
            &["commit-graph", "write", "--reachable"],
            None,
            WRITE_TIMEOUT,
        );
    });
}

#[cfg(test)]
mod tests {
    use super::should_write;
    use super::warm_in_background;
    use super::REGRAPH_AFTER;
    use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
    use std::time::Duration;

    /// 真机路径：一个没有 commit-graph 的仓库，`warm_in_background` 之后文件应当出现。
    ///
    /// 它会起一个真实 git 进程（项目里 sync / tag 的测试同样依赖真 git），
    /// 并**轮询等待**后台线程 —— 这条优化的全部价值就在「真的把文件写出来」，
    /// 只测 `should_write` 结论是测不到「命令拼错 / 权限不足」这类失败的。
    #[test]
    fn 没有_graph_的仓库会被后台补上() {
        let dir = std::env::temp_dir().join(format!("zgit-gg-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            GitRunner::run(&dir, args, None, LOCAL_TIMEOUT).unwrap_or_else(|_| panic!("{args:?}"))
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "T"]);
        std::fs::write(dir.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-q", "-m", "c1"]);

        let graph = dir.join(".git").join("objects").join("info").join("commit-graph");
        assert!(!graph.exists(), "前置条件：新仓库还没有 commit-graph");

        warm_in_background(&dir);

        let mut waited = 0;
        while !graph.exists() && waited < 200 {
            std::thread::sleep(Duration::from_millis(50));
            waited += 1;
        }
        assert!(graph.exists(), "后台应当写出 .git/objects/info/commit-graph");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 没有_git_文件时直接写() {
        assert!(should_write(false, None, false));
        // 文件不存在时 `head_log_newer` 的取值无关紧要
        assert!(should_write(false, Some(Duration::from_secs(1)), true));
    }

    #[test]
    fn 文件够新就不写() {
        assert!(!should_write(true, Some(Duration::from_secs(60)), false));
        assert!(!should_write(true, Some(Duration::from_secs(60)), true));
    }

    #[test]
    fn 文件旧了但历史没动过也不写() {
        let old = REGRAPH_AFTER + Duration::from_secs(1);
        assert!(!should_write(true, Some(old), false));
    }

    #[test]
    fn 文件旧了且_head_更新过才重写() {
        let old = REGRAPH_AFTER + Duration::from_secs(1);
        assert!(should_write(true, Some(old), true));
    }

    #[test]
    fn 读不到年龄时不写() {
        assert!(!should_write(true, None, true));
    }
}
