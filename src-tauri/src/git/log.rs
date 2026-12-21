//! 提交历史（架构文档 §A3.2 #9、P0-3/P0-4/R-10）。
//!
//! 关键约束：
//! - **不加 `--graph`**：泳道在 TS 侧用 `parents` 自算，`--graph` 的前缀字符会污染记录；
//! - `rev = Some(name)` → `git log <name>`；`None` → `git log --all --date-order`；
//! - `q` 非空 → 两趟（`--grep` 与 `--author`）合并去重，按 committer 时间降序；
//! - `hasMore` 用「本页是否取满 limit」判定，**不跑 `rev-list --count`**：
//!   计数是 O(全量提交)，与首屏串行，大仓库直接变成秒级白屏；代价只是末尾可能多拉一次空页；
//! - 形如 hash 前缀的 `q` 先尝试按对象解析（§B5-2 默认决策）；
//! - **未推送标记**：翻页拿到本页 commits 后，用**一次** `rev-list <ref> --not <upstream>`
//!   求出未推送集合，逐条写 `Commit.unpushed`（无上游 / detached / 命令失败都只是不打标记）。
//! - **已不在任何 ref 上**（v1.x）：再用**一次** `rev-list <rev> --not --all` 写
//!   `Commit.orphaned` —— 被 reset 从分支上摘下来、只剩 reflog 的那一截。
//!   它回答了 `unpushed` 回答不了的问题（那些提交已经不在分支上，按分支算永远是 `false`，
//!   前端会画成「已推送」的实心圆点）。两者语义独立，互不覆盖；
//! - **锚点回活**（v1.x）：查询锚点本身已经不在任何 ref 上（刚 `reset` / `rebase` 掉的那条）
//!   时，先把锚点换成 `HEAD` 再查（见 [`live_anchor`]）。否则 `git log <被丢弃的哈希>`
//!   会把那一截一起列出来，刷新多少次都挂着几行「已丢弃」—— 用户已经明确退回去了，
//!   列表还在原地展示退回去之前的历史。回落后锚点可达的提交全被 ref 覆盖，
//!   `orphaned` 恒为空，这一页也就不必再跑标记那一次进程。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::error::AppError;
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{Commit, LogPage};
use crate::parse::log_fmt::{self, LogRecord, LOG_FORMAT};

/// 单页上限保护（避免前端误传巨大 limit 把 webview 打爆）。
const MAX_LIMIT: u32 = 20_000;

/// 读取一页历史。
///
/// `branch` 是**被查看分支的本地名提示**（v0.9 T05a，架构 09 §3.2 L7④）：
/// 前端在 `filter.kind === 'local'` 时直接把分支名传下来，后端就不必再靠
/// `rev-parse --verify` → `for-each-ref --points-at` → `symbolic-ref` 三个进程反查
/// （`rev` 传的是 commit hash，反查一定落到第二、三步）。`None` 时行为与旧版逐字一致。
///
/// 名字不存在（分支刚被删 / 拼错）时**不报错**：`upstream_of` 会失败 → 这一页不标未推送。
pub fn get_log(
    path: &str,
    skip: u32,
    limit: u32,
    rev: Option<&str>,
    q: Option<&str>,
    branch: Option<&str>,
    file: Option<&str>,
) -> Result<LogPage, AppError> {
    let branch = branch.map(str::trim).filter(|value| !value.is_empty());
    /*
     * 单文件历史（v0.3.17，计划第 5 条）：`file` 给定时列表只保留「碰过这个文件」的提交。
     *
     * 归一化先做一遍（见 `normalize_file`）：路径来自前端的 worktree 相对路径，
     * 可能是 `a\b`（Windows 侧误传）或 `./a`，直接拼进 argv 会得到一个永远空的结果。
     */
    let file = normalize_file(file);
    let repo = Path::new(path);
    let limit = limit.clamp(1, MAX_LIMIT);
    let rev = rev.map(str::trim).filter(|value| !value.is_empty());
    let query = q.map(str::trim).filter(|value| !value.is_empty());
    let (anchor, fell_back) = live_anchor(repo, rev);
    let rev = anchor.as_deref();

    if let Some(query) = query {
        // §B5-2：短 hash 前缀优先按对象解析
        // v0.3.17：单文件历史时**跳过**这条捷径 —— 它按对象直接取那条提交，
        // 完全绕过路径过滤，会把「没碰过这个文件的提交」也列进来。
        if looks_like_hash(query) && file.is_none() {
            if let Some(mut commit) = try_resolve_commit(repo, query)? {
                mark_unpushed(repo, rev, branch, std::slice::from_mut(&mut commit), skip.saturating_add(1));
                // 锚点回落后可达的提交全被 ref 覆盖，标记恒为空，省掉那次进程
                if !fell_back {
                    mark_orphaned(repo, rev, std::slice::from_mut(&mut commit));
                }
                // v0.3.17：「不在 HEAD 链上」与锚点回不回落无关，照常打（单条也是一次进程）
                mark_off_chain(repo, std::slice::from_mut(&mut commit));
                return Ok(LogPage { commits: vec![commit], total_loaded: 1, has_more: false });
            }
        }

        // 两趟各取到 skip+limit，合并后统一切片，保证分页连续
        let want = skip.saturating_add(limit);
        let by_msg = run_log_scoped(repo, rev, 0, want, Some((FilterKind::Grep, query)), file.as_deref())?;
        let by_author = run_log_scoped(repo, rev, 0, want, Some((FilterKind::Author, query)), file.as_deref())?;
        // 任意一趟取满上限 = 后面可能还有（见 `has_more_after_filter`）
        let capped = by_msg.len() as u32 >= want || by_author.len() as u32 >= want;
        let merged = merge_records(by_msg, by_author);
        let total = merged.len() as u32;
        let mut page: Vec<Commit> = merged
            .into_iter()
            .skip(skip as usize)
            .take(limit as usize)
            .map(|record| record.commit)
            .collect();
        let page_len = page.len() as u32;
        mark_unpushed(repo, rev, branch, &mut page, skip.saturating_add(page_len).max(1));
        if !fell_back {
            mark_orphaned(repo, rev, &mut page);
        }
        mark_off_chain(repo, &mut page);
        let total_loaded = skip.saturating_add(page_len);
        return Ok(LogPage {
            commits: page,
            total_loaded,
            has_more: has_more_after_filter(total_loaded, total, capped),
        });
    }

    /*
     * 分页在两种模式下的做法**不同**（v0.3.17，单文件历史）：
     *
     * - 普通模式：`--skip` 交给 git，只取这一页（老行为，一个字节没改）；
     * - 文件范围模式：**不能**把 `--skip` 交给 git —— `--follow` 与 `--skip` 组合会直接
     *   返回空（实测 `git log --follow --skip=1 --max-count=1 -- b.txt` 空，去掉 `--follow`
     *   才有结果）。所以让 git 取「前 skip+limit 条」，切片在 Rust 侧做。
     *   代价：第 N 页会多取 skip 条（单文件历史通常不长，且 `--max-count` 是硬上限）；
     *   收益：`--follow`（跟随改名）与分页同时成立。
     */
    let records = if file.is_some() {
        let want = skip.saturating_add(limit);
        run_log_scoped(repo, rev, 0, want, None, file.as_deref())?
            .into_iter()
            .skip(skip as usize)
            .take(limit as usize)
            .collect::<Vec<LogRecord>>()
    } else {
        run_log_scoped(repo, rev, skip, limit, None, file.as_deref())?
    };
    let mut commits: Vec<Commit> = records.into_iter().map(|record| record.commit).collect();
    let page_len = commits.len() as u32;
    mark_unpushed(repo, rev, branch, &mut commits, skip.saturating_add(page_len).max(1));
    if !fell_back {
        mark_orphaned(repo, rev, &mut commits);
    }
    mark_off_chain(repo, &mut commits);
    let total_loaded = skip.saturating_add(page_len);
    Ok(LogPage {
        commits,
        total_loaded,
        // 取满一页就假定后面还有：不跑 `rev-list --count`（对百万级仓库是 O(全量)，
        // 且与首屏串行）。最后一页取不满时自然收敛，最坏多拉一次空页。
        has_more: page_len == limit,
    })
}

