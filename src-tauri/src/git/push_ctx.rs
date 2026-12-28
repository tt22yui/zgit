//! 推送上下文 + 强制推送（v0.3.18）。
//!
//! 独立于 `sync.rs`（那份已经 2000+ 行）的两个理由：
//! 1. **`context()` 不打网络**。`sync.rs` 里每个函数都至少 `fetch` 一次，而这份要在
//!    每次「推送 / 拉取 / 获取 / 关联」之后被调用 —— 打网络会让按钮变成「点一下转两秒」；
//! 2. 强推是**唯一会用 force-with-lease 的地方**，把它单独关在一个文件里，才扫得清
//!    「有没有人偷偷裸 force」（真去扫的时候记得带上两个连字符的前缀，别手抄）。
//!
//! ## `state` 判定表（**唯一真相**，与 `src/lib/pushUi.ts` 的 `derivePushUi` 一一对应）
//!
//! | 远端同名 ref | merge 配置 | SHA | state |
//! |---|---|---|---|
//! | 无 | 无 | — | `newBranch` |
//! | 无 | 有 | — | `upstreamDeleted` |
//! | 有 | 无 | 相等 | `needsLink` |
//! | 有 | 无 | 不等 | 按 rev-list 得 `ahead`/`diverged` |
//! | 有 | 有 | ahead=0 behind=0 | `synced` |
//! | 有 | 有 | ahead>0 behind=0 | `ahead` |
//! | 有 | 有 | ahead=0 behind>0 | `behind` |
//! | 有 | 有 | 都>0 | `diverged` |
//!
//! 另有两条**降级出口**（不是分支，是「根本问不出这个问题的前提」）：
//! `noRemote`（仓库没配 remote）、`detached`（HEAD 游离，连分支都没有）。
//! 这两种情况下 [`context`] 也返回 `Ok`，绝不抛错 —— 它是按钮文案的数据源，
//! 抛错的结果是按钮直接不显示，比显示错文案更糟。
//!
//! ## 关于 `origin`
//!
//! 所有命令里的 remote 名都取 [`crate::sync::pick_remote`]（优先 `origin`，否则第一个），
//! 不写死字符串 `origin`：只有一个叫 `fork` 的 remote 的仓库照样能推。

use std::path::Path;
use std::sync::Arc;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitOutput, GitRunner, LOCAL_TIMEOUT, NETWORK_TIMEOUT};
use crate::models::{ForcePushPlan, PushContext, RemoteRewrite, SyncOutcome};
use crate::paths::repo_dir;
use crate::progress::parse_tick;
use crate::sync::{pick_remote, remotes, upstream_of, TickFn};

/* --------------------------------- 小工具 --------------------------------- */

