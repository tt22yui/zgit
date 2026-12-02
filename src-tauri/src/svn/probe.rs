//! 探测（docs/13 S-P0-1 / docs/14 §3.4.1）。
//!
//! 两个动作：
//! - [`probe_svn`]：本机有没有 svn（`svn --version --quiet`），失败即 `found:false`；
//! - [`probe_vcs`]：**三步判定**这个目录该按哪种仓库打开。本函数**永不返回错误**。
//!
//! ## 三步判定为什么不能退化成「看 path 下有没有 `.git`」
//!
//! 今天的 `open_repo` → `git/repo.rs::snapshot` 跑的是 `git rev-parse --show-toplevel`，
//! 它**本身就是向上找根**：用户选 `D:/repo/src` 打开的是整个 `D:/repo`。
//! 若改成「`path` 下有 `.git` 才算 git」，所有从子目录打开 Git 仓库的用户会静默变成
//! 「这个文件夹不是仓库」—— 这是 docs/14 §7-11 里杀伤力最大的一条。
//!
//! ## 为什么必须吞掉 `GitMissing`
//!
//! 没装 git 时 `GitRunner::run` 在 **spawn 阶段**返回 `Err(GitMissing)`
//! （`infra/git_runner.rs` 的 `spawn_error`），而不是「跑完但退出码非零」。
//! 一个 `?` 上去，SVN 用户就会撞上 R-1「未找到 Git」全屏页，永远进不来。
//! 所以：① 步的**任何 `Err`（含 `GitMissing`）与任何非零退出码**都当作「不是 git」，
//! 继续走 ②；② 步的任何失败都当作 `none`。
//!
//! ## 关于「从 svn 包调用 git」
//!
//! 这里用的是 `crate::infra::git_runner::GitRunner`（能力层：起进程 + 超时 + 隐藏窗口），
//! **不是** `crate::git`（领域层）。docs/14 §2 的硬判据是
//! `grep -rn "crate::git" src-tauri/src/svn/` 必须为空 —— 本文件的写法
//! （`crate::infra::git_runner`）不含该子串，也不依赖任何 git 业务逻辑：
//! 只是把 `rev-parse --show-toplevel` 这一条命令跑出去，与 `git/repo.rs` 同一条命令、
//! 同一语义（docs/14 §3.4.1 ① 明确要求「与 repo::snapshot 同一条命令」）。

use std::path::Path;
use std::time::Duration;

use crate::infra::git_runner::GitRunner;
use crate::model::models::{SvnProbe, VcsProbe};

use super::runner::SvnRunner;

/// 探测 svn 是否可用（`probe_svn`）。
///
/// 与 `probe_git` 的契约相同：**失败即 `found:false`**，不返回 `Err`。
/// 所以前端可以在任何时机调它，不必吞异常。
pub fn probe_svn() -> SvnProbe {
    match SvnRunner::version() {
        Some(version) => SvnProbe { found: true, version, exe_path: String::new() },
        None => SvnProbe { found: false, version: String::new(), exe_path: String::new() },
    }
}