/// 当前分支 HEAD 可达的提交总数（状态栏「共 M 个提交」的数据源，v1.2.12）。
///
/// 为什么单独一条命令、不做进 `get_log`：`git rev-list --count HEAD` 是 O(全量提交)，
/// 百万级仓库要秒级；放进分页里会拖慢首屏，而分页本身**不需要**总数（`hasMore` 靠
/// 「本页取满」判定，见文件头注释）。这里做成独立只读 IPC，前端按 HEAD 缓存：
/// 同一个 HEAD 只查一次，提交 / 重置 / 切分支后 HEAD 变了才重查。
///
/// 空仓库（还没有任何提交，HEAD 未出生）或调用失败一律给 0 —— 这是**展示用**的计数，
/// 为它把状态栏变成错误弹窗不值得；空仓库的正确答案本来也是 0。
pub fn commit_total(path: &str) -> Result<u32, AppError> {
    let repo = Path::new(path);
    match GitRunner::run(repo, &["rev-list", "--count", "HEAD"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => Ok(out.text().trim().parse::<u32>().unwrap_or(0)),
        _ => Ok(0),
    }
}

/// 检索路径的「还有下一页」判定。
///
/// 不能只比 `total_loaded < total`：`total` 是两趟查询各取 `skip + limit` 再合并去重后的
/// 条数，它恰好等于 `skip + limit` 时（很常见 —— 命中同时来自 `--grep` 与 `--author`，
/// 或全部命中都在 `--grep` 那一趟）会被判成「没有更多」，用户搜到第 limit 条就再也翻不动。
/// 所以再加一条：任意一趟取满上限就说明后面还有。这与非检索路径「取满一页就假定后面还有」
/// 是同一个判据，代价也只是最坏多拉一次空页。
fn has_more_after_filter(total_loaded: u32, total: u32, capped: bool) -> bool {
    total_loaded < total || capped
}

/* ------------------------- 未推送标记（一次 git 调用） ------------------------- */

/// 给本页提交打上「未推送」标记。
///
/// 设计要点：
/// 1. **只跑一次 git**：`rev-list <ref> --not <upstream> --max-count=<本页条数>`，
///    本地领先上游的提交恰好按时间倒序排在最前面，取前 N 条就够覆盖本页；
/// 2. **失败一律降级**：无上游、detached HEAD、命令失败 → 一条都不标，
///    绝不把错误抛给调用方（历史列表必须照常返回）；
/// 3. 被查看的 ref：`rev = Some(name)` 用该 ref；`None`（全部分支）用当前分支。
///
/// `reach` = `skip + 本页条数`：未推送提交与列表同样是「新 → 旧」排列，两个序列的
/// 相对顺序一致，所以取前 `reach` 条未推送就足以覆盖**任意一页**（第 2 页也包含在内）。
/// 只取 `本页条数` 会在「未推送数 > 页大小」时漏标后面的页。
fn mark_unpushed(
    repo: &Path,
    rev: Option<&str>,
    branch: Option<&str>,
    commits: &mut [Commit],
    reach: u32,
) {
    if commits.is_empty() {
        return;
    }
    let Some(unpushed) = unpushed_set(repo, rev, branch, reach) else {
        return;
    };
    for commit in commits.iter_mut() {
        commit.unpushed = unpushed.contains(&commit.hash);
    }
}

/// 把「被查看的 ref」解析成**本地分支名**，用来查它的上游。
///
/// 三种情况，按可靠度排序：
/// 1. `rev` 本身就是本地分支（`rev-parse --verify` 判定，比字符串比对可靠）；
/// 2. `rev` 是 commit 哈希 / tag → 找指向该 commit 的本地分支（`for-each-ref --points-at`）；
/// 3. 都不行（detached、指向远端独有的提交）→ 退回当前分支；仍拿不到就返回 `None`，
///    调用方按「不标记」处理 —— 宁可不标，也不要乱标。
fn branch_for(repo: &Path, rev: Option<&str>, hint: Option<&str>) -> Option<String> {
    // 前端给了分支名就直接用（0 个进程）。**不做 rev-parse 校验**：校验一次就又回到
    // 1 个进程，白白吃掉这个优化的全部收益；名字不存在时 `upstream_of` 会失败，
    // 结果是「这一页不标未推送」—— 与旧实现的降级完全一致，只是少了两三个进程。
    if let Some(name) = hint {
        return Some(name.to_string());
    }
    fn current(repo: &Path) -> Option<String> {
        let name = crate::refs::current_branch(repo);
        (!name.trim().is_empty()).then_some(name)
    }

    let Some(raw) = rev else {
        return current(repo);
    };
    let name = raw.trim();
    if name.is_empty() {
        return current(repo);
    }

    let as_branch = format!("refs/heads/{name}");
    if let Ok(out) = GitRunner::run(repo, &["rev-parse", "--verify", "--quiet", as_branch.as_str()], None, LOCAL_TIMEOUT)
    {
        if out.ok() {
            return Some(name.to_string());
        }
    }

    if let Ok(out) = GitRunner::run(
        repo,
        &[
            "for-each-ref",
            "--points-at",
            name,
            "--format=%(refname)",
            "refs/heads",
        ],
        None,
        LOCAL_TIMEOUT,
    ) {
        if out.ok() {
            if let Some(first) = out.text().lines().map(str::trim).find(|line| !line.is_empty()) {
                // 必须用**完整** refname 剥前缀：`%(refname:short)` 在分支与标签撞名时会
                // 给出 `heads/x` 这种消歧名，拿它拼 `heads/x@{u}` 是
                // `fatal: no such branch`，这一页的未推送标记会静默全丢
                // （同一条坑见 ai/02-lessons.md 的 `%(refname:short)` 条目）。
                return Some(
                    first.strip_prefix("refs/heads/").unwrap_or(first).to_string(),
                );
            }
        }
    }

    current(repo)
}

/// 未推送提交的 hash 集合；任何一步拿不到就返回 `None`（调用方按「不标记」处理）。
fn unpushed_set(
    repo: &Path,
    rev: Option<&str>,
    branch_hint: Option<&str>,
    reach: u32,
) -> Option<HashSet<String>> {
    // 被查看的 ref 可能是**分支名**（侧栏选分支），也可能是**commit 哈希**
    // （前端 `currentRev()` 传的是 `filter.hash`：哈希无歧义，能同时覆盖本地/远端重名）。
    // 直接拼 `rev@{u}` 只在第一种情况下成立 —— 拿哈希去问上游会 `fatal: no such branch`，
    // 整页于是**一条都标记不到未推送**（而且不报错，只是静默不标）。
    let branch = branch_for(repo, rev, branch_hint)?;
    // 上游：复用 `sync::upstream_of`（同一处 `rev-parse --abbrev-ref <ref>@{u}`）
    let upstream = crate::sync::upstream_of(repo, &branch)?;
    let max = format!("--max-count={}", reach.clamp(1, MAX_LIMIT));
    let out = GitRunner::run(
        repo,
        &["rev-list", branch.as_str(), "--not", upstream.as_str(), max.as_str()],
        None,
        LOCAL_TIMEOUT,
    )
    .ok()?;
    if !out.ok() {
        return None;
    }
    Some(out.lines().map(str::to_string).collect())
}

/* ------------------------- 锚点回活（被 reset 丢弃后刷新，一次 git 调用） ------------------------- */

/// 把「已经不在任何 ref 上」的查询锚点换成 HEAD；返回 `(锚点, 是否发生回落)`。
///
/// ## 为什么要有这一步
///
/// 重置 / rebase 之后，前端手里的锚点还是**重置前那一刻的哈希**（`filter.hash` 是用户
/// 点下那一行时的快照，见 `store.ts::currentRev`）。拿它去 `git log`，git 会把
/// 「这个提交 + 它下面没被任何 ref 覆盖的那一截」一起列出来 —— 也就是那几行
/// `orphaned = true`、前端画成「已丢弃」的提交。列表因此看起来像「重置没生效」：
/// 每刷一次，被丢掉的提交又挂回顶部。
///
/// 换成 HEAD 之后，查询只走当前分支的祖先链，丢弃的那一截根本不会进入结果集，
/// 页面刷新即收敛 —— 这正是「重置后不要再看到已丢弃条目」的实现方式。
///
/// ## 边界
///
/// - **不改详情**：按 hash 打开一条被丢弃的提交仍然判得出「已丢弃」（走
///   [`is_orphaned`]，不经过这里）。信息没丢，只是不再塞进列表；
/// - **常态零成本**：锚点被某个 ref 覆盖时集合恒为空，`orphaned_set` 一次边界检查就收敛；
///   回落时返回 `true`，调用方跳过 `mark_orphaned`（HEAD 可达的提交全被 ref 覆盖，
///   那一次进程纯属白跑），两边的进程数与改动前持平；
/// - **HEAD 读不到**（空仓库 / 坏引用）→ 保持原锚点，让 git 自己给错误，不要在这里
///   编造一个「看起来正常」的兜底。
fn live_anchor(repo: &Path, rev: Option<&str>) -> (Option<String>, bool) {
    let Some(name) = rev else {
        return (None, false);
    };
    match orphaned_set(repo, Some(name)) {
        // 集合非空 ⇔ 锚点本身不被任何 ref 覆盖：它若被覆盖，它可达的提交也全被覆盖
        Some(orphans) if !orphans.is_empty() => match rev_parse_head(repo) {
            Some(head) => (Some(head), true),
            None => (Some(name.to_string()), false),
        },
        _ => (Some(name.to_string()), false),
    }
}

/// `rev-parse --verify HEAD` → 完整 sha；读不到给 `None`。
fn rev_parse_head(repo: &Path) -> Option<String> {
    let out = GitRunner::run(repo, &["rev-parse", "--verify", "HEAD"], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let head = out.text().trim().to_string();
    (!head.is_empty()).then_some(head)
}

/* ------------------- 「已不在任何 ref 上」（被 reset 丢弃，一次 git 调用） ------------------- */

/// 给本页提交打上「已经不在任何 ref 上」标记（= 被 `reset` 从分支上摘下来那一截）。
///
/// ## 为什么必须有这一档
///
/// `unpushed` 是按 `rev-list <分支> --not <上游>` 算的，而 reset 之后那几条提交
/// **已经不在分支上**，那条命令算不到它们 → `unpushed = false` → 前端按既有规则画成
/// **实心圆点**，在这套视觉语言里等于「已推送、还在分支上、随时能推」。
/// 实际上远端没有、分支上没有，本地只剩 reflog（默认 30~90 天后被 gc 清掉）。
/// 这比「重置后列表缩水」更危险：缩水用户看得见，这个误导看不见。
///
/// ## 判据
///
/// `git rev-list <被查看的 rev> --not --all`。结果集 = 「rev 可达、但任何 ref 都不可达」。
/// - 用 `--not --all` 而不是 `--not HEAD`：后者会把「本来就在别的分支上」的提交
///   （`--all` 视图里那些行）一起算成「不在 HEAD 链上」，`--all` 不会 ——
///   只有真正谁都不认识的提交才算数；
/// - `--all` 在 git 里**包含 `HEAD` 本身**（`--all` = refs/ 下所有 ref + HEAD），
///   所以游离 HEAD 的那条链不会被误标；
/// - **只在 `rev` 显式给出时跑**：`rev = None` 是「所有分支」视图（`git log --all`），
///   这个视图里每一行都必然被某个 ref 覆盖，结果恒为空 —— 没必要白跑一次进程；
/// - 结果集天然很小（就是被丢弃的那一截），不存在大仓库性能问题。
///
/// ## 为什么**不**先比一次 `rev-parse HEAD`
///
/// 「锚点 = HEAD 时结果必为空」是对的，但为此要先跑 `rev-parse HEAD`：那同样是一次进程，
/// 和直接跑这条 `rev-list`（锚点可达 refs 时它立刻收敛、不遍历历史）处于同一量级，
/// 却多一条失败分支。所以这里按「一次 rev-list」封顶，不再加前置判断。
///
/// 失败一律降级（一条都不标）：历史列表必须照常返回，标记是附加值。
fn mark_orphaned(repo: &Path, rev: Option<&str>, commits: &mut [Commit]) {
    if commits.is_empty() {
        return;
    }
    let Some(orphaned) = orphaned_set(repo, rev) else {
        return;
    };
    if orphaned.is_empty() {
        // 常态（锚点 = HEAD / 锚点仍被某个 ref 覆盖）：什么都不改，保持 `false`
        return;
    }
    for commit in commits.iter_mut() {
        commit.orphaned = orphaned.contains(&commit.hash);
    }
}

/// 「已不在任何 ref 上」的 hash 集合；`rev` 为空或任何一步失败都返回 `None`。
///
/// 单独的 `rev = None` 早退在这里而不是调用方：`get_log` 有三条返回路径都要打这个标记，
/// 判据只留一份。
fn orphaned_set(repo: &Path, rev: Option<&str>) -> Option<HashSet<String>> {
    let rev = rev.map(str::trim).filter(|value| !value.is_empty())?;
    let out = GitRunner::run(
        repo,
        &["rev-list", rev, "--not", "--all"],
        None,
        LOCAL_TIMEOUT,
    )
    .ok()?;
    if !out.ok() {
        return None;
    }
    Some(out.lines().map(str::to_string).collect())
}

/* ------------------- 「不在 HEAD 祖先链上」（v0.3.17，一次 git 调用） ------------------- */

/// 给本页提交打「不在 HEAD 祖先链上」标记（计划第 20 条：重置后上方那几行「退后」）。
///
/// ## 为什么还需要这一档
///
/// `orphaned` 只认「谁都不认识它」的提交。可 reset / checkout 之后，被留在上面的那几行
/// 常常**还挂在别的分支或标签上** —— 于是 `orphaned = false`、`unpushed` 也可能全是
/// `false`，列表看上去和「一切正常」没有区别，而用户刚刚把当前位置挪走了。
/// 前端拿这个标记把那些行退后（消息降一档、泳道线压到 `--lane-un-op`、节点保持实心）。
///
/// ## 判据与成本
///
/// `git rev-list --not HEAD --stdin`，把本页 hash 逐行喂进 stdin：输出 =
/// 「本页这几条里 HEAD 走不到的那些」（连同它们的祖先 —— 我们只拿本页 hash 取交集）。
///
/// - **常态零成本**：整页都在 HEAD 链上时输出为空，git 做一次边界检查就收敛；
/// - 用 `--stdin` 而不是把 2000 个 hash 拼进 argv：Windows 命令行上限 32767 字符，
///   一页 2000 条 × 41 字节 ≈ 82KB，拼进去必然 `os error 206`（文件名或扩展名太长）；
/// - 有离链提交时输出规模 = 那些分叉的长度（最坏是别的分支的全部历史），仍是一次进程；
/// - 失败（空仓库 / HEAD 读不到 / 命令报错）一律降级为「一条都不标」：
///   标记是附加值，历史列表必须照常返回。
fn mark_off_chain(repo: &Path, commits: &mut [Commit]) {
    if commits.is_empty() {
        return;
    }
    let hashes: Vec<String> = commits.iter().map(|commit| commit.hash.clone()).collect();
    let Some(off) = off_chain_set(repo, &hashes) else {
        return;
    };
    if off.is_empty() {
        return;
    }
    for commit in commits.iter_mut() {
        commit.off_chain = off.contains(&commit.hash);
    }
}

/// 「不在 HEAD 祖先链上」的 hash 集合（只保留本页出现过的那些）；任何一步失败返回 `None`。
fn off_chain_set(repo: &Path, hashes: &[String]) -> Option<HashSet<String>> {
    let stdin = off_chain_stdin(hashes)?;
    let out = GitRunner::run(
        repo,
        &["rev-list", "--not", "HEAD", "--stdin"],
        Some(stdin.as_str()),
        LOCAL_TIMEOUT,
    )
    .ok()?;
    if !out.ok() {
        return None;
    }
    Some(pick_off_chain(hashes, &out.stdout))
}

/// 纯函数：本页 hash → `rev-list --stdin` 的输入（一行一个；空页返回 `None`，不必起进程）。
///
/// 参数顺序有讲究：`--not HEAD` 写在命令行上、hash 走 stdin，于是 stdin 里的每一条都是
/// **正**起点（`--not` 只翻转它后面的参数），语义正是「这些提交里 HEAD 走不到的那些」。
fn off_chain_stdin(hashes: &[String]) -> Option<String> {
    if hashes.is_empty() {
        return None;
    }
    let mut text = String::with_capacity(hashes.len() * 42);
    for hash in hashes {
        text.push_str(hash);
        text.push('\n');
    }
    Some(text)
}

/// 纯函数：`rev-list` 的输出 → 本页里离链的那几条。
///
/// 输出里还带着那些离链提交的**祖先**（可能有一大截），这里按本页集合过滤；
/// 空行 / 前后空白一并吞掉（与 `GitOutput::lines` 的口径一致）。
fn pick_off_chain(hashes: &[String], stdout: &str) -> HashSet<String> {
    let mine: HashSet<&str> = hashes.iter().map(String::as_str).collect();
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && mine.contains(line))
        .map(str::to_string)
        .collect()
}

/// 单条提交是不是「已经不在任何 ref 上」—— 详情面板（`commit::get_commit_detail`）用。///
/// 与列表同一份判据（`rev-list <该提交> --not --all`），只是把「集合」摊成「这一个」：
/// - 输出**非空** ⇒ 该提交不被任何 ref 覆盖 ⇒ `Some(true)`（输出的第一条必然是它自己）；
/// - 输出**为空** ⇒ 它（连带它的祖先）都被某个 ref 覆盖 ⇒ `Some(false)`；
/// - 命令失败 ⇒ `None`，调用方按 `false` 处理 —— 详情不能因为打不出标就返回不了。
///
/// 为什么输出非空可以等价于「它自己不被覆盖」：若它被某个 ref 覆盖，它的**所有祖先**
/// 也都被那个 ref 覆盖，反集合必为空。所以这条命令在「提交正常在分支上」时只做一次
/// 边界检查就收敛，**不会遍历整条历史**（实测 3000 条提交：79ms vs 全量 `rev-list HEAD`
/// 92ms，差值全在进程启动上；同一台机器上 `git show --stat` 是 76ms）。
///
/// 调用方（详情）把这条命令与读取元信息 / 文件清单**并行**跑，所以对用户是可感知零成本。
pub(crate) fn is_orphaned(repo: &Path, rev: &str) -> Option<bool> {
    Some(!orphaned_set(repo, Some(rev))?.is_empty())
}

/// 检索方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterKind {
    Grep,
    Author,
}