/// 跑一条只读命令，成功且 stdout 非空时返回它（去首尾空白）；否则 `None`。
fn run_text(repo: &Path, args: &[&str]) -> Option<String> {
    let out = GitRunner::run(repo, args, None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// 当前分支短名；detached 时 `None`。
fn current_branch(repo: &Path) -> Option<String> {
    run_text(repo, &["symbolic-ref", "--short", "-q", "HEAD"])
}

/// 完整 hash 的 `rev-parse --verify`（解析不到给空串）。
fn rev_full(repo: &Path, rev: &str) -> String {
    match GitRunner::run(repo, &["rev-parse", "--verify", rev], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().to_string(),
        _ => String::new(),
    }
}

/// `refs/<...>` 这个引用在不在（空仓库 / 首次推送时必须先问，不能直接 rev-parse）。
fn ref_exists(repo: &Path, name: &str) -> bool {
    !rev_full(repo, name).is_empty()
}

/// `git rev-list --count <range>`；失败（对象不存在、浅克隆缺历史）返回 `None`。
fn count_range(repo: &Path, range: &str) -> Option<u32> {
    run_text(repo, &["rev-list", "--count", range])?.parse::<u32>().ok()
}

/// `old` 是不是 `new` 的祖先（`git merge-base --is-ancestor`）。
///
/// 退出码 1 = 不是祖先，这是唯一有意义的否定答案。**其它失败一律当「是」**：
/// 拿不准的时候要往「不需要强推」那边倒 —— 那是不会丢数据的那个方向，
/// 也正是 [`crate::sync::is_ancestor`] 的同一套取舍。
fn is_ancestor(repo: &Path, old: &str, new: &str) -> bool {
    match GitRunner::run(repo, &["merge-base", "--is-ancestor", old, new], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => true,
        Ok(out) => out.code != 1,
        Err(_) => true,
    }
}

/// 把分支名里的正则元字符转义掉，供 `git config --get-regexp` 用。
///
/// 分支名允许 `.`（`release/1.0`）与 `+`（`feat/a+b`），不转义时 `.` 会匹配任意字符 ——
/// 于是给 `release/1.0` 查配置可能命中 `release/1x0` 的配置项。概率低，但代价是
/// 一个 20 行的函数，没理由留着。
fn escape_regex(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 8);
    for ch in value.chars() {
        if matches!(ch, '.' | '+' | '*' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '^' | '$' | '|' | '\\') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

/// `branch.<x>.remote` / `branch.<x>.merge` **是否都配置过**。
///
/// 注意它**不等价于** `@{u}` 能解析：远端那条分支被删掉之后配置仍然在，
/// 而 `@{u}` 已经解析不到了 —— 这正是 `upstreamDeleted` 与 `newBranch` 的分界。
fn upstream_configured(repo: &Path, branch: &str) -> bool {
    let pattern = format!("^branch\\.{}\\.(remote|merge)$", escape_regex(branch));
    let Some(text) = run_text(repo, &["config", "--get-regexp", pattern.as_str()]) else {
        return false;
    };
    let mut has_remote = false;
    let mut has_merge = false;
    for line in text.lines() {
        let key = line.split_whitespace().next().unwrap_or("");
        if key.ends_with(".remote") {
            has_remote = true;
        } else if key.ends_with(".merge") {
            has_merge = true;
        }
    }
    has_remote && has_merge
}

/// 字段分隔符：`\x1f`（单元分隔符），不会出现在分支名 / hash / 时间里。
///
/// 不用 `%09`（制表符）：`for-each-ref` 的格式串对 `%xx` 转义的支持在文档里没有明确
/// 承诺，而 `\x1f` 这个字面字节是 `git/parse/refs_fmt.rs` 已经在用、全仓验证过的写法。
const FIELD_SEP: char = '\x1f';

/// `git for-each-ref` 一次取两个引用的 hash：`(本地 ref 的 hash, 远端 ref 的 hash)`。
///
/// 一次调用而不是两次 `rev-parse`：这个函数挂在每个推送相关动作之后，
/// 少起一个进程就是少 10~20ms。
fn heads_of(repo: &Path, local_ref: &str, remote_ref: &str) -> (String, String) {
    let format = "--format=%(refname)\x1f%(objectname)";
    let Some(text) = run_text(repo, &["for-each-ref", format, local_ref, remote_ref]) else {
        return (String::new(), String::new());
    };
    let mut local = String::new();
    let mut remote = String::new();
    for line in text.lines() {
        let mut parts = line.split(FIELD_SEP);
        let name = parts.next().unwrap_or("");
        let hash = parts.next().unwrap_or("");
        if name == local_ref {
            local = hash.to_string();
        } else if name == remote_ref {
            remote = hash.to_string();
        }
    }
    (local, remote)
}

/// 远端跟踪引用的 reflog（最近 2 条）：`[(hash, 摘要, 时间), ...]`，最新在前。
fn remote_reflog(repo: &Path, remote_ref: &str) -> Vec<(String, String, String)> {
    let format = "--format=%H\x1f%gs\x1f%cI";
    let args = ["reflog", "show", format, "-n", "2", remote_ref];
    let Some(text) = run_text(repo, &args) else {
        return Vec::new();
    };
    text.lines()
        .map(|line| {
            let mut parts = line.splitn(3, FIELD_SEP);
            let hash = parts.next().unwrap_or("").to_string();
            let subject = parts.next().unwrap_or("").to_string();
            let at = parts.next().unwrap_or("").to_string();
            (hash, subject, at)
        })
        .filter(|(hash, _, _)| !hash.is_empty())
        .collect()
}

/// 从 reflog 里读出「远端上一条记录是谁写的」。
///
/// `%gs` 只有两种值（`git` 自己写的固定串）：
/// - `update by push`  → 这次变动是我们推上去的；
/// - `update by fetch` → 这次变动是从远端拉回来的。
///
/// 空 / 取不到 → `unknown`。**它不改变 `state`**：强推过的分支可能刚好
/// 「领先 0 / 落后 0」，看起来一切正常，但历史已经不是原来那条了 —— 那是提示的事。
fn rewrite_of(remote_head: &str, entries: &[(String, String, String)]) -> Option<RemoteRewrite> {
    let (_, subject, at) = entries.first()?;
    let source = match subject.trim() {
        "update by push" => "push",
        "update by fetch" => "fetch",
        _ => "unknown",
    };
    let from = entries.get(1).map(|(hash, _, _)| hash.clone()).unwrap_or_default();
    Some(RemoteRewrite {
        source: source.to_string(),
        at: if at.is_empty() { None } else { Some(at.clone()) },
        from,
        to: remote_head.to_string(),
    })
}

/// 上一次从远端**拉回**这条分支的时间。
///
/// 只在 reflog 最新一条就是 `update by fetch` 时才给：最新一条是 push 的话，
/// 手上根本没有「上次 fetch 是什么时候」这个事实，而编一个时间比留空更坏
/// （用户会拿它判断「远端是不是新的」）。
fn last_fetch_at(entries: &[(String, String, String)]) -> Option<String> {
    let (_, subject, at) = entries.first()?;
    if subject.trim() != "update by fetch" || at.is_empty() {
        return None;
    }
    Some(at.clone())
}

/// 把 `origin/dev` 拆成 (`origin`, `dev`)，remote 名从已知列表里匹配（长名字优先）。
///
/// 与 `sync::split_upstream_with` 同一套口径。没有复用它：那边是私有函数，
/// 为了 `pub(crate)` 它去动一个 2000 行的文件，代价比这 15 行大。
///
/// **长名字优先**不是洁癖：同时存在 `ori` 与 `origin` 两个 remote 时，按短名字切会把
/// `origin/main` 切成 (`ori`, `gin/main`) —— 目标分支于是变成 `gin/main`。
fn split_upstream(remotes: &[String], upstream: &str) -> Option<(String, String)> {
    let mut sorted: Vec<&String> = remotes.iter().collect();
    sorted.sort_by_key(|name| std::cmp::Reverse(name.len()));
    for remote in sorted {
        let prefix = format!("{remote}/");
        if let Some(rest) = upstream.strip_prefix(&prefix) {
            if !rest.is_empty() {
                return Some((remote.clone(), rest.to_string()));
            }
        }
    }
    None
}

/* --------------------------------- 上下文 --------------------------------- */

/// 推送上下文：**只读、不打网络**，任何情况下都返回 `Ok`。
///
/// 见文件头的判定表。所有「问不出来」的情况都降级成默认值 + 一个明确的 `state`，
/// 因为它是工具栏按钮文案的数据源 —— 抛错等于按钮不显示。
pub fn context(repo: &str) -> Result<PushContext, AppError> {
    let dir = repo_dir(repo)?;
    let mut ctx = PushContext::default();

    let branch = current_branch(&dir);
    ctx.branch = branch.clone().unwrap_or_default();
    ctx.detached = branch.is_none();

    // remote 列表只取一次：下面还要用它把 `origin/dev` 拆成远端分支短名
    let remote_list = remotes(&dir);
    let remote = pick_remote(&remote_list);
    ctx.remote = remote.clone().unwrap_or_default();
    ctx.has_remote = remote.is_some();

    if ctx.detached {
        // 游离 HEAD 时连「当前分支」都不存在，配 remote 也推不了 —— 这个原因比
        // 「没有远端」更根本，所以说它。
        ctx.local_head = rev_full(&dir, "HEAD");
        ctx.state = "detached".to_string();
        return Ok(ctx);
    }

    let Some(remote) = remote else {
        ctx.local_head = rev_full(&dir, "HEAD");
        ctx.state = "noRemote".to_string();
        return Ok(ctx);
    };

    let branch = branch.unwrap_or_default();
    let local_ref = format!("refs/heads/{branch}");
    /*
     * **先解析上游，再由它决定 remote 与远端跟踪 ref。**
     *
     * `@{u}` 解析得到时它说了算：上游 `fork/main` 的跟踪 ref 就是
     * `refs/remotes/fork/main`，remote 名是它的前缀。此前这里一律用 `pick_remote`
     * （偏好 origin）+ 本地分支名，于是「origin + fork 两个 remote、本地跟 fork/main」
     * 的仓库会去查 `refs/remotes/origin/main` —— 查不到，被判成 `upstreamDeleted`：
     * 按钮写「发布分支」（真实动作只是普通 push 到 fork），菜单里的「强制推送」也被
     * `FORCE_PUSH_BLOCKED_STATES` 一起禁掉。而 `prepare_force_push` 走的是上游所在的
     * remote，两处判据不一致，同一个仓库会给出两套说法。
     *
     * 解析不到（真·新分支）时才退回 `pick_remote` + 本地分支名：那是 `push -u` 的默认落点。
     */
    let upstream_resolved = upstream_of(&dir, &branch);
    let (remote, remote_ref) = match upstream_resolved.as_deref() {
        Some(up) => {
            let name = split_upstream(&remote_list, up)
                .map(|(name, _)| name)
                .unwrap_or_else(|| remote.clone());
            (name, format!("refs/remotes/{up}"))
        }
        None => (remote.clone(), format!("refs/remotes/{remote}/{branch}")),
    };
    ctx.remote = remote.clone();

    let (local_head, remote_head) = heads_of(&dir, &local_ref, &remote_ref);
    ctx.local_head = if local_head.is_empty() {
        rev_full(&dir, "HEAD")
    } else {
        local_head
    };
    ctx.remote_head = remote_head.clone();

    let configured = upstream_configured(&dir, &branch);
    ctx.upstream_configured = configured;
    // `@{u}` 解析不到时退回 `remote/branch`：那就是这条分支「会推到哪儿」，
    // 拿它当上游显示比留空更有用（`needsLink` 的文案正是围绕它写的）。
    ctx.upstream = match upstream_resolved {
        Some(up) => up,
        None => {
            if remote_head.is_empty() {
                String::new()
            } else {
                format!("{remote}/{branch}")
            }
        }
    };
    /*
     * 上游对应的**远端分支短名**（`origin/dev` → `dev`）。
     *
     * 它和本地分支名是两个东西：`git branch --set-upstream-to=origin/dev main` 之后依旧
     * 有两行配置，而「强推时覆盖哪条远端 ref」的答案是 `dev` 不是 `main`。前端拿它去填
     * `--force-with-lease` 的键与 refspec 的左值，猜错就会覆盖掉别人的分支。
     */
    ctx.target_branch = if ctx.upstream.is_empty() {
        branch.clone()
    } else {
        split_upstream(&remote_list, &ctx.upstream)
            .map(|(_, remote_branch)| remote_branch)
            .unwrap_or_else(|| branch.clone())
    };

    let has_remote_ref = !remote_head.is_empty();
    if !has_remote_ref {
        ctx.state = if configured { "upstreamDeleted" } else { "newBranch" }.to_string();
        // 远端还没有这条分支：所有提交都算「待推送」，这才是用户看到的真相
        ctx.ahead = count_range(&dir, "HEAD").unwrap_or(0);
        return Ok(ctx);
    }

    let (ahead, behind) = counts_between(&dir, &remote_ref, "HEAD");
    ctx.ahead = ahead;
    ctx.behind = behind;

    ctx.state = if !configured {
        if ctx.local_head == remote_head {
            "needsLink"
        } else if behind == 0 {
            "ahead"
        } else {
            "diverged"
        }
    } else if ahead == 0 && behind == 0 {
        "synced"
    } else if behind == 0 {
        "ahead"
    } else if ahead == 0 {
        "behind"
    } else {
        "diverged"
    }
    .to_string();

    let entries = remote_reflog(&dir, &remote_ref);
    ctx.last_fetch_at = last_fetch_at(&entries);
    ctx.rewrite = rewrite_of(&remote_head, &entries);
    Ok(ctx)
}

/// `git rev-list --left-right --count <left>...<right>` → `(right 独有, left 独有)`。
///
/// 这里刻意**把方向摆正**：git 的输出是 `左 右`，而调用方关心的永远是
/// 「本地领先几个 / 落后几个」，参数顺序换成 `remote...HEAD` 之后左边就是
/// 「只在远端的提交」（落后），右边是「只在本地」（领先）。签名里叫
/// `(ahead, behind)` 而不是 `(left, right)`，就是为了不让下一个调用方再推开一次。
fn counts_between(repo: &Path, left: &str, right: &str) -> (u32, u32) {
    let spec = format!("{left}...{right}");
    let Some(text) = run_text(repo, &["rev-list", "--left-right", "--count", spec.as_str()]) else {
        return (0, 0);
    };
    let mut parts = text.split_whitespace();
    let behind = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    let ahead = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    (ahead, behind)
}

fn no_remote_error() -> AppError {
    AppError::new(ErrCode::NoRemote, "这个仓库没有配置远程地址")
}

fn detached_error() -> AppError {
    AppError::new(
        ErrCode::GitFailed,
        "当前不在任何分支上（detached HEAD），无法执行该操作",
    )
}

/* ------------------------------- 关联上游 ------------------------------- */

/// 建立「本地分支 ↔ 远端分支」的关联（工具栏「关联远端」/ 上游失效时改投另一条）。
///
/// 两条路径：
/// - 远端**已经有**这条分支 → `git branch --set-upstream-to=<upstream> <branch>`，
///   一个对象都不动，纯改 config；
/// - 远端还没有 → `git push -u <remote> <branch>`，顺手把分支发上去。
///   硬要 `--set-upstream-to` 一个不存在的远端 ref，git 只会回「上游不存在」，
///   而用户真正想要的（把这条分支放上去）其实一次就能做完。
///
/// **幂等**：已经是这个上游时直接返回成功，不跑任何写命令 —— 用户连点两下、
/// 或者两个入口同时触发，都不该看到第二条「已关联」。
///
/// **remote 跟着 upstream 走，不是跟着偏好走**：显式传了 `fork/master` 时，要推的
/// 远端就是 `fork`。这里原先一律用 `pick_remote`（永远优先 `origin`），于是
/// 「remotes = [origin, fork]、上游是已失效的 `fork/master`」的仓库点「重新建立」时
/// 会被算成 `origin/master != fork/master` → 报一句 `NO_UPSTREAM`，`push -u` 一次都不发；
/// 而那句报错还叫用户去「获取更新」，可 `fork` 上确实没有 `master` 了，fetch 救不回来。
/// 口径与 `context()` 一致：`remote` 必须是**上游所在的那个**。
pub fn set_upstream_with(
    repo: &str,
    branch: Option<&str>,
    upstream: Option<&str>,
) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let remote_list = remotes(&dir);
    let fallback = pick_remote(&remote_list).ok_or_else(no_remote_error)?;
    let branch = match branch.map(str::trim).filter(|value| !value.is_empty()) {
        Some(name) => name.to_string(),
        None => current_branch(&dir).ok_or_else(detached_error)?,
    };
    let upstream = match upstream.map(str::trim).filter(|value| !value.is_empty()) {
        Some(name) => name.to_string(),
        None => format!("{fallback}/{branch}"),
    };
    // 拆不出 remote 时（upstream 不是 `<已知 remote>/<name>` 的形状）才退回偏好那个 ——
    // 「无参调用」（工具栏「关联远端」）本来就走 `None`，行为一个字都没变。
    let remote = split_upstream(&remote_list, &upstream)
        .map(|(name, _)| name)
        .unwrap_or(fallback);

    if upstream_of(&dir, &branch).as_deref() == Some(upstream.as_str()) {
        return Ok(SyncOutcome {
            kind: "setUpstream".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: format!("已经关联到 {upstream}"),
            upstream_created: false,
            rewritten_refs: Vec::new(),
        });
    }

    let remote_ref = format!("refs/remotes/{upstream}");
    if ref_exists(&dir, &remote_ref) {
        let set = GitRunner::run_write(
            &dir,
            &["branch", format!("--set-upstream-to={upstream}").as_str(), branch.as_str()],
            None,
            LOCAL_TIMEOUT,
        )?;
        if !set.ok() {
            return Err(GitRunner::failure("branch", &set));
        }
        return Ok(SyncOutcome {
            kind: "setUpstream".to_string(),
            updated_count: 0,
            commit_count: 0,
            message: format!("已关联到 {upstream}"),
            upstream_created: true,
            rewritten_refs: Vec::new(),
        });
    }

    // 远端还没有这条分支：用 `-u` 推送把它放上去并建立关联。
    // 只有在「上游就是 remote/branch」时才这么做 —— 上游指到别的名字时，
    // `push -u remote branch` 建的是 `remote/branch`，与用户要的不是一回事。
    if upstream != format!("{remote}/{branch}") {
        /*
         * 走到这儿说明**本地**没有 `refs/remotes/<upstream>` 这条引用，而
         * `--set-upstream-to` 指着一个不存在的引用必然失败。成因有两种，下一步完全不同：
         * 远端真的没有这条分支（换个目标，或者推一条上去）；或者远端有、只是本地还没
         * 取回来（点一次「获取更新」就有了）。
         *
         * 原来只写「远端还没有」，把第二种说成了第一种 ——「上游已失效」的现场里用户
         * 正要改投远端现有的分支（`master` → `main`），那句错话会让他以为选错了目标。
         */
        return Err(AppError::new(
            ErrCode::NoUpstream,
            format!(
                "本地还没有 {upstream} 这条远端引用：远端可能没有这条分支，也可能只是还没获取回来（先点「获取更新」再试）"
            ),
        ));
    }
    let commits = count_range(&dir, "HEAD").unwrap_or(0);
    let out = run_push(
        &dir,
        &["push", "-u", remote.as_str(), branch.as_str()],
        None,
    )?;
    if !out.ok() {
        return Err(crate::tag::push_failure(&dir, remote.as_str(), &out));
    }
    Ok(SyncOutcome {
        kind: "setUpstream".to_string(),
        updated_count: 1,
        commit_count: commits,
        message: format!("已发布并关联到 {upstream}"),
        upstream_created: true,
        rewritten_refs: Vec::new(),
    })
}

/* ------------------------------- 强制推送 ------------------------------- */

/// 跑一条推送命令；`on_tick` 非空时额外加 `--progress` 并边跑边回调。
///
/// 与 `sync.rs::run_sync_command` 同构。没有复用它，是因为那边是私有函数，
/// 而为了让它 `pub(crate)` 去动一个 2000 行的文件，代价比这 12 行更大。
fn run_push(dir: &Path, args: &[&str], on_tick: Option<TickFn>) -> Result<GitOutput, AppError> {
    match on_tick {
        Some(callback) => {
            let mut all: Vec<&str> = args.to_vec();
            // 非 tty 时 git 默认不输出进度，不显式加这个参数回调永远收不到东西
            all.push("--progress");
            let cb: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |segment: &str| {
                if let Some(tick) = parse_tick(segment) {
                    callback(tick);
                }
            });
            GitRunner::run_write_progress(dir, &all, NETWORK_TIMEOUT, cb)
        }
        None => GitRunner::run_write(dir, args, None, NETWORK_TIMEOUT),
    }
}

/// 「强制推送」第一步：`fetch` 之后算清「远端会丢什么」。
///
/// 必须真的打一次网络：`refs/remotes/<r>/<b>` 不刷新，`lost_commits` 就是按过时的
/// 远端算的 —— 而它正是用户决定「要不要覆盖」的唯一依据。
///
/// `fast_forward` 的语义是「**远端是本地祖先**」，含「两者相等」：
/// 这两种情况下普通推送要么成功、要么本来就没东西可推，都不该让用户走强推这条路。
/// 远端 ref 不存在（新分支）也归为 `true`：`push -u` 就够了。
pub fn prepare_force_push(repo: &str) -> Result<ForcePushPlan, AppError> {
    let dir = repo_dir(repo)?;
    let remote_list = remotes(&dir);
    let picked = pick_remote(&remote_list).ok_or_else(no_remote_error)?;
    let branch = current_branch(&dir).ok_or_else(detached_error)?;

    let fetched = GitRunner::run_write(&dir, &["fetch", "--all", "--prune"], None, NETWORK_TIMEOUT)?;
    if !fetched.ok() {
        return Err(GitRunner::failure("fetch", &fetched));
    }

    let upstream = upstream_of(&dir, &branch).unwrap_or_else(|| format!("{picked}/{branch}"));
    /*
     * **目标是远端那条分支，不是本地这条。**
     *
     * 本地 `main` 关联到 `origin/dev` 时 `upstream` 是 `origin/dev`，目标分支是 `dev`；
     * 拿本地分支名（`main`）去当目标会覆盖 `origin/main` —— 用户想覆盖的是 `dev`，
     * 而 `main` 上别人的提交会被无声抹掉。
     *
     * 拆不出来（remote 名字对不上）时退回本地分支名：那是 `push -u` 默认建立的那条，
     * 也是唯一有把握的猜测。`remote` 同理取上游所在的 remote，而不是随便挑一个。
     */
    let (remote, target_branch) = split_upstream(&remote_list, &upstream)
        .unwrap_or_else(|| (picked.clone(), branch.clone()));
    let remote_ref = format!("refs/remotes/{upstream}");
    let local_ref = format!("refs/heads/{branch}");
    let local_head = rev_full(&dir, &local_ref);
    let remote_head = rev_full(&dir, &remote_ref);

    let ahead_commits = if remote_head.is_empty() {
        count_range(&dir, "HEAD").unwrap_or(0)
    } else {
        count_range(&dir, &format!("{remote_ref}..{local_ref}")).unwrap_or(0)
    };
    let lost_commits = if remote_head.is_empty() {
        0
    } else {
        count_range(&dir, &format!("{local_ref}..{remote_ref}")).unwrap_or(0)
    };
    let fast_forward = remote_head.is_empty() || is_ancestor(&dir, &remote_ref, &local_ref);

    Ok(ForcePushPlan {
        branch: branch.clone(),
        remote,
        upstream,
        target_branch: target_branch.clone(),
        // lease 的键必须是**远端**那条 ref：`--force-with-lease=refs/heads/dev:<expect>`
        lease_ref: format!("refs/heads/{target_branch}"),
        local_head,
        remote_head,
        ahead_commits,
        lost_commits,
        fast_forward,
    })
}

/// 「强制推送」第二步：用本地覆盖远端，且**必须带 lease**。
///
/// 命令形状（`target_branch` 是**远端**那条 ref 的名字）：
/// ```text
/// git push --force-with-lease=refs/heads/<target>:<expect_remote> <remote> <src>:refs/heads/<target>
/// ```
///
/// `target_branch` 必须由调用方从 `ForcePushPlan`（或 `PushContext`）原样传回来，
/// **不能拿本地分支名顶替**：本地 `main` 关联到 `origin/dev` 时，用 `main` 填这两个位置
/// 会把 `origin/main` 覆盖掉 —— 那不是用户在弹窗里看到的那条分支。
///
/// `expect_remote` 是用户**在弹窗里看到的那个远端 hash**。远端在确认之后又被别人改过
/// 的话，lease 不匹配，git 直接拒绝 —— 这是保护，不是故障，前端回 `LEASE_OUTDATED`。
///
/// **绝不用裸 force（不带 lease 的那种）**：它会无条件覆盖，等于把「刚看到的远端版本」
/// 这个前提悄悄丢掉，而用户点确认时唯一依赖的就是它。
///
/// `push_sha = Some(sha)` 时推的是那个提交而不是当前分支（「恢复到旧值」复用这条路径）。
/// 推之前先 `rev-parse --verify <sha>^{commit}`：对象被 gc 掉之后 `push <sha>:...`
/// 只会回一句 `error: src refspec … does not match any`，用户看不出是「旧值没了」。
pub fn force_push_with(
    repo: &str,
    expect_remote: &str,
    target_branch: &str,
    push_sha: Option<&str>,
    on_tick: Option<TickFn>,
) -> Result<SyncOutcome, AppError> {
    let dir = repo_dir(repo)?;
    let remote_list = remotes(&dir);
    let branch = current_branch(&dir).ok_or_else(detached_error)?;
    /*
     * 推到**上游所在的** remote，而不是 `pick_remote` 随便挑的那个：上游可能在
     * `fork/main` 上，把 `main` 推到 `origin` 等于往另一个仓库推。
     */
    let remote = upstream_of(&dir, &branch)
        .and_then(|up| split_upstream(&remote_list, &up).map(|(name, _)| name))
        .or_else(|| pick_remote(&remote_list))
        .ok_or_else(no_remote_error)?;

    let expect = expect_remote.trim();
    if expect.is_empty() {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "没有远端快照，无法安全强推：先点一次「拉取」或「获取更新」",
        ));
    }
    let target = target_branch.trim();
    if target.is_empty() {
        // 不猜：拿本地分支名顶替正是「覆盖错分支」的来源，宁可拒一次
        return Err(AppError::new(
            ErrCode::GitFailed,
            "没有目标分支信息，无法安全强推：重新打开一次「强制推送」",
        ));
    }

    let source = match push_sha.map(str::trim).filter(|value| !value.is_empty()) {
        Some(sha) => {
            let spec = format!("{sha}^{{commit}}");
            let verified = GitRunner::run(&dir, &["rev-parse", "--verify", spec.as_str()], None, LOCAL_TIMEOUT)
                .ok()
                .filter(|out| out.ok() && !out.text().is_empty());
            if verified.is_none() {
                return Err(AppError::new(
                    ErrCode::GitFailed,
                    format!("{sha} 已被清理，无法恢复"),
                ));
            }
            sha.to_string()
        }
        None => branch.clone(),
    };

    let ahead = count_range(&dir, &format!("{expect}..{source}")).unwrap_or(0);
    /*
     * lease 的键与 refspec 的右值都是**远端**那条分支（`dev`），不是本地这条（`main`）。
     * 这一处曾经写的是 `branch`，于是「本地 main 关联到 origin/dev」的仓库点强推会把
     * `origin/main` 覆盖掉 —— QA 用真 git 复现过，不是推测。
     */
    let lease_ref = format!("refs/heads/{target}");
    let destination = format!("refs/heads/{target}");
    let lease = format!("--force-with-lease={lease_ref}:{expect}");
    let refspec = format!("{source}:{destination}");

    let out = run_push(
        &dir,
        &["push", lease.as_str(), remote.as_str(), refspec.as_str()],
        on_tick,
    )?;
    if !out.ok() {
        return Err(crate::tag::push_failure(&dir, remote.as_str(), &out));
    }

    Ok(SyncOutcome {
        kind: "forcePush".to_string(),
        updated_count: 1,
        commit_count: ahead,
        message: format!("已用本地覆盖 {remote}/{target}"),
        upstream_created: false,
        rewritten_refs: vec![format!("{remote}/{target}")],
    })
}