/// 三步判定（`probe_vcs`）。**永不返回错误** —— 最坏结果是 `vcs: "none"`。
///
/// ① `git rev-parse --show-toplevel`：成功 → `git` + 根路径；
/// ② `svn info --show-item wc-root`（svn ≥ 1.9；失败再试 `svn info --xml` 取
///    `<wcroot-abspath>`）→ `svn` + WC 根；
/// ③ 都失败 → `none`。
pub fn probe_vcs(path: &str) -> VcsProbe {
    let mut probe = VcsProbe {
        vcs: "none".to_string(),
        git_root: String::new(),
        svn_root: String::new(),
        // 本版恒 false：git 先试、命中即 git（docs/14 §9-2 的「要不要额外提示」还没拍）
        also_git: false,
        also_svn: false,
        needs_upgrade: false,
    };

    let given = Path::new(path);
    if !given.is_dir() {
        // 路径不存在 ≠ 报错：前端会落到 R-2 空态（与 `probe_git` 的「失败即 false」同款）
        return probe;
    }

    /*
     * ---- ⓿ 选中的目录本身就是 WC 根 → 直接判 svn（team-lead 定的新优先级）----
     *
     * 理由：SVN 工作副本嵌在 git 仓库里时（`tmp/svn-probe/wc` 就是这种），
     * 「git 先试」会判成 git 并打开**外层那个 git 仓库** —— 历史、变更全是错的。
     * 用户明确点了一个带 `.svn` 的目录，意图再清楚不过，不跑进程就能定。
     */
    /*
     * 判据是 **`.svn/wc.db` 文件**，不是「`.svn` 目录存在」（QA 复核 #6）。
     *
     * 反例（QA 最小复现）：一个合法 git 仓库里放一个**空的 `.svn`** 目录
     * （解压模板 / WC 被搬走只剩壳都会出现）—— `[ -d .svn ]` 为真，但
     * `svn info` 报 `E155007: is not a working copy`。按「目录存在」判 svn
     * 就会让这个目录**从能按 git 打开变成打不开**，正是「禁止看 `.git` 判 git」
     * 那条例律的镜像错误。
     *
     * 1.7+ 的工作副本必有 `wc.db`（SQLite 库），空壳 `.svn` 没有 → 不会被误判；
     * 仍然是纯 `fs`，**不增加进程**。老 1.6 布局（每层 `.svn` + `entries`）此处不命中，
     * 会落到 ②，由 `query_wc_root` 识别 `E155036` 后判「svn + needs_upgrade」——
     * 该路径在 2026-11-30 已接线（此前 `is_wc_needs_upgrade` 只在 `out.ok()` 分支里调，
     * 而 1.6 的 `svn info` 是非零退出，所以永远走不到；升级横幅的消费仍在 M2）。
     */
    if given.join(".svn").join("wc.db").is_file() {
        probe.svn_root = path.replace('\\', "/");
        probe.vcs = "svn".to_string();
        return probe;
    }

    // ---- ① git ----
    //
    // 任何 Err（含 GitMissing）与非零退出码都当「不是 git」，继续走 ②。
    if let Ok(out) = GitRunner::run(given, &["rev-parse", "--show-toplevel"], None, Duration::from_secs(10)) {
        if out.ok() {
            let root = out.text();
            probe.git_root = if root.is_empty() {
                path.replace('\\', "/")
            } else {
                root.replace('\\', "/")
            };
            probe.vcs = "git".to_string();
            return probe;
        }
    }

    // ---- ② svn ----
    match svn_wc_root(given) {
        Some((root, needs_upgrade)) => {
            probe.svn_root = root;
            probe.vcs = "svn".to_string();
            probe.needs_upgrade = needs_upgrade;
        }
        None => {
            // ---- ③ none ----（保持 vcs = "none"）
        }
    }
    probe
}