/// 跑一趟 log 并解析。
fn run_log(
    repo: &Path,
    rev: Option<&str>,
    skip: u32,
    limit: u32,
    filter: Option<(FilterKind, &str)>,
    file: Option<&str>,
    follow: bool,
) -> Result<Vec<LogRecord>, AppError> {
    let mut args = build_args(rev, skip, limit, filter, file);
    if !follow {
        // 退路（见 `get_log` 里的说明）：去掉 `--follow`，只按路径收窄
        args.retain(|arg| arg != "--follow");
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = GitRunner::run(repo, &refs, None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("log", &out));
    }
    Ok(log_fmt::parse(&out.stdout))
}

/// 归一化「单文件历史」的目标路径（**纯函数**）。
///
/// 规则（三条都是为了「不要把一个必然为空的查询发出去」）：
/// 1. 反斜杠一律换成正斜杠（仓库与 git 都以 `/` 为界，前端误传 `a\\b` 时不能静默查空）；
/// 2. 去掉开头的 `./`（`./src/a.ts` 与 `src/a.ts` 是同一个文件）；
/// 3. 绝对路径 / 盘符 / 带 `..` 的一律丢弃（返回 `None` = 不加路径过滤）——
///    那不是仓库内路径，拼进 argv 只会得到空列表，不如让用户看到完整历史。
fn normalize_file(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let forward = text.replace('\\', "/");
    let mut end = forward.as_str();
    while let Some(rest) = end.strip_prefix("./") {
        end = rest;
    }
    let suspicious = end.is_empty()
        || end.starts_with('/')
        || end.contains(':')
        || end.split('/').any(|segment| segment == "..");
    if suspicious {
        return None;
    }
    Some(end.to_string())
}