/* ---------------------------------- 测试 ---------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    /// 跑一条 git 命令，失败就让用例炸掉（夹具建不起来时不该继续）。
    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// 一个「本地仓库 + 裸远端」的最小夹具。
    struct Fixture {
        /// 持有 tempdir，drop 时一起清掉（**不能只存 PathBuf**，否则目录当场消失）
        _remote: tempfile::TempDir,
        _work: tempfile::TempDir,
        work: PathBuf,
        bare: PathBuf,
    }

    impl Fixture {
        /// 建好 bare 远端、本地仓库、一个提交，并把 `origin` 指过去（**不推**）。
        fn new() -> Self {
            let remote_dir = tempfile::tempdir().expect("tempdir");
            let bare = remote_dir.path().join("remote.git");
            // `-b main` 不能省：裸仓库默认 HEAD 指 `master`，只推 `main` 上去之后
            // `git clone` 会回「remote HEAD refers to nonexistent ref」并且**不检出任何分支**，
            // 后面所有 `push origin main` 就都成了「src refspec main does not match any」。
            git(
                remote_dir.path(),
                &["init", "-q", "--bare", "-b", "main", bare.to_str().expect("utf8")],
            );
            let work_dir = tempfile::tempdir().expect("tempdir");
            let work = work_dir.path().to_path_buf();
            git(&work, &["init", "-q", "-b", "main"]);
            git(&work, &["config", "user.email", "t@example.com"]);
            git(&work, &["config", "user.name", "t"]);
            std::fs::write(work.join("a.txt"), "one").expect("write");
            git(&work, &["add", "."]);
            git(&work, &["commit", "-q", "-m", "first"]);
            git(&work, &["remote", "add", "origin", bare.to_str().expect("utf8")]);
            Self {
                _remote: remote_dir,
                _work: work_dir,
                work,
                bare,
            }
        }

        fn path(&self) -> String {
            self.work.to_string_lossy().to_string()
        }

        /// 再补一个提交。
        fn commit(&self, text: &str, message: &str) {
            std::fs::write(self.work.join("a.txt"), text).expect("write");
            git(&self.work, &["add", "."]);
            git(&self.work, &["commit", "-q", "-m", message]);
        }

        fn head(&self) -> String {
            git(&self.work, &["rev-parse", "HEAD"])
        }

        fn remote_head(&self) -> String {
            git(&self.work, &["rev-parse", "refs/remotes/origin/main"])
        }
    }

    /// 判定树第 1 支：远端还没有这条分支、也没有关联 → `newBranch`。
    #[test]
    fn state_new_branch_when_remote_ref_missing() {
        let fx = Fixture::new();
        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "newBranch");
        assert_eq!(ctx.branch, "main");
        assert_eq!(ctx.remote, "origin");
        assert!(ctx.has_remote);
        assert!(!ctx.detached);
        assert!(!ctx.upstream_configured, "从没推过就不该有关联配置");
        assert_eq!(ctx.remote_head, "");
        assert_eq!(ctx.ahead, 1, "远端什么都没有，本地那 1 个提交就是待推送");
        assert!(ctx.rewrite.is_none(), "远端 ref 还没有 reflog");
    }

    /// 判定树第 2 支：远端 ref 没了但配置还在 → `upstreamDeleted`（下一步是重建，不是建关联）。
    #[test]
    fn state_upstream_deleted_when_config_kept() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        // 模拟「远端那条分支被删了」：配置留着，远端跟踪引用没了
        git(&fx.work, &["update-ref", "-d", "refs/remotes/origin/main"]);
        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "upstreamDeleted");
        assert!(ctx.upstream_configured, "branch.main.* 还在");
        assert_eq!(ctx.remote_head, "");
    }

    /// 判定树第 3 支：远端 ref 在、两边同一个提交、没有关联配置 → `needsLink`（只缺关联）。
    ///
    /// 这一条最容易做错：以前用「有没有 upstream」判断，会把这种情况说成「还没推送过」，
    /// 于是用户点一下「发布分支」，git 却只回「Everything up-to-date」—— 他要的关联
    /// 一次都没建立。
    #[test]
    fn state_needs_link_when_same_commit_without_upstream() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "origin", "main"]); // 推了，但**不 -u**
        git(&fx.work, &["fetch", "-q", "origin"]);
        assert!(!upstream_configured(&fx.work, "main"), "夹具前提：没有关联配置");
        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "needsLink");
        assert_eq!(ctx.local_head, ctx.remote_head);
        assert_eq!(ctx.ahead, 0);
        assert_eq!(ctx.behind, 0);
        assert_eq!(ctx.upstream, "origin/main", "没关联时上游退回 remote/branch");
    }

    /// 判定树第 4 支（有配置一侧）：本地领先 → `ahead`，两边都干净 → `synced`。
    #[test]
    fn state_ahead_then_synced_when_upstream_configured() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let synced = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(synced.state, "synced");
        assert_eq!(synced.ahead, 0);
        assert_eq!(synced.behind, 0);
        assert_eq!(synced.upstream, "origin/main");

        fx.commit("two", "second");
        let ahead = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ahead.state, "ahead");
        assert_eq!(ahead.ahead, 1);
        assert_eq!(ahead.behind, 0);
    }

    /// 判定树第 4 支（都是双非零）：分叉 → `diverged`。
    #[test]
    fn state_diverged_when_both_sides_moved() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        // 远端往前一格（用另一个克隆推上去，模拟同事）
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        std::fs::write(other.path().join("b.txt"), "other").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "other"]);
        git(other.path(), &["push", "-q", "origin", "main"]);
        // 本地也往前一格
        fx.commit("two", "local");
        git(&fx.work, &["fetch", "-q", "origin"]);

        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "diverged");
        assert_eq!(ctx.ahead, 1);
        assert_eq!(ctx.behind, 1);
    }

    /// `set_upstream` 幂等：第二次不该再跑任何写命令，也不该报错。
    ///
    /// 断言的是**结果契约**（`upstream_created` 从 true 变 false），不是内部有没有
    /// 调 git —— 后者换个实现方式就会红，而幂等这件事本身与实现无关。
    #[test]
    fn set_upstream_is_idempotent() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "origin", "main"]); // 有远端分支、无关联
        let first = set_upstream_with(&fx.path(), None, None).expect("第一次关联应成功");
        assert!(first.upstream_created);
        assert_eq!(first.message, "已关联到 origin/main");
        assert_eq!(upstream_of(&fx.work, "main").as_deref(), Some("origin/main"));

        let second = set_upstream_with(&fx.path(), None, None).expect("第二次关联不该失败");
        assert!(!second.upstream_created, "已经是这个上游了，不该再建一次");
        assert_eq!(second.message, "已经关联到 origin/main");
        assert_eq!(context(&fx.path()).expect("上下文").state, "synced");
    }

    /// 「上游已失效」的现场：本地 `master` 还配着 `origin/master`，远端却只剩 `main`。
    ///
    /// 用户要的是**改投到远端现有的那条**（`git branch --set-upstream-to=origin/main master`），
    /// 不是把旧名字推回远端。两条断言盯住这件事：
    /// 1. 关联真的改了（`master` 的 upstream 变成 `origin/main`）；
    /// 2. **一个提交都没推** —— 远端的 ref 集合与调用前一模一样（不含 `master`）。
    ///
    /// `PullBlockedModal` 的「关联到 origin/main」就是拿这条路径实现的，前端只负责把
    /// `branch` / `upstream` 两个参数传对。
    #[test]
    fn set_upstream_retargets_to_existing_remote_branch_without_pushing() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "origin", "main"]);
        /*
         * 造出「配着、但远端已经没有」的局面：本地改名成 master，再把它的 merge
         * 指回 refs/heads/master —— 与用户仓库里那句
         * `branch.master.merge = refs/heads/master`（而远端早改成 main）同形。
         * `git branch -m` 会把 `branch.<name>.*` 一起搬过去，所以两行都得显式覆盖。
         */
        git(&fx.work, &["branch", "-m", "main", "master"]);
        git(&fx.work, &["config", "branch.master.remote", "origin"]);
        git(&fx.work, &["config", "branch.master.merge", "refs/heads/master"]);
        let before = git(&fx.work, &["ls-remote", "--heads", "origin"]);

        let outcome =
            set_upstream_with(&fx.path(), Some("master"), Some("origin/main")).expect("关联应成功");
        assert_eq!(outcome.message, "已关联到 origin/main");
        assert_eq!(upstream_of(&fx.work, "master").as_deref(), Some("origin/main"));
        assert_eq!(
            git(&fx.work, &["ls-remote", "--heads", "origin"]),
            before,
            "改投现有分支是纯改 config：远端的 ref 一条都不该多"
        );
    }

    /// 多 remote：失效的上游在 `fork` 上（**不是** `origin`）→「重新建立」必须往 `fork` 推。
    ///
    /// 原先这里 `remote` 一律取 `pick_remote`（永远优先 `origin`），于是
    /// `upstream(fork/master) != origin/master` → 落 `NO_UPSTREAM`、一次 `push -u` 都不发；
    /// 更坏的是那句报错还叫用户去「获取更新」，而 `fork` 上确实没有 `master`，fetch 救不回来。
    ///
    /// 三条断言把口径钉住：真的推到 `fork`（成功 + 分支出现）、`origin` 一条 ref 都没多
    /// （宁可什么都不做，也不能把分支误推到用户没指定的那个远端）、关联落在 `fork/master`。
    #[test]
    fn set_upstream_recreates_branch_on_the_upstream_remote_not_the_preferred_one() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "origin", "main"]);

        // 第二个远端 `fork`：另一只裸仓库，同样只有 `main`
        let fork_dir = tempfile::tempdir().expect("tempdir");
        let fork_bare = fork_dir.path().join("fork.git");
        git(
            fork_dir.path(),
            &["init", "-q", "--bare", "-b", "main", fork_bare.to_str().expect("utf8")],
        );
        git(
            &fx.work,
            &["remote", "add", "fork", fork_bare.to_str().expect("utf8")],
        );
        git(&fx.work, &["push", "-q", "fork", "main"]);

        /*
         * 造出「上游配着、但那条分支在 fork 上已经没了」：本地改名成 master，再把两行
         * config 指到 `fork` + `refs/heads/master`（`git branch -m` 会把 origin 的配置
         * 一起搬过来，所以必须显式覆盖）。
         */
        git(&fx.work, &["branch", "-m", "main", "master"]);
        git(&fx.work, &["config", "branch.master.remote", "fork"]);
        git(&fx.work, &["config", "branch.master.merge", "refs/heads/master"]);
        let origin_before = git(&fx.work, &["ls-remote", "--heads", "origin"]);
        let fork_before = git(&fx.work, &["ls-remote", "--heads", "fork"]);
        assert!(!fork_before.contains("refs/heads/master"), "夹具前提：fork 上没有 master");

        let outcome = set_upstream_with(&fx.path(), Some("master"), Some("fork/master"))
            .expect("重新建立要往 fork 推，不该报 NO_UPSTREAM");
        assert_eq!(outcome.message, "已发布并关联到 fork/master");
        assert_eq!(upstream_of(&fx.work, "master").as_deref(), Some("fork/master"));
        assert!(
            git(&fx.work, &["ls-remote", "--heads", "fork"]).contains("refs/heads/master"),
            "分支要出现在 fork 上"
        );
        assert_eq!(
            git(&fx.work, &["ls-remote", "--heads", "origin"]),
            origin_before,
            "origin 一条 ref 都不该多：remote 得跟着 upstream 走，不是跟着 pick_remote 的偏好走"
        );
    }

    /// 目标上游在**本地**没有对应引用（远端没这条分支，或者还没取回来）→ 报 `NO_UPSTREAM`。
    ///
    /// 文案必须把两种成因都说出来：只写「远端还没有」会让「上游已失效」现场里的用户
    /// 以为是自己选错了分支，而真正缺的往往只是一次「获取更新」。
    #[test]
    fn set_upstream_reports_missing_remote_ref_with_both_causes() {
        let fx = Fixture::new();
        // `-u` 是必需的：没有它这条分支根本没有关联，「失败不该动原来的关联」就无从验起
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let err = set_upstream_with(&fx.path(), Some("main"), Some("origin/feat"))
            .expect_err("本地没有 origin/feat 这条远端引用，关联必然失败");
        assert_eq!(err.code, ErrCode::NoUpstream);
        assert!(
            err.message.contains("获取更新"),
            "文案要给出可执行的下一步（现在缺的常常只是一次获取）：{}",
            err.message
        );
        assert_eq!(
            upstream_of(&fx.work, "main").as_deref(),
            Some("origin/main"),
            "失败不该动到原来的关联"
        );
    }

    /// lease 过期必须映射到 `LEASE_OUTDATED`，**不能**落进 `NON_FAST_FORWARD`。
    ///
    /// 两个码都带 `[rejected]`，判反了前端会弹 R-7 的「先拉取」，而用户此刻
    /// 要做的正好相反（是他在覆盖远端，不是别人覆盖他）。
    #[test]
    fn stale_lease_maps_to_lease_outdated() {
        let stderr = " ! [rejected]        main -> main (stale info)\n\
                      error: failed to push some refs to 'D:/tmp/remote.git'";
        let err = crate::error::failed_command("push", stderr);
        assert_eq!(err.code, ErrCode::LeaseOutdated);
        assert_eq!(
            serde_json::to_value(&err).expect("serialize")["code"],
            "LEASE_OUTDATED"
        );
        // 普通的 non-fast-forward 不能被抢走
        let plain = crate::error::failed_command(
            "push",
            " ! [rejected]        main -> main (non-fast-forward)",
        );
        assert_eq!(plain.code, ErrCode::NonFastForward);
    }

    /// 真的跑一次：远端在确认之后被改过 → 拒绝，且**远端没有被覆盖**。
    ///
    /// 这条用真 git 而不是假的 stderr，因为要证明的是「lease 真的在保护」：
    /// 只测分类函数的话，命令里漏掉 `--force-with-lease` 也照样绿。
    #[test]
    fn force_push_rejects_when_remote_moved_after_confirm() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        // 用户在弹窗里看到的远端值
        let confirmed = fx.remote_head();
        // 本地改一格
        fx.commit("two", "local");

        // 确认之后，远端被别人改了一格
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        std::fs::write(other.path().join("c.txt"), "other").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "other"]);
        git(other.path(), &["push", "-q", "origin", "main"]);
        let remote_before = git(&fx.bare, &["rev-parse", "refs/heads/main"]);

        let err = force_push_with(&fx.path(), &confirmed, "main", None, None).expect_err("lease 应拒绝");
        assert_eq!(err.code, ErrCode::LeaseOutdated, "{}", err.message);
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            remote_before,
            "被拒绝时远端一个字节都不能动"
        );
    }

    /// `expect_remote` 为空 → 直接拒，且**不跑 push**（远端保持原样）。
    ///
    /// 这是「没有远端快照就不许强推」那条规则的落地：拿空字符串当 lease 值，
    /// git 会理解成「要求远端是这个 ref 为空」，报错文案完全对不上用户做了什么。
    #[test]
    fn force_push_rejects_empty_expect_remote() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        fx.commit("two", "local");
        let before = git(&fx.bare, &["rev-parse", "refs/heads/main"]);

        for blank in ["", "   "] {
            let err = force_push_with(&fx.path(), blank, "main", None, None).expect_err("空快照应被拒");
            assert_eq!(err.code, ErrCode::GitFailed);
            assert!(err.message.contains("没有远端快照"), "{}", err.message);
        }
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            before,
            "被拒绝时不该有任何推送发生"
        );
    }

    /// 「恢复到旧值」：`push_sha` 指向的提交被清理掉时必须明确说「已被清理」。
    #[test]
    fn force_push_reports_pruned_sha() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        let ghost = "0123456789abcdef0123456789abcdef01234567";
        let err = force_push_with(&fx.path(), &plan.remote_head, &plan.target_branch, Some(ghost), None)
            .expect_err("不存在的提交应被拒");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert_eq!(err.message, format!("{ghost} 已被清理，无法恢复"));
    }

    /// `prepare_force_push`：远端是本地祖先 → `fast_forward`，前端据此禁用主按钮。
    #[test]
    fn prepare_marks_fast_forward_and_counts_lost() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let synced = prepare_force_push(&fx.path()).expect("计划应成功");
        assert!(synced.fast_forward, "同步状态下普通推送就够了");
        assert_eq!(synced.lost_commits, 0);
        assert_eq!(synced.lease_ref, "refs/heads/main");
        assert_eq!(synced.upstream, "origin/main");
        assert_eq!(synced.local_head, synced.remote_head);

        // 远端领先（别人推了一格）：不是快进，且会丢掉远端那 1 个提交
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        std::fs::write(other.path().join("c.txt"), "other").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "other"]);
        git(other.path(), &["push", "-q", "origin", "main"]);

        let behind = prepare_force_push(&fx.path()).expect("计划应成功");
        assert!(!behind.fast_forward);
        assert_eq!(behind.lost_commits, 1);
        assert_eq!(behind.ahead_commits, 0);
        // 本地没动过，所以「本地 head」仍是原来那个；远端 head 已经被 fetch 刷新成对方那格
        assert_eq!(behind.local_head, fx.head());
        assert_ne!(behind.remote_head, behind.local_head);
    }

    /// 三种「问不出问题」的局面都必须降级成 `Ok`，绝不抛错。
    #[test]
    fn context_degrades_without_remote_and_on_detached() {
        // ① 无 remote
        let plain = tempfile::tempdir().expect("tempdir");
        git(plain.path(), &["init", "-q", "-b", "main"]);
        git(plain.path(), &["config", "user.email", "t@example.com"]);
        git(plain.path(), &["config", "user.name", "t"]);
        std::fs::write(plain.path().join("a.txt"), "one").expect("write");
        git(plain.path(), &["add", "."]);
        git(plain.path(), &["commit", "-q", "-m", "first"]);
        let path = plain.path().to_string_lossy().to_string();
        let no_remote = context(&path).expect("无 remote 也必须返回 Ok");
        assert_eq!(no_remote.state, "noRemote");
        assert!(!no_remote.has_remote);
        assert_eq!(no_remote.branch, "main");
        assert!(!no_remote.local_head.is_empty(), "本地 head 照样要能读出来");

        // ② detached HEAD
        let fx = Fixture::new();
        let head = fx.head();
        git(&fx.work, &["checkout", "-q", "--detach", &head]);
        let detached = context(&fx.path()).expect("detached 也必须返回 Ok");
        assert_eq!(detached.state, "detached");
        assert!(detached.detached);
        assert_eq!(detached.branch, "");

        // ③ 空仓库（连 HEAD 都没有）
        let empty = tempfile::tempdir().expect("tempdir");
        git(empty.path(), &["init", "-q", "-b", "main"]);
        let empty_path = empty.path().to_string_lossy().to_string();
        let void = context(&empty_path).expect("空仓库也必须返回 Ok");
        assert_eq!(void.state, "noRemote");
        assert_eq!(void.local_head, "");
    }

    /// 强推成功之后：远端被覆盖，且 reflog 把它记成 `update by push`
    /// —— 前端那条「强推过」的提示完全靠它。
    #[test]
    fn force_push_overwrites_remote_and_marks_reflog() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        fx.commit("two", "local");

        let outcome = force_push_with(&fx.path(), &plan.remote_head, &plan.target_branch, None, None)
            .expect("强推应成功");
        assert_eq!(outcome.kind, "forcePush");
        assert_eq!(outcome.commit_count, 1);

        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            fx.head(),
            "远端应被覆盖成本地 head"
        );
        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "synced");
        let rewrite = ctx.rewrite.expect("远端 reflog 应能读到");
        assert_eq!(rewrite.source, "push");
        assert_eq!(rewrite.from, plan.remote_head, "被覆盖前的远端值");
        assert_eq!(rewrite.to, fx.head());
    }

    /* ================== QA 独立补测（v0.3.18 复审，2026-11） ================== */
    /*
     * 下面这批用例是 QA 在**不信原有用例结论**的前提下重新推导出来的，只补两类缺口：
     * 1. lease 的**期望值绑定**：原有用例证明不了「命令里带了 `:<expect>`」——
     *    它会按「跟踪 ref 恰好也是旧值」这条路径绿掉（详见第一条用例的注释）；
     * 2. 判定树里原先没有用例的两行：`behind`、以及「缺配置 + sha 不等」。
     */

    /// 从**另一个克隆**往远端推一格，模拟「同事推了」；返回远端新的 head。
    fn push_from_elsewhere(fx: &Fixture, file: &str) -> String {
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        std::fs::write(other.path().join(file), "other\n").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "other"]);
        git(other.path(), &["push", "-q", "origin", "main"]);
        git(&fx.bare, &["rev-parse", "refs/heads/main"])
    }

    /// **lease 必须绑定到调用方给的 `expect`，而不是本地的远端跟踪 ref。**
    ///
    /// 这条是「命令行里真的带了 `:<expect>`」的唯一判据，也是唯一能区分下面三种实现的用例：
    ///
    /// | 实现 | 本用例的结果 |
    /// |---|---|
    /// | `--force-with-lease=<ref>:<expect>` | 拒绝，`LEASE_OUTDATED`，远端不动（期望） |
    /// | 裸 `--force-with-lease`（拿跟踪 ref 当期望） | **放行**，远端被覆盖 |
    /// | 裸 `--force` | **放行**，远端被覆盖 |
    ///
    /// 关键在于先 `fetch`：把跟踪 ref 刷成远端当前值 B 之后，「跟踪 ref == 远端」，
    /// 任何依赖跟踪 ref 的 lease 都会通过 —— 只有真的钉住 `expect=A` 才会被拒。
    /// （原有那条 `force_push_rejects_when_remote_moved_after_confirm` 没有 fetch，
    /// 跟踪 ref 还是旧值 A，所以裸 lease 也能绿，证明不了 expect 被用上。）
    #[test]
    fn lease_is_bound_to_expect_not_to_the_tracking_ref() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let confirmed = fx.remote_head(); // A：用户在弹窗里看到的那个值
        fx.commit("two", "local");
        let remote_b = push_from_elsewhere(&fx, "c.txt");

        // 关键前提：fetch 之后「跟踪 ref == 远端 B」
        git(&fx.work, &["fetch", "-q", "origin"]);
        assert_eq!(fx.remote_head(), remote_b, "夹具前提：跟踪 ref 已追上远端 B");
        assert_ne!(confirmed, remote_b, "夹具前提：远端确实变了");

        let err = force_push_with(&fx.path(), &confirmed, "main", None, None)
            .expect_err("expect 与远端不符必须被拒，否则说明 lease 没用上 expect");
        assert_eq!(err.code, ErrCode::LeaseOutdated, "{}", err.message);
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            remote_b,
            "被拒时远端必须还是别人的 B，一个字节都不能动"
        );
    }

    /// 期望值是一个长度合法、但远端从来没有过的 sha → 同样必须拒绝。
    ///
    /// 与上一条互补：不依赖「远端被改过」这个剧本，只验证 `expect` 参与比较。
    #[test]
    fn lease_rejects_unknown_expect_sha() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        fx.commit("two", "local");
        let before = git(&fx.bare, &["rev-parse", "refs/heads/main"]);

        let ghost = "1234567890abcdef1234567890abcdef12345678";
        let err = force_push_with(&fx.path(), ghost, "main", None, None).expect_err("未知快照应被拒");
        assert_eq!(err.code, ErrCode::LeaseOutdated, "{}", err.message);
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            before,
            "被拒时远端不许动"
        );
    }

    /// 判定树缺的那一行：**有配置、远端领先** → `behind`。
    #[test]
    fn state_behind_when_remote_has_new_commits() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        push_from_elsewhere(&fx, "c.txt");
        git(&fx.work, &["fetch", "-q", "origin"]);

        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.state, "behind");
        assert_eq!(ctx.ahead, 0);
        assert_eq!(ctx.behind, 1);
        assert_eq!(ctx.upstream, "origin/main");
    }

    /// **缺配置 + 两边 sha 不等 → 绝不能判 `needsLink`。**
    ///
    /// 这是「把缺配置误判成发布分支」那个修复的反面陷阱：`needsLink` 的唯一条件是
    /// 「同一个提交，只缺两行 config」。判错的后果是用户点「关联远端」、关联成功，
    /// 然后立刻看到「领先 1」—— 他要的其实是一次普通推送。
    #[test]
    fn state_ahead_without_config_is_not_needs_link() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "origin", "main"]); // 推了，但**不 -u**
        fx.commit("two", "local");
        git(&fx.work, &["fetch", "-q", "origin"]);
        assert!(!upstream_configured(&fx.work, "main"), "夹具前提：没有关联配置");

        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_ne!(ctx.local_head, ctx.remote_head, "夹具前提：两边 sha 不等");
        assert_ne!(ctx.state, "needsLink", "sha 不等却判成「只缺关联」");
        assert_eq!(ctx.state, "ahead");
        assert_eq!(ctx.ahead, 1);
        assert_eq!(ctx.behind, 0);
    }

    /// **两个 remote（`origin` + `fork`）时，`context()` 必须跟着上游走。**
    ///
    /// 本地 `main` 跟踪 `fork/main`、领先 2 个：上游是 `fork/main`，所以远端跟踪 ref 是
    /// `refs/remotes/fork/main`。此前这里用 `pick_remote`（偏好 origin）+ 本地分支名去查
    /// `refs/remotes/origin/main` —— 查不到 → 判成 `upstreamDeleted`：
    /// 按钮写「发布分支」（真实动作只是普通 push 到 fork），「强制推送」也被
    /// `FORCE_PUSH_BLOCKED_STATES` 里的 `upstreamDeleted` 一起禁掉。
    /// 而 `prepare_force_push` 走的是上游所在的 remote，两处判据不一致。
    #[test]
    fn context_follows_upstream_remote_when_several_remotes_exist() {
        let fx = Fixture::new(); // 已有一个 origin

        // 再造一个 fork（裸仓库 + 把当前分支推上去），并让本地跟踪 fork/main
        let fork_dir = tempfile::tempdir().expect("tempdir");
        let fork = fork_dir.path().join("fork.git");
        git(
            fork_dir.path(),
            &["init", "-q", "--bare", "-b", "main", fork.to_str().expect("utf8")],
        );
        git(&fx.work, &["remote", "add", "fork", fork.to_str().expect("utf8")]);
        git(&fx.work, &["push", "-q", "-u", "fork", "main"]);
        assert_eq!(upstream_of(&fx.work, "main").as_deref(), Some("fork/main"));

        // 本地再走两个提交（fork 的跟踪 ref 不刷新，所以这里先 fetch 保持真实）
        fx.commit("two", "local two");
        fx.commit("three", "local three");
        git(&fx.work, &["fetch", "-q", "fork"]);

        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.upstream, "fork/main");
        assert_eq!(ctx.remote, "fork", "remote 必须是上游所在的那个，不是 pick_remote 的偏好");
        assert_eq!(ctx.target_branch, "main");
        assert_eq!(ctx.state, "ahead", "跟 fork/main 比是领先，不是「远端分支被删了」");
        assert_ne!(ctx.state, "upstreamDeleted");
        assert_eq!(ctx.ahead, 2);
        assert_eq!(ctx.behind, 0);
        assert!(!ctx.remote_head.is_empty(), "远端跟踪 ref 必须能解析到");

        // 强推那侧也得是同一个答案，否则同一个仓库会给出两套说法
        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        assert_eq!(plan.remote, "fork");
        assert_eq!(plan.upstream, "fork/main");
        assert_eq!(plan.lease_ref, "refs/heads/main");
    }

    /// **本地 `main` 关联到 `origin/dev` 时，强推覆盖的是 `dev`，不是 `main`。**
    ///
    /// 这是「目标 ref 取本地分支名」那个 bug 的回归用例。QA 用真 git 复现的现场：
    /// 本地 `main` 与 `origin/dev` 建立关联之后点强推，命令里的 refspec 与 lease 键都写成
    /// 了 `refs/heads/main` —— 于是 `origin/main` 被本地的 `main` 覆盖掉，而用户以为自己
    /// 在覆盖 `dev`。远端两条分支都在，所以一条断言「dev 变了」、一条断言「main 没动」，
    /// 缺一条都测不出这个错。
    #[test]
    fn force_push_targets_upstream_branch_not_local_name() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);

        // 远端再造一条 dev（另一个克隆推上去，模拟同事的分支）
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        git(other.path(), &["checkout", "-q", "-b", "dev"]);
        std::fs::write(other.path().join("dev.txt"), "dev").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "dev only"]);
        git(other.path(), &["push", "-q", "origin", "dev"]);

        // 本地 main 关联到 origin/dev —— 关键前提
        git(&fx.work, &["fetch", "-q", "origin"]);
        git(&fx.work, &["branch", "--set-upstream-to=origin/dev", "main"]);
        assert_eq!(upstream_of(&fx.work, "main").as_deref(), Some("origin/dev"));

        let remote_main_before = git(&fx.bare, &["rev-parse", "refs/heads/main"]);
        let remote_dev_before = git(&fx.bare, &["rev-parse", "refs/heads/dev"]);
        assert_ne!(remote_main_before, remote_dev_before, "夹具前提：远端两条分支不同");

        // 上下文里也要给出远端分支名：状态栏「恢复到 <sha>」那条没有 plan 可依
        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.upstream, "origin/dev");
        assert_eq!(ctx.target_branch, "dev", "上下文的目标分支必须是远端那条");

        fx.commit("two", "local two");
        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        assert_eq!(plan.upstream, "origin/dev");
        assert_eq!(plan.target_branch, "dev", "计划的目标分支必须是远端那条");
        assert_eq!(plan.lease_ref, "refs/heads/dev", "lease 的键必须指向 dev");
        assert_eq!(plan.remote_head, remote_dev_before, "远端快照取的是 dev");

        force_push_with(&fx.path(), &plan.remote_head, &plan.target_branch, None, None)
            .expect("强推应成功");

        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/dev"]),
            fx.head(),
            "dev 应被本地的 head 覆盖"
        );
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            remote_main_before,
            "main 一个字节都不能动：用户要覆盖的是 dev"
        );
    }

    /// 目标分支为空 → 拒绝，且**不猜**（拿本地分支名顶替正是覆盖错分支的来源）。
    #[test]
    fn force_push_rejects_empty_target_branch() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        fx.commit("two", "local");
        let before = git(&fx.bare, &["rev-parse", "refs/heads/main"]);

        for blank in ["", "   "] {
            let err = force_push_with(&fx.path(), &fx.remote_head(), blank, None, None)
                .expect_err("空目标分支应被拒");
            assert_eq!(err.code, ErrCode::GitFailed);
            assert!(err.message.contains("没有目标分支信息"), "{}", err.message);
        }
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            before,
            "被拒绝时不该有任何推送发生"
        );
    }

    /// 「恢复到旧值」（`push_sha`）端到端：推上去的是那个旧提交，lease 仍钉在当前远端值。
    ///
    /// 这条路状态栏那条「恢复到 &lt;sha&gt;」在用。refspec 变成 `<sha>:refs/heads/<b>`，
    /// 是个**非快进**替换 —— 只有 lease 匹配（等价于 force）时才推得上去。
    #[test]
    fn force_push_restores_an_old_commit() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);
        let first = fx.head();
        fx.commit("two", "local");
        let second = fx.head();

        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        force_push_with(&fx.path(), &plan.remote_head, &plan.target_branch, None, None)
            .expect("强推应成功");
        assert_eq!(git(&fx.bare, &["rev-parse", "refs/heads/main"]), second);

        // 现在远端是 second，first 已经「丢掉」了：恢复到 first
        let plan2 = prepare_force_push(&fx.path()).expect("计划应成功");
        assert_eq!(plan2.remote_head, second, "计划里的远端值应是刚推上去的 second");
        let restored = force_push_with(&fx.path(), &plan2.remote_head, &plan2.target_branch, Some(&first), None)
            .expect("lease 匹配时恢复旧值应成功");
        assert_eq!(restored.kind, "forcePush");
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            first,
            "远端应回到 first"
        );
    }

    /* ================== QA 复审第二轮（A–F 复跑，2026-11） ================== */
    /*
     * B 的修复要验**两条**失败路径都不再发生，工程师那条用例只盖住了其中一条：
     * - 异 sha（`refs/heads/main` 与 `dev` 不同）：旧实现的 lease 键指向 main、期望值是 dev
     *   的 sha → 一直 `LEASE_OUTDATED`（假失败，推不动）；
     * - **同 sha（本文件的用例）**：旧实现的 lease 恰好能通过 → 真的把 `origin/main` 覆盖掉。
     * 后者才是最坏分支，也是最难撞上的一条（要先满足「远端两条分支同一提交 + 本地与它们分叉」），
     * 所以必须单独占一条用例。
     */

    /// 远端 `main` 与 `dev` **同一个提交**时，强推覆盖的是 `dev`，`main` 一个字节都不动。
    ///
    /// 剧本（比「异 sha」更险的那条）：同事推了 `dev` 又把 `main` 快进到同一处，
    /// 本地 `main` 从更早的地方分叉并多一格。此时 `fast_forward == false`（弹窗允许点），
    /// 而旧实现的 lease 键 `refs/heads/main` 与远端 main 的 sha 恰好相等 → 覆盖放行。
    #[test]
    fn force_push_with_equal_remote_branches_still_targets_dev() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);

        // 同事：在 dev 上推一格，再把 main 快进到同一处（main 与 dev 同 sha）
        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        git(other.path(), &["checkout", "-q", "-b", "dev"]);
        std::fs::write(other.path().join("dev.txt"), "dev\n").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "dev only"]);
        git(other.path(), &["push", "-q", "origin", "dev"]);
        git(other.path(), &["push", "-q", "origin", "dev:main"]);

        let remote_both = git(&fx.bare, &["rev-parse", "refs/heads/dev"]);
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            remote_both,
            "夹具前提：远端 main 与 dev 同一个提交（旧实现的 lease 会因此放行）"
        );

        // 本地从更早的地方分叉：多一格自己提交（与远端那格不是同一条）
        fx.commit("two", "local two");
        git(&fx.work, &["fetch", "-q", "origin"]);
        git(&fx.work, &["branch", "--set-upstream-to=origin/dev", "main"]);

        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        assert_eq!(plan.upstream, "origin/dev");
        assert_eq!(plan.target_branch, "dev");
        assert_eq!(plan.lease_ref, "refs/heads/dev", "lease 的键必须是远端那条 ref");
        assert_eq!(plan.remote_head, remote_both);
        assert!(!plan.fast_forward, "分叉局面：弹窗允许强推，这条路径真的点得下去");
        assert_eq!(plan.lost_commits, 1, "远端 dev 那格会被丢掉");

        force_push_with(&fx.path(), &plan.remote_head, &plan.target_branch, None, None)
            .expect("lease 匹配时就该推成功，不能回 LEASE_OUTDATED");

        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/dev"]),
            fx.head(),
            "dev 应被本地 head 覆盖"
        );
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            remote_both,
            "main 一个字节都不能动 —— 用户要覆盖的是 dev"
        );
    }

    /// 反向对照（witness）：把同一剧本交给**旧实现的键** `refs/heads/main`，
    /// `main` 真的会被覆盖。它证明上面那条用例不是「怎么跑都绿」的空壳。
    ///
    /// 这一条测的是 git 的语义而不是本模块的代码 —— 它存在的唯一理由是给出
    /// 「旧形状确实危险」的可执行证据（评审记录里那句「用真 git 复现过」）。
    #[test]
    fn old_lease_key_would_have_overwritten_main() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);

        let other = tempfile::tempdir().expect("tempdir");
        git(
            other.path(),
            &["clone", "-q", fx.bare.to_str().expect("utf8"), "."],
        );
        git(other.path(), &["config", "user.email", "o@example.com"]);
        git(other.path(), &["config", "user.name", "o"]);
        git(other.path(), &["checkout", "-q", "-b", "dev"]);
        std::fs::write(other.path().join("dev.txt"), "dev\n").expect("write");
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", "dev only"]);
        git(other.path(), &["push", "-q", "origin", "dev"]);
        git(other.path(), &["push", "-q", "origin", "dev:main"]);

        let remote_both = git(&fx.bare, &["rev-parse", "refs/heads/dev"]);
        fx.commit("two", "local two");
        let local_head = fx.head();

        // 旧实现拼的那条命令（lease 键 = 本地分支名）
        let lease = format!("--force-with-lease=refs/heads/main:{remote_both}");
        let refspec = "main:refs/heads/main".to_string();
        let out = Command::new("git")
            .args(["push", lease.as_str(), "origin", refspec.as_str()])
            .current_dir(&fx.work)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "旧形状本应放行（这正是危险所在）：{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/main"]),
            local_head,
            "旧形状真的把 main 覆盖掉了 —— 上面那条用例才有意义"
        );
        assert_eq!(
            git(&fx.bare, &["rev-parse", "refs/heads/dev"]),
            remote_both,
            "而 dev（用户以为在动的分支）原地不动"
        );
    }

    /* ================== QA 复审第三轮（双 remote / context 与 plan 对齐） ================== */
    /*
     * 引擎按 `pick_remote`（偏好 origin）算 `remote` 与远端跟踪 ref，而
     * `prepare_force_push` / `force_push_with` 走的是**上游所在的** remote —— 同一个
     * 仓库会给出两套说法。下面两条一个验「多 remote 跟上游」，一个验「别把单 remote 改坏」。
     */

    /// `origin` + `fork` 两个 remote、本地 `main` 跟踪 `fork/main` 时：
    /// 上下文必须认 `fork`，且与 `prepare_force_push` 完全一致。
    #[test]
    fn context_follows_upstream_remote_when_two_remotes() {
        let fx = Fixture::new();
        // 第二个 bare 当作 fork（origin 留着，但**一个提交都不推**）
        let fork_dir = tempfile::tempdir().expect("tempdir");
        let fork = fork_dir.path().join("fork.git");
        git(
            fork_dir.path(),
            &["init", "-q", "--bare", "-b", "main", fork.to_str().expect("utf8")],
        );
        git(&fx.work, &["remote", "add", "fork", fork.to_str().expect("utf8")]);
        git(&fx.work, &["push", "-q", "-u", "fork", "main"]);
        fx.commit("two", "local two");
        fx.commit("three", "local three");
        assert_eq!(upstream_of(&fx.work, "main").as_deref(), Some("fork/main"));
        let fork_head = git(&fork, &["rev-parse", "refs/heads/main"]);

        let ctx = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ctx.remote, "fork", "remote 必须跟着上游走，不能偏好 origin");
        assert_eq!(ctx.upstream, "fork/main");
        assert_eq!(ctx.state, "ahead", "领先 fork/main 两个提交");
        assert_eq!(ctx.ahead, 2);
        assert_eq!(ctx.behind, 0);
        assert_eq!(ctx.remote_head, fork_head, "远端快照取的是 fork/main");
        assert_eq!(ctx.target_branch, "main");
        assert!(ctx.has_remote);

        // 两处判据必须说同一件事：plan 的 remote / upstream 与上下文一致
        let plan = prepare_force_push(&fx.path()).expect("计划应成功");
        assert_eq!(plan.remote, ctx.remote, "context 与 plan 的 remote 不一致");
        assert_eq!(plan.upstream, ctx.upstream, "context 与 plan 的 upstream 不一致");
        assert_eq!(plan.remote_head, fork_head);
        // 领先但不分叉：远端是本地祖先，`fast_forward` 为真（弹窗会劝「直接推送即可」）
        assert!(plan.fast_forward, "领先两格但没分叉，远端是本地祖先");
    }

    /// 反向：只有一个 `origin` 的普通仓库，`state` / `remote` 不能被上一条改坏。
    #[test]
    fn context_single_remote_still_reports_origin() {
        let fx = Fixture::new();
        git(&fx.work, &["push", "-q", "-u", "origin", "main"]);

        let synced = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(synced.remote, "origin");
        assert_eq!(synced.upstream, "origin/main");
        assert_eq!(synced.state, "synced");
        assert_eq!(synced.ahead, 0);
        assert_eq!(synced.behind, 0);

        fx.commit("two", "local two");
        let ahead = context(&fx.path()).expect("上下文必须返回 Ok");
        assert_eq!(ahead.remote, "origin");
        assert_eq!(ahead.state, "ahead");
        assert_eq!(ahead.ahead, 1);
        assert_eq!(ahead.target_branch, "main");
    }
}