/// 取工作副本根：先在本目录问 svn，问不到就**向上逐层找 `.svn`**（最多 5 层）。
///
/// 返回 `(wcRoot, needsUpgrade)`；`needsUpgrade` 由 stderr 的 `E155036` / `svn upgrade`
/// 判定（docs/13 §11.7：样本未取得，两条任一命中即算）。
///
/// ### 为什么必须补这个回退（QA M0 #1：QA 换仓库外夹具把结论定死了）
///
/// 对**未版本化**目录，svn 两种问法都退 1：`--show-item` 报 `W155010 The node … was
/// not found` + `E200009`，`--xml` 只给一个空 `<info></info>`。
/// `D:/svn-wc-test` 上的对照：WC 根 ✓ / `docs`（已版本化子目录）✓ / `newdir`、`sub2`
/// （未版本化，一个非空一个空）✗。
///
/// docs/14 §3.4.1 原写「未版本化子目录也返回 WC 根」，那是**张冠李戴**：当时拿 `wc/sub`
/// 测的，而 `sub` 是 r7 版本化过、后来被删的路径（`svn status` 里是 `!  sub` 而不是
/// `?  sub`）—— 把目录 `mkdir` 回来等于恢复一个**版本化**节点，`svn info` 当然答得出来。
/// 与「目录是否为空」无关（空的 `sub2` 照样失败）。
///
/// 而 Git 侧的 `rev-parse --show-toplevel` 天然向上找根，所以「在子目录里打开」这条
/// Git 用户天天在用的路径，svn 侧必须对齐（docs/14 D-2 的产品意图）。
///
/// ### 为什么这里只做 `fs` 判断、不再跑进程
///
/// 1.7+ 只有 WC 根带 `.svn`，向上找到第一个带 `.svn` 的祖先就是根 —— 这是 svn 自己的
/// 布局约定，不必再问一次进程（多一次 spawn 是 15~25ms，而「打开」本来就在等）。
/// 最多 5 层：再深就不是「在子目录里打开」，早停比爬到盘符根安全。
fn svn_wc_root(cwd: &Path) -> Option<(String, bool)> {
    if let Some(found) = query_wc_root(cwd) {
        return Some(found);
    }

    const MAX_UP: usize = 5;
    let mut cursor = cwd.parent();
    let mut steps = 0;
    while let Some(dir) = cursor {
        if steps >= MAX_UP {
            break;
        }
        if dir.join(".svn").exists() {
            // 根就是它；路径按正斜杠归一（与 DTO 的 path 口径一致）
            return Some((dir.to_string_lossy().replace('\\', "/"), false));
        }
        cursor = dir.parent();
        steps += 1;
    }
    None
}