/// 跑一趟「可能带单文件范围」的 log。
///
/// `--follow` 能把改名前的历史一起带出来，但它要求「起点提交里这个路径存在」。
/// 从**旧提交的详情**点进文件历史时这条件常常不成立（文件后来被删了 / 改名了），
/// `git log --follow -- <旧路径>` 会安静地返回空 —— 用户看到「没有历史」，而它明明有。
/// 所以：**首屏（`skip == 0`）拿到空结果时退一步**，去掉 `--follow` 再查一次
/// （`git log -- <路径>` 会给出「在这条路径上出现过的提交」，正好覆盖删除前的那些）。
///
/// 代价只有一种：文件确实没有历史时多跑一个进程（首屏、且结果为空）。
/// 分页的后续页（`skip > 0`）不重试 —— 首屏已经把「该怎么查」定下来了，
/// 中途换口径会让页码错位。
fn run_log_scoped(
    repo: &Path,
    rev: Option<&str>,
    skip: u32,
    limit: u32,
    filter: Option<(FilterKind, &str)>,
    file: Option<&str>,
) -> Result<Vec<LogRecord>, AppError> {
    let first = run_log(repo, rev, skip, limit, filter, file, true)?;
    if !first.is_empty() || file.is_none() || skip > 0 {
        return Ok(first);
    }
    run_log(repo, rev, skip, limit, filter, file, false)
}

/// 组装 `git log` 参数（顺序固定，便于测试与排查）。
fn build_args(
    rev: Option<&str>,
    skip: u32,
    limit: u32,
    filter: Option<(FilterKind, &str)>,
    file: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = vec!["log".to_string()];
    match rev {
        Some(name) => args.push(name.to_string()),
        None => {
            args.push("--all".to_string());
            args.push("--date-order".to_string());
        }
    }
    if let Some((kind, query)) = filter {
        match kind {
            FilterKind::Grep => args.push(format!("--grep={query}")),
            FilterKind::Author => args.push(format!("--author={query}")),
        }
        args.push("--fixed-strings".to_string());
        args.push("--regexp-ignore-case".to_string());
    }
    if skip > 0 {
        args.push(format!("--skip={skip}"));
    }
    args.push(format!("--max-count={limit}"));
    args.push(format!("--format={LOG_FORMAT}"));
    /*
     * 单文件历史（v0.3.17，计划第 5 条）：`--follow` + `--` + 路径。
     *
     * - `--follow` 是**选项**，必须排在 `--` 之前（否则会被当成路径）；
     * - `--follow` 只接受**一个** pathspec —— 这正是「单文件历史」的定义；
     * - 顺序不能反：先给 `--max-count` 再给路径，git 才会在「已经按路径收窄的历史」
     *   上做分页（`--skip` / `--max-count` 作用于收窄后的结果，这点实测成立）。
     */
    if let Some(path) = file {
        args.push("--follow".to_string());
        args.push("--".to_string());
        args.push(path.to_string());
    }
    args
}

/// 形如 4~40 位十六进制的查询（短 hash 前缀）。
fn looks_like_hash(text: &str) -> bool {
    (4..=40).contains(&text.len()) && text.chars().all(|value| value.is_ascii_hexdigit())
}

/// 尝试把查询串当作对象解析（成功返回单条）。
fn try_resolve_commit(repo: &Path, query: &str) -> Result<Option<Commit>, AppError> {
    let format_arg = format!("--format={LOG_FORMAT}");
    let out = GitRunner::run(
        repo,
        &["log", "-1", format_arg.as_str(), query],
        None,
        LOCAL_TIMEOUT,
    )?;
    if !out.ok() {
        return Ok(None);
    }
    Ok(log_fmt::parse(&out.stdout).into_iter().next().map(|record| record.commit))
}