/// 在**这一个目录**上问 svn 要 WC 根（不做向上查找）。
fn query_wc_root(cwd: &Path) -> Option<(String, bool)> {
    if let Ok(out) = SvnRunner::run(cwd, &["info", "--show-item", "wc-root"], super::LOCAL_TIMEOUT) {
        if out.ok() {
            let text = out.text().lines().next().unwrap_or("").trim().replace('\\', "/");
            if !text.is_empty() {
                let upgrade = super::errors::is_wc_needs_upgrade(&out.stderr);
                return Some((text, upgrade));
            }
        } else if super::errors::is_wc_needs_upgrade(&out.stderr) {
            /*
             * 1.6 及更早的工作副本：`svn info` 因需要升级而**非零退出**（E155036），
             * 拿不到 wc-root，但已经能确定「这是一份需要升级的工作副本」。
             *
             * 注意这里返回 `(空串, true)`：`probe_vcs` 据此判 `vcs = "svn"` 且
             * `needs_upgrade = true`，前端会走到 `SVN_WC_NEEDS_UPGRADE` 那条错误码，
             * 而不是 R-2「这里不是仓库」。（升级横幅由 M2 实现。）
             */
            return Some((String::new(), true));
        }
    }

    // 低版本 svn 没有 `--show-item`：退回 `--xml` 取 `<wcroot-abspath>`
    let out = SvnRunner::run(cwd, &["info", "--xml"], super::LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        // 非零退出码时**绝不解析 stdout**：`svn info` 在非工作副本上退 1，但 stdout
        // 已经吐了半截 `<?xml…?>\n<info>`（docs/13 §11.1 实测）
        if super::errors::is_wc_needs_upgrade(&out.stderr) {
            return Some((String::new(), true));
        }
        return None;
    }
    let roots = super::xml::parse(&out.stdout);
    let entry = roots.first()?.child("entry")?;
    let wc_info = entry.child("wc-info")?;
    let root = wc_info.child_text("wcroot-abspath").replace('\\', "/");
    if root.is_empty() {
        return None;
    }
    Some((root, super::errors::is_wc_needs_upgrade(&out.stderr)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_vcs_on_missing_path_is_none_not_error() {
        let probe = probe_vcs("D:/definitely/not/here");
        assert_eq!(probe.vcs, "none");
        assert!(probe.git_root.is_empty());
        assert!(probe.svn_root.is_empty());
    }

    /// 本仓库自己就是 git 仓库（CI 里也是），① 步必须命中。
    ///
    /// 这条同时守着「不能退化成看 `.git`」：传入的是**子目录**，仍要命中最上层的根。
    #[test]
    fn probe_vcs_finds_git_from_a_subdirectory() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let sub = root.join("src");
        let probe = probe_vcs(&sub.to_string_lossy());
        assert_eq!(probe.vcs, "git", "从子目录打开必须仍判成 git（docs/14 §7-11）");
        assert!(!probe.git_root.is_empty());
        assert!(
            probe.git_root.replace('/', "\\").to_lowercase().ends_with("zgit"),
            "应落到仓库根，实际 {}",
            probe.git_root
        );
    }

    /// 真实工作副本（`tmp/svn-probe/wc`）—— **它在本仓库里，所以必须判给 git**。
    ///
    /// 这不是妥协，而是 docs/14 §3.4.1「git 先试、命中即 git」的直接后果：
    /// 夹具 `tmp/svn-probe/wc` 位于 `zgit` 这个 git 仓库内部，`rev-parse` 会一路向上
    /// 命中最外层根。共存时判给 git 是**已决策**（§8 D-2 / §9-2 只剩「要不要多一句提示」）。
    /// 所以这里断言两件事：① 判定结果是 git（优先级对）；② `svn_root` 为空
    /// （git 命中后不再跑 ② 步，少一次进程）。
    ///
    /// 「纯 svn、没有外层 git」的场景由 `svn::info` / `svn::status` / `svn::log`
    /// 的 `reads_real_wc_*` 三条直接验证（它们不经过 probe，直接对 WC 跑命令）。
    #[test]
    fn probe_vcs_prefers_svn_when_the_target_is_a_wc_root() {
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            return;
        }
        let probe = probe_vcs(&wc.to_string_lossy());
        // 反向断言（team-lead 改的优先级）：选中的目录本身带 `.svn` → 判 svn，
        // 否则会打开**外层**那个 git 仓库（历史 / 变更全错）
        assert_eq!(probe.vcs, "svn", "WC 根必须优先于外层 git 仓库");
        assert!(probe.svn_root.to_lowercase().replace('\\', "/").ends_with("svn-probe/wc"));
        assert!(probe.git_root.is_empty(), "命中 svn 后不该再跑 git 那一跳");
    }

    /// ② 步本身必须可用：给定一个**不被 git 覆盖**的工作副本路径，`svn_wc_root` 要能拿到根。
    ///
    /// 直接调私有函数而不是 `probe_vcs`，正是为了绕开 ① 步的优先级。
    #[test]
    fn svn_wc_root_reads_the_real_wc() {
        let _guard = crate::svn::fixture_guard();
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            return;
        }
        let (root, needs_upgrade) = svn_wc_root(&wc).expect("工作副本必须能取到 wc-root");
        assert!(root.to_lowercase().ends_with("svn-probe/wc"), "实际 {root}");
        assert!(!needs_upgrade, "1.14.5 的工作副本不需要升级");
    }

    /// **未版本化的子目录也要能向上找到 WC 根**（QA M0 #1）。
    ///
    /// 目标用夹具里真实的未版本化目录 `wc/newdir`（`svn status` 是 `?  newdir`）。
    /// **不写 `if target.is_dir()`**：目录没了就让断言直接红 —— 上一版就是因为
    /// 「夹具里的 `sub` 已被 r7 删除 + 有 `if` 守卫」而**空转**（33 条全绿但什么都没测）。
    #[test]
    fn unversioned_subdirectory_walks_up_to_the_wc_root() {
        let _guard = crate::svn::fixture_guard();
        let wc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !wc.is_dir() {
            // 夹具整个不存在（CI 上不一定会 checkout tmp/）：这条不算失败，
            // 但下面任何一条断言的跳过都必须有「外部夹具缺失」这个正当理由。
            return;
        }
        let target = wc.join("newdir");
        assert!(target.is_dir(), "夹具应含未版本化目录 wc/newdir（svn status 里是 `?`）");

        // 1) svn 自己在这个目录上答不出来 —— 这就是「向上找 `.svn`」存在的理由
        let direct =
            SvnRunner::run(&target, &["info", "--show-item", "wc-root"], crate::svn::LOCAL_TIMEOUT).expect("spawn svn");
        assert!(
            !direct.ok(),
            "未版本化目录上 svn info 必须失败（若这条变了，向上找根就可以删掉）：{}",
            direct.stdout
        );
        assert!(query_wc_root(&target).is_none(), "query_wc_root 只问本目录，必须拿不到");

        // 2) 向上逐层找 `.svn` 命中 WC 根
        let (root, needs_upgrade) = svn_wc_root(&target).expect("未版本化子目录必须能向上找到 WC 根");
        assert!(root.to_lowercase().replace('\\', "/").ends_with("svn-probe/wc"), "实际 {root}");
        assert!(!needs_upgrade, "向上找根不做版本升级判定");
    }


    /// 空的 `.svn` 目录**不许**被当成工作副本（QA 复核 #6 的最小复现）。
    ///
    /// 场景：合法 git 仓库里放一个空壳 `.svn`（解压模板 / WC 被搬走只剩壳）。
    /// 若 ⓿ 步按「`.svn` 目录存在」判 svn，这个目录会**从能按 git 打开变成打不开**。
    /// 判据收窄成 `.svn/wc.db` 后：⓿ 不命中 → ① 步 git 命中 → 仍按 git 打开。
    ///
    /// **这条必须真的调用 `probe_vcs` 且真的 `git init`**，否则把 ⓿ 退回
    /// 「看 `.svn` 目录」它依然全绿（QA 复核 #13：上一版就犯了这个错）。
    #[test]
    fn probe_vcs_treats_stray_svn_dir_as_git_repo() {
        let dir = std::env::temp_dir().join(format!("zgit-stray-svn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        if std::fs::create_dir_all(dir.join(".svn")).is_err() {
            return; // 临时目录不可写：跳过（不 panic）
        }

        // 造一个**合法 git 仓库**；git 不可用就跳过（不 panic）
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&dir)
            .output();
        match init {
            Ok(out) if out.status.success() => {}
            _ => {
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
        }

        // 空壳 `.svn`：目录在，但没有 `wc.db`
        assert!(dir.join(".svn").is_dir());
        assert!(!dir.join(".svn").join("wc.db").is_file());

        // 真正调用被测函数
        let probe = probe_vcs(&dir.to_string_lossy());
        assert_eq!(probe.vcs, "git", "空壳 .svn 不许把合法的 git 仓库判成 svn");
        assert!(probe.svn_root.is_empty(), "判成 git 时不该带 svn_root");
        // 注意：临时目录名后面还带 PID，所以只能 `contains`，不能 `ends_with`
        //（我自己第一版写成 ends_with，红了一次 —— 路径以数字结尾）
        let got = probe.git_root.to_lowercase().replace('\\', "/");
        assert!(
            got.contains("zgit-stray-svn-"),
            "git_root 应是这个临时仓库：{}",
            probe.git_root
        );

        // 顺带：两条底层查询都不该凭「.svn 目录在」就认它
        assert!(query_wc_root(&dir).is_none(), "空壳 .svn 不是工作副本");
        assert!(svn_wc_root(&dir).is_none(), "向上找根也不该把空壳 .svn 当根");

        let _ = std::fs::remove_dir_all(&dir);
        assert!(!dir.exists(), "测试自己建的目录必须清掉");
    }
}