/// 两趟结果合并：按 hash 去重（保留 committer 时间更大的一条），再按时间降序。
fn merge_records(first: Vec<LogRecord>, second: Vec<LogRecord>) -> Vec<LogRecord> {
    let mut by_hash: HashMap<String, LogRecord> = HashMap::new();
    for record in first.into_iter().chain(second.into_iter()) {
        match by_hash.get(&record.commit.hash) {
            Some(existing) if existing.commit_ts >= record.commit_ts => {}
            _ => {
                by_hash.insert(record.commit.hash.clone(), record);
            }
        }
    }
    let mut merged: Vec<LogRecord> = by_hash.into_values().collect();
    merged.sort_by(|a, b| {
        b.commit_ts
            .cmp(&a.commit_ts)
            .then_with(|| a.commit.hash.cmp(&b.commit.hash))
    });
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个两提交的临时仓库（分支 main）。
    fn repo_fixture() -> (tempfile::TempDir, std::path::PathBuf, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        git(&["add", "-A"]);
        git(&["commit", "-qm", "c1"]);
        std::fs::write(repo.join("b.txt"), "b\n").expect("write");
        git(&["add", "-A"]);
        git(&["commit", "-qm", "c2"]);
        let head = GitRunner::run(repo, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT)
            .expect("rev-parse")
            .text()
            .to_string();
        let path = dir.path().to_path_buf();
        (dir, path, head)
    }

    /// 回归：前端传的是 `filter.hash`（commit 哈希），不是分支名。
    /// 旧实现直接拼 `<rev>@{u}`，拿哈希当分支名 → `fatal: no such branch` → 整页不标未推送。
    #[test]
    fn branch_for_resolves_hash_and_branch_name() {
        let (_dir, repo, short) = repo_fixture();
        assert_eq!(branch_for(&repo, None, None).as_deref(), Some("main"));
        assert_eq!(branch_for(&repo, Some("main"), None).as_deref(), Some("main"));
        assert_eq!(
            branch_for(&repo, Some(short.as_str()), None).as_deref(),
            Some("main"),
            "传哈希也必须反查到 main"
        );
        assert_eq!(
            branch_for(&repo, Some("  "), None).as_deref(),
            Some("main"),
            "空白串退回当前分支"
        );
    }

    /// 分支与标签同名时 `%(refname:short)` 会给 `heads/a` 这种消歧名 —— 拿它拼
    /// `heads/a@{u}` 是 `fatal: no such branch`，这一页的未推送标记会静默全丢。
    /// 必须从完整 refname 剥前缀。
    #[test]
    fn branch_for_strips_disambiguated_short_name() {
        let (_dir, repo, short) = repo_fixture();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(&repo)
                .output()
                .expect("git");
            assert!(
                out.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        // 分支 a 与标签 a 同名 → 短名消歧成 `heads/a`，且按 refname 排序排在 main 前面
        git(&["branch", "a"]);
        git(&["tag", "a"]);

        assert_eq!(
            branch_for(&repo, Some(short.as_str()), None).as_deref(),
            Some("a"),
            "回传的分支名必须能直接拼成 <name>@{{u}}"
        );
    }

    #[test]
    fn args_without_rev_use_all_and_date_order() {
        let args = build_args(None, 0, 2000, None, None);
        assert_eq!(args[0], "log");
        assert!(args.contains(&"--all".to_string()));
        assert!(args.contains(&"--date-order".to_string()));
        assert!(args.contains(&"--max-count=2000".to_string()));
        assert!(!args.iter().any(|a| a == "--graph"), "不得带 --graph");
        assert!(!args.iter().any(|a| a.starts_with("--skip=")), "skip=0 不传");
    }

    #[test]
    fn args_with_rev_and_paging() {
        let args = build_args(Some("feature/x"), 2000, 2000, None, None);
        assert_eq!(args[1], "feature/x");
        assert!(args.contains(&"--skip=2000".to_string()));
        assert!(!args.contains(&"--all".to_string()));
    }

    #[test]
    fn args_for_grep_and_author_are_fixed_strings_case_insensitive() {
        let grep = build_args(None, 0, 10, Some((FilterKind::Grep, "修复 登录")), None);
        assert!(grep.contains(&"--grep=修复 登录".to_string()));
        assert!(grep.contains(&"--fixed-strings".to_string()));
        assert!(grep.contains(&"--regexp-ignore-case".to_string()));

        let author = build_args(None, 0, 10, Some((FilterKind::Author, "bob")), None);
        assert!(author.contains(&"--author=bob".to_string()));
        assert!(!author.iter().any(|a| a.starts_with("--grep=")));
    }

    #[test]
    fn format_arg_carries_control_separators() {
        let args = build_args(None, 0, 1, None, None);
        let format = args.iter().find(|a| a.starts_with("--format=")).expect("应有 --format");
        assert!(format.contains('\u{1f}'));
        assert!(format.contains('\u{1e}'));
    }

    #[test]
    fn merge_dedupes_by_hash_and_sorts_desc() {
        let make = |hash: &str, ts: i64| LogRecord {
            commit: Commit { hash: hash.to_string(), ..Commit::default() },
            commit_ts: ts,
        };
        let first = vec![make("aaa", 10), make("bbb", 30)];
        let second = vec![make("bbb", 30), make("ccc", 20)];
        let merged = merge_records(first, second);
        assert_eq!(merged.len(), 3);
        let order: Vec<&str> = merged.iter().map(|r| r.commit.hash.as_str()).collect();
        assert_eq!(order, vec!["bbb", "ccc", "aaa"]);
    }

    /// 检索路径取满一页时必须保留「还有下一页」：早先只比 `total_loaded < total`，
    /// 而 `total` 本身就是「两趟各取 skip+limit 再合并」的上限，恰好取满时会被判成没有更多。
    #[test]
    fn filtered_paging_keeps_has_more_when_page_is_full() {
        let (_dir, repo, _short) = repo_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        // fixture 有 c1 / c2 两条提交，查询 "c" 两趟都命中 → limit=1 时必然取满
        let first = get_log(&path, 0, 1, None, Some("c"), None, None).expect("检索应成功");
        assert_eq!(first.commits.len(), 1);
        assert!(first.has_more, "取满一页且后面还有命中时必须能继续翻页");

        // 一次取完（未取满）→ 后面确实没有了
        let all = get_log(&path, 0, 10, None, Some("c"), None, None).expect("检索应成功");
        assert_eq!(all.commits.len(), 2);
        assert!(!all.has_more, "没取满就是最后一页");
    }

    #[test]
    fn filter_has_more_trusts_the_capped_flag() {
        assert!(has_more_after_filter(2, 2, true), "取满上限 → 还有更多");
        assert!(!has_more_after_filter(2, 2, false), "未取满且已达总量 → 没有更多");
        assert!(has_more_after_filter(2, 5, false), "总量还没翻完 → 还有更多");
    }

    #[test]
    fn hash_like_query_detection() {
        assert!(looks_like_hash("abcd"));
        assert!(looks_like_hash("9b43b16ad2728186f9e71289a0c3ae0fbbcdc061"));
        assert!(!looks_like_hash("abc"), "少于 4 位不算");
        assert!(!looks_like_hash("hello"));
        assert!(!looks_like_hash("abcdxyz"));
    }

    /* ------------- v0.9 T05a：`branch` 提示（L7④） ------------- */

    /// 造一个「有 upstream、领先 1 个提交」的仓库（bare 上游 + clone）。
    fn upstream_fixture() -> (tempfile::TempDir, std::path::PathBuf, String) {
        let bare_dir = tempfile::tempdir().expect("bare");
        let bare = bare_dir.path();
        let git = |cwd: &std::path::Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(cwd)
                .output()
                .expect("git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        git(bare, &["init", "-q", "--bare", "-b", "main"]);

        let work_dir = tempfile::tempdir().expect("work");
        let repo = work_dir.path().join("repo");
        git(
            bare,
            &["clone", "-q", bare.to_string_lossy().as_ref(), repo.to_string_lossy().as_ref()],
        );
        git(&repo, &["config", "user.name", "t"]);
        git(&repo, &["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "c1"]);
        git(&repo, &["push", "-q", "-u", "origin", "main"]);
        std::fs::write(repo.join("b.txt"), "b\n").expect("write");
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "c2"]); // 未推送
        let short = GitRunner::run(&repo, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT)
            .expect("rev-parse")
            .text()
            .to_string();
        (work_dir, repo.clone(), short)
    }

    /// 传 `branch` 提示后，未推送标记必须与「后端自己探测」**完全一致** ——
    /// 这是这条优化的安全边界：省进程可以，改结论不行。
    #[test]
    fn branch_hint_yields_same_unpushed_marks_as_probing() {
        let (_dir, repo, short) = upstream_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        let hinted = get_log(&path, 0, 10, Some(short.as_str()), None, Some("main"), None).expect("hinted");
        let probed = get_log(&path, 0, 10, Some(short.as_str()), None, None, None).expect("probed");

        let hinted_marks: Vec<bool> = hinted.commits.iter().map(|c| c.unpushed).collect();
        let probed_marks: Vec<bool> = probed.commits.iter().map(|c| c.unpushed).collect();
        assert_eq!(hinted_marks, probed_marks, "提示分支与探测分支必须得到同一份标记");
        assert!(hinted.commits.iter().any(|c| c.unpushed), "fixture 里应有 1 个未推送提交");
    }

    #[test]
    fn branch_hint_also_works_when_no_rev_is_passed() {
        let (_dir, repo, _short) = upstream_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, None, None, Some("main"), None).expect("ok");
        assert!(page.commits.iter().any(|c| c.unpushed));
    }

    /// 传入的分支名不存在（分支刚被删 / 拼错）→ **不报错、一条都不标**。
    /// 这是「不校验、直接信任提示」的兜底：`upstream_of` 会失败，走既有降级。
    #[test]
    fn missing_branch_hint_marks_nothing_and_does_not_error() {
        let (_dir, repo, short) = upstream_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, Some(short.as_str()), None, Some("no-such-branch"), None)
            .expect("不应报错");
        assert!(!page.commits.is_empty());
        assert!(
            page.commits.iter().all(|c| !c.unpushed),
            "名字不存在时应按「不标未推送」降级"
        );
    }

    /* ------------- v1.x：被 reset 丢弃的那一截（`orphaned`） ------------- */

    /// 造一个「已经 hard reset 回上一个提交」的仓库：`c1 ← c2 ← c3`，HEAD 落在 `c2`。
    ///
    /// 返回 `(临时目录, 仓库路径, c3 完整 hash, c2 完整 hash)` —— `c3` 就是被丢弃的那条：
    /// 它不在任何 ref 上（`main` 已经退到 `c2`），只剩 reflog。
    fn reset_fixture() -> (tempfile::TempDir, std::path::PathBuf, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(
                out.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "user.email", "t@e.com"]);
        for (index, name) in ["a.txt", "b.txt", "c.txt"].iter().enumerate() {
            std::fs::write(repo.join(name), format!("{name}\n")).expect("write");
            git(&["add", "-A"]);
            git(&["commit", "-qm", &format!("c{}", index + 1)]);
        }
        let oid = |rev: &str| {
            GitRunner::run(repo, &["rev-parse", rev], None, LOCAL_TIMEOUT)
                .expect("rev-parse")
                .text()
                .to_string()
        };
        let dropped = oid("HEAD");
        git(&["reset", "-q", "--hard", "HEAD^"]); // c3 被摘下来 → 只剩 reflog
        let head = oid("HEAD");
        let path = dir.path().to_path_buf();
        (dir, path, dropped, head)
    }

    /// **重置之后刷新，列表不该再出现那条被丢弃的提交。**
    ///
    /// 锚点 = 重置前的 HEAD（被丢弃的那条），这正是用户点完重置、刷新时前端还在用的
    /// 快照哈希。`get_log` 必须把它换成 HEAD 再查 —— 否则 `git log <死哈希>` 会把
    /// 被摘下来那一截一起列出来，列表顶部永远挂着几行「已丢弃」。
    ///
    /// 这条钉住的正是那个反转：v0.3.9 曾刻意保留这一截（「列表不缩水」），
    /// 现在的口径是「已经明确退回去了，就别再显示」。
    #[test]
    fn dead_anchor_falls_back_to_head_so_dropped_rows_disappear() {
        let (_dir, repo, dropped, head) = reset_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        let page = get_log(&path, 0, 10, Some(dropped.as_str()), None, Some("main"), None).expect("ok");

        assert!(
            page.commits.iter().all(|c| c.hash != dropped),
            "被丢弃的提交不该再出现在列表里：{:?}",
            page.commits.iter().map(|c| c.hash.as_str()).collect::<Vec<_>>()
        );
        assert!(
            page.commits.iter().all(|c| !c.orphaned),
            "锚点回落后一条都不该带 orphaned（HEAD 可达的提交全被 ref 覆盖）"
        );
        assert_eq!(
            page.commits.first().map(|c| c.hash.as_str()),
            Some(head.as_str()),
            "列表应从 HEAD 开始，而不是从被丢弃的那条开始"
        );
    }

    /// **详情仍然认得出它是「已丢弃」**：列表不再展示，不等于信息丢失 ——
    /// 按 hash 打开一条被丢弃的提交（搜索 / 外部链接）仍要给出正确状态。
    #[test]
    fn dead_anchor_fallback_does_not_blind_the_detail_panel() {
        let (_dir, repo, dropped, _head) = reset_fixture();
        assert_eq!(is_orphaned(&repo, &dropped), Some(true), "详情判据不受列表回落影响");
    }

    /// 锚点 = HEAD（常态）→ 一条都不标。
    #[test]
    fn orphaned_is_empty_when_anchor_is_head() {
        let (_dir, repo, _dropped, head) = reset_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, Some(head.as_str()), None, Some("main"), None).expect("ok");
        assert!(!page.commits.is_empty());
        assert!(page.commits.iter().all(|c| !c.orphaned));
    }

    /// 「所有分支」视图（`rev = None`）不跑这条查询：那里的每一行都必然被某个 ref 覆盖。
    #[test]
    fn orphaned_is_never_marked_without_rev() {
        let (_dir, repo, _dropped, _head) = reset_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, None, None, None, None).expect("ok");
        assert!(!page.commits.is_empty());
        assert!(page.commits.iter().all(|c| !c.orphaned));
    }

    /// 详情（`commit::get_commit_detail`）也必须能说出「已不在任何 ref 上」——
    /// 这是**列表外**打开一条被丢弃提交的唯一出路（列表行靠 `get_log` 的标记回落）。
    ///
    /// 手段是 `is_orphaned()`：同一个 `rev-list <hash> --not --all`，摊成一个布尔。
    #[test]
    fn commit_detail_marks_orphaned_without_the_list() {
        let (_dir, repo, dropped, head) = reset_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        // 被丢弃的 c3：谁都不认识它 → 详情必须标 orphaned（并且 unpushed 仍是 false，
        // 说明这两个字段真的独立）
        let dropped_detail = crate::commit::get_commit_detail(&path, &dropped).expect("详情应成功");
        assert!(
            dropped_detail.commit.orphaned,
            "列表外的丢弃提交，详情不能显示成「已推送」"
        );
        assert!(!dropped_detail.commit.unpushed);

        // HEAD（c2）仍在 main 上 → 不得标
        let head_detail = crate::commit::get_commit_detail(&path, &head).expect("详情应成功");
        assert!(!head_detail.commit.orphaned, "HEAD 仍在分支上，不得标 orphaned");
    }

    /// 短 hash 也要认（详情里的父提交链接与列表行混用两种形状）。
    #[test]
    fn is_orphaned_accepts_short_hash() {
        let (_dir, repo, dropped, head) = reset_fixture();
        assert_eq!(is_orphaned(&repo, &dropped[..7]), Some(true));
        assert_eq!(is_orphaned(&repo, &head[..7]), Some(false));
    }

    /// 判不出来时必须返回 `None`（调用方按 false 处理、详情照常返回），**不许**炸。
    #[test]
    fn is_orphaned_returns_none_for_unknown_rev() {
        let (_dir, repo, _dropped, _head) = reset_fixture();
        assert_eq!(is_orphaned(&repo, "0000000000000000000000000000000000000000"), None);
    }

    /// 别的分支上的提交**不算**「已不在任何 ref 上」——`--not --all` 而不是 `--not HEAD`。
    ///
    /// 这条是口径的边界：`--not HEAD` 会把「本来就在 zam_branch_2 这种分支上」的行
    /// 一起标成「已丢弃」，那是对正常历史的误伤。
    #[test]
    fn orphaned_ignores_commits_that_live_on_another_branch() {
        let (_dir, repo, dropped, _head) = reset_fixture();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(&repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        // 用被丢弃的那条提交建一条旁支 → 它重新被 ref 覆盖，不该再算 orphaned
        git(&["branch", "zam_branch_2", dropped.as_str()]);
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, Some(dropped.as_str()), None, Some("main"), None).expect("ok");
        assert!(
            page.commits.iter().all(|c| !c.orphaned),
            "被别的分支指着就不再是「不在任何 ref 上」"
        );
    }

    /* ------------- v0.3.17：不在 HEAD 祖先链上（计划第 20 条） ------------- */

    #[test]
    fn off_chain_stdin_joins_hashes_and_stops_on_empty_page() {
        assert_eq!(off_chain_stdin(&[]), None, "空页不必起进程");
        assert_eq!(
            off_chain_stdin(&["aaa".to_string(), "bbb".to_string()]),
            Some("aaa\nbbb\n".to_string())
        );
    }

    #[test]
    fn pick_off_chain_keeps_only_this_page() {
        let page = vec!["a".to_string(), "b".to_string()];
        // 输出里夹着「离链提交的祖先」（c / d）和空行：只认本页出现过的
        let out = "a\nc\n\n  b  \nd\n";
        let picked = pick_off_chain(&page, out);
        assert_eq!(picked.len(), 2);
        assert!(picked.contains("a") && picked.contains("b"));
        assert_eq!(pick_off_chain(&page, "").len(), 0);
    }

    /// 被 reset 摘掉、**但还挂在别的分支上**的那条：
    /// `orphaned` 看不出来（旧口径的盲区），`off_chain` 必须看出来。
    #[test]
    fn off_chain_catches_commits_kept_alive_by_another_branch() {
        let (_dir, repo, dropped, head) = reset_fixture();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(&repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        // 旁支指着被摘下来的 c3 → 它不是 orphaned，但确实不在当前链上
        git(&["branch", "keep", dropped.as_str()]);
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        // 「所有分支」视图：c3 会作为旁支的一行出现
        let page = get_log(&path, 0, 10, None, None, None, None).expect("ok");
        let by_hash = |hash: &str| page.commits.iter().find(|commit| commit.hash == hash);
        let kept = by_hash(&dropped).expect("旁支那一行应在列表里");
        assert!(!kept.orphaned, "有 ref 指着就不算「已丢弃」");
        assert!(kept.off_chain, "不在 HEAD 链上 → 必须退后");
        assert!(!by_hash(&head).expect("HEAD 在列表里").off_chain);
        page.commits
            .iter()
            .filter(|commit| commit.hash != dropped)
            .for_each(|commit| assert!(!commit.off_chain, "HEAD 的祖先不该被标"));
    }

    /// 整页都在 HEAD 链上（常态）→ 一条都不标。
    #[test]
    fn off_chain_is_empty_when_everything_is_on_the_chain() {
        let (_dir, repo, _dropped, head) = reset_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, Some(head.as_str()), None, Some("main"), None).expect("ok");
        assert!(!page.commits.is_empty());
        assert!(page.commits.iter().all(|commit| !commit.off_chain));
    }
    /* ------------- v0.3.17：单文件历史（计划第 5 条） ------------- */

    #[test]
    fn file_scope_appends_follow_and_path_after_double_dash() {
        let args = build_args(None, 0, 10, None, Some("src/a.ts"));
        let follow = args.iter().position(|arg| arg == "--follow").expect("要带 --follow");
        let dash = args.iter().position(|arg| arg == "--").expect("要有 --");
        let path = args.iter().position(|arg| arg == "src/a.ts").expect("要有路径");
        // 顺序：--follow 是选项，必须排在 `--` 之前；路径在 `--` 之后
        assert!(follow < dash && dash < path);
    }

    #[test]
    fn file_scope_normalizes_separators_and_rejects_outsiders() {
        assert_eq!(normalize_file(Some("src/a.ts")), Some("src/a.ts".to_string()));
        // Windows 侧误传的反斜杠：换成 `/` 再查，否则必然查空
        assert_eq!(normalize_file(Some("src\\ui\\a.ts")), Some("src/ui/a.ts".to_string()));
        // 前缀 `./` 不是文件名的一部分
        assert_eq!(normalize_file(Some("./src/a.ts")), Some("src/a.ts".to_string()));
        // 空白 / 绝对路径 / 盘符 / `..`：都不是仓库内路径 → 丢弃（给 None = 不加过滤）
        assert_eq!(normalize_file(Some("   ")), None);
        assert_eq!(normalize_file(None), None);
        assert_eq!(normalize_file(Some("/etc/passwd")), None);
        assert_eq!(normalize_file(Some("C:/x/a.ts")), None);
        assert_eq!(normalize_file(Some("a/../../b")), None);
    }

    /// 造一个「先提交 a.txt → 改名 b.txt → 再提交」的仓库。
    fn rename_fixture() -> (tempfile::TempDir, std::path::PathBuf, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(
                out.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "user.email", "t@e.com"]);
        std::fs::write(repo.join("a.txt"), "first\n").expect("write");
        git(&["add", "-A"]);
        git(&["commit", "-qm", "c1: 建 a.txt"]);
        let old = GitRunner::run(repo, &["rev-parse", "HEAD"], None, LOCAL_TIMEOUT)
            .expect("rev-parse")
            .text()
            .to_string();
        /*
         * 纯改名（内容一字不动）→ 第二次提交。
         *
         * 第一次写这条夹具时顺手改了内容（"first" → "second"），`--follow` 当场追不到：
         * 一行文件被整体重写，相似度接近 0，git 的改名检测（默认 -M50%）不认。
         * 这不是我们的 bug，但**夹具必须造出 git 认得出的改名**，否则测的是别的东西。
         */
        git(&["mv", "a.txt", "b.txt"]);
        git(&["commit", "-qm", "c2: 改名成 b.txt"]);
        let new = GitRunner::run(repo, &["rev-parse", "HEAD"], None, LOCAL_TIMEOUT)
            .expect("rev-parse")
            .text()
            .to_string();
        let path = repo.to_path_buf();
        (dir, path, old, new)
    }

    /// 从改名后的路径查历史，必须能追到改名**之前**那条提交（`--follow` 的全部意义）。
    #[test]
    fn file_scope_follows_renames() {
        let (_dir, repo, old, new) = rename_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        let page = get_log(&path, 0, 10, None, None, Some("main"), Some("b.txt")).expect("ok");
        let hashes: Vec<&str> = page.commits.iter().map(|c| c.hash.as_str()).collect();
        assert!(hashes.contains(&new.as_str()), "改名后的那条提交必须在：{hashes:?}");
        assert!(
            hashes.contains(&old.as_str()),
            "`--follow` 要把改名前的提交一起带出来：{hashes:?}"
        );
        // 反过来：从改名前的路径查，也能看到改名后的提交（同一条 rename 链）
        let from_old = get_log(&path, 0, 10, None, None, Some("main"), Some("a.txt")).expect("ok");
        assert!(from_old.commits.iter().any(|c| c.hash == new));
    }

    /// 路径根本没碰过的提交不能进来；且**只**返回碰过这个文件的提交。
    #[test]
    fn file_scope_excludes_commits_that_never_touched_the_file() {
        let (_dir, repo, _old, _new) = rename_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        // 再造一个只动别的文件的提交
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(&repo)
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .expect("git");
            assert!(out.status.success(), "git {args:?} 失败：{}", String::from_utf8_lossy(&out.stderr));
        };
        std::fs::write(repo.join("other.md"), "x\n").expect("write");
        git(&["add", "-A"]);
        git(&["commit", "-qm", "c3: 只动 other.md"]);
        let only_other = GitRunner::run(&repo, &["rev-parse", "HEAD"], None, LOCAL_TIMEOUT)
            .expect("rev-parse")
            .text()
            .to_string();

        let page = get_log(&path, 0, 10, None, None, Some("main"), Some("b.txt")).expect("ok");
        assert!(
            page.commits.iter().all(|c| c.hash != only_other),
            "没碰过这个文件的提交不该出现"
        );
    }

    /// 文件没有历史（新文件 / 路径不存在）→ 空页而不报错（前端据此显示空态）。
    #[test]
    fn file_scope_returns_empty_page_for_unknown_path() {
        let (_dir, repo, _old, _new) = rename_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());
        let page = get_log(&path, 0, 10, None, None, Some("main"), Some("never/existed.txt"))
            .expect("不该报错");
        assert!(page.commits.is_empty());
        assert!(!page.has_more);
    }

    /// 分页在路径过滤下仍然工作：`skip/limit` 作用于**收窄后**的结果。
    #[test]
    fn file_scope_keeps_paging_working() {
        let (_dir, repo, old, new) = rename_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        let first = get_log(&path, 0, 1, None, None, Some("main"), Some("b.txt")).expect("ok");
        assert_eq!(first.commits.len(), 1);
        assert_eq!(first.commits[0].hash, new, "第一页是最新那条");
        assert!(first.has_more, "后面还有（改名前的提交）");

        let second = get_log(&path, 1, 1, None, None, Some("main"), Some("b.txt")).expect("ok");
        assert_eq!(second.commits.len(), 1);
        assert_eq!(second.commits[0].hash, old, "第二页接着给，不重复");
        /*
         * `has_more` 沿用既有口径「取满一页就假定还有」（不跑 `rev-list --count`），
         * 所以这里可能是 `true` —— 代价只是最坏多拉一次空页。真正要钉的是**第三页为空**。
         */
        let third = get_log(&path, 2, 1, None, None, Some("main"), Some("b.txt")).expect("ok");
        assert!(third.commits.is_empty(), "翻到底之后不能再给行");
        assert!(!third.has_more);
    }

    /// 「文件范围 + 关键词」同时生效：先按路径收窄，再走既有的两趟合并。
    /// 顺带确认标记（`unpushed` / `orphaned` / `off_chain`）在收窄后的页上照常算 ——
    /// 它们都按 rev / 集合算，与路径过滤无关；这里钉住「没有因为加参数而漏跑」。
    #[test]
    fn file_scope_composes_with_keyword_search() {
        let (_dir, repo, old, new) = rename_fixture();
        let path = crate::repo::to_forward_slashes(&repo.to_string_lossy());

        // 关键词命中改名那条（c2），路径范围也命中它 → 只返回它
        let page = get_log(&path, 0, 10, None, Some("改名"), Some("main"), Some("b.txt"))
            .expect("ok");
        assert_eq!(page.commits.len(), 1);
        assert_eq!(page.commits[0].hash, new);
        // 改名前的提交信息里没有「改名」二字 → 不该被关键词放回来
        assert!(page.commits.iter().all(|commit| commit.hash != old));

        // 标记照常算：这三个提交都在 HEAD 链上，不该被误标
        assert!(!page.commits[0].orphaned);
        assert!(!page.commits[0].off_chain);
    }

    /// v1.2.12：总提交数 = HEAD 可达提交数（两个提交的夹具 → 2）。
    #[test]
    fn commit_total_counts_head_chain() {
        let (_dir, repo, _short) = repo_fixture();
        // `repo_fixture` 返回的是目录路径（`PathBuf`）；`commit_total` 吃字符串路径
        let path = repo.to_string_lossy().replace('\\', "/");
        assert_eq!(commit_total(&path).expect("ok"), 2);
    }

    /// v1.2.12：空仓库（HEAD 未出生）不是错误 → 0，不把状态栏搞成报错。
    #[test]
    fn commit_total_is_zero_for_unborn_head() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        let out = std::process::Command::new("git")
            .current_dir(repo)
            .args(["init", "-q", "-b", "main"])
            .output()
            .expect("git init");
        assert!(out.status.success());
        let path = repo.to_string_lossy().replace('\\', "/");
        assert_eq!(commit_total(&path).expect("ok"), 0);
        // 甚至不是仓库的目录也只是 0，不报错（展示用计数宁缺毋滥）
        assert_eq!(commit_total("Z:/definitely/not/a/repo").expect("ok"), 0);
    }

}
