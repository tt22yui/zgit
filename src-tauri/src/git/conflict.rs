//! 冲突解决（v0.3 增量）：仓库中间状态、冲突文件三段内容、写盘与继续/放弃。
//!
//! 为什么单独一个模块：冲突态的判定（`MERGE_HEAD` / `rebase-merge` / `CHERRY_PICK_HEAD`
//! / `REVERT_HEAD`）、`git ls-files -u` 的 stage 解析、冲突标记的分块，是**四件互相独立
//! 的脏活**；塞进 `ops.rs`（暂存/提交）会把那条本来很直的路径搅浑。
//!
//! 三条硬约束（来自 `docs/archive/03-冲突处理UI.md` 与代码）：
//! 1. **只读命令不上写锁**；写盘 / 标记 / 继续 / 放弃都走 `try_begin_write`（在 `lib.rs`）。
//! 2. **变基时 ours/theirs 与合并相反** —— 这里不做任何"纠正"，原样把 git 的 stage 2/3
//!    交出去，由前端按 `kind` 显示具体指向（纠正会把两边对调，错误会埋进历史）。
//! 3. `mark_unresolved` 必须是 `git checkout -m`，不能用 `restore --staged`。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, ErrCode};
use crate::git_runner::GitRunner;
use crate::models::MergeSide;

/// 本地命令超时（冲突文件读写都不联网）。
const LOCAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 一次操作的进度（变基 / 拣选是多提交的）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpStep {
    pub index: u32,
    pub total: u32,
    /// 当前正在重放/拣选的提交短 hash（取不到时空串）
    pub hash: String,
}

/// 这个操作支持哪些收尾动作。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpSupports {
    pub continue_op: bool,
    pub abort_op: bool,
    pub skip_op: bool,
}

/// 一个冲突文件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    /// 相对仓库根，`/` 分隔
    pub path: String,
    /// `UU` / `AA` / `DU` / `UD` / `AU` / `UA` / `DD`
    pub code: String,
    pub base_exists: bool,
    pub ours_exists: bool,
    pub theirs_exists: bool,
    /// 工作区这份是不是二进制（含 NUL 字节）
    pub binary: bool,
    /// `git ls-files -u` 里已没有该路径 = 已解决（`git add` 过）
    pub resolved: bool,
}

/// 仓库当前的中间状态。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpState {
    /// `idle` / `merging` / `rebasing` / `cherryPicking` / `reverting` / `unmerged`
    ///
    /// `unmerged` = **不是任何多步操作的中途，但索引里还有未合并项**。
    /// 典型来源是 `git stash pop` / `stash apply` 撞车（「贮藏并更新」恢复改动那一步）、
    /// `git merge --squash` 撞车、`git apply --3way` —— 它们只往 index 写 stage 1/2/3，
    /// **不写** `MERGE_HEAD` / `CHERRY_PICK_HEAD` 这类中间态文件，所以 [`op_kind`] 认不出来，
    /// 只能靠 `git ls-files -u` 补判。没有 `--continue / --abort / --skip` 可言：
    /// 收尾就是「把文件都 `git add` 完」，那时索引变干净，这一态自己消失。
    pub kind: String,
    /// 「从哪来」：合并的对方分支 / 变基的源分支
    pub from: String,
    /// 「到哪去」：当前分支 / 变基的目标分支
    pub onto: String,
    /// 合并态：当前分支（ours 侧）的提交信息；其它中间态为 None
    ///
    /// **为什么只有合并态有**：合并的 ours / theirs 是两个**已经存在的分支尖端**，
    /// 各自稳定地指向一条提交，说「这一侧来自 33f3dc7」是有意义的；
    /// 而变基 / 拣选的 ours / theirs 是重放过程中的**临时两方**
    /// （ours = 已经重建到 `onto` 上的那一半，theirs = 正在被重放的那一条），
    /// 没有「一条提交」能代表它们 —— 硬填一个只会把用户指向一条不相关的提交。
    /// 变基期间真正要知道的「第几个提交」由 [`OpState::step`] 给。
    pub ours_tip: Option<MergeSide>,
    /// 合并态：被合并进来的分支（theirs 侧）的提交信息；其它中间态为 None
    ///
    /// 来源是 `.git/MERGE_HEAD`（git 在冲突前写下的那条完整 hash）。
    /// 「为什么只有合并态有」同上。
    pub theirs_tip: Option<MergeSide>,
    pub step: Option<OpStep>,
    pub files: Vec<ConflictFile>,
    pub supports: OpSupports,
    /// 未解决文件数（`files` 里 `resolved == false` 的个数）
    pub unresolved: u32,
}

/// 一个冲突块在结果文本里的位置与两侧内容。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictBlock {
    /// 从 `<<<<<<<` 行首到 `>>>>>>>` 行尾的字节区间（用于按区间替换文本）
    pub start: usize,
    pub end: usize,
    pub ours: Vec<String>,
    pub theirs: Vec<String>,
    pub base: Option<Vec<String>>,
    /// 首行在原文件里的真实行号（1 起）
    pub ours_start: u32,
    pub theirs_start: u32,
}

/// 一个冲突文件的三段内容 + 工作区原文 + 解析出的块。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictVersions {
    pub path: String,
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    /// 工作区当前内容（可能是带标记的，也可能是用户已经改过的）
    pub result: String,
    pub binary: bool,
    pub blocks: Vec<ConflictBlock>,
}

/* ============================== 状态探测 ============================== */

/// 仓库的 git 目录。
///
/// 普通仓库就是 `<repo>/.git`；但 **linked worktree / submodule 的 `.git` 是文件**
/// （内容一行 `gitdir: <另一个路径>`），中间态文件全在那个被指过去的目录里。
/// 不认这一行的话，worktree 里的冲突永远被判成 `idle`（界面上一个冲突文件都不显示）。
fn git_dir(repo: &Path) -> std::path::PathBuf {
    let dot = repo.join(".git");
    if dot.is_dir() {
        return dot;
    }
    let target = std::fs::read_to_string(&dot)
        .ok()
        .and_then(|text| text.lines().next().map(str::to_string))
        .and_then(|line| line.strip_prefix("gitdir:").map(|rest| rest.trim().to_string()))
        .filter(|rest| !rest.is_empty());
    match target {
        Some(raw) => {
            let path = Path::new(&raw);
            // 相对路径按仓库根解析（submodule 常见 `../.git/modules/x`）
            if path.is_absolute() {
                path.to_path_buf()
            } else {
                repo.join(path)
            }
        }
        // `.git` 既不是目录、也读不出 `gitdir:`：保持老行为（后续探测一律找不到 → idle）
        None => dot,
    }
}

fn exists(repo: &Path, rel: &str) -> bool {
    git_dir(repo).join(rel).exists()
}

/// 读一个小文本文件，取不到给空串（这些文件都只有几十字节）。
fn read_trimmed(path: &Path) -> String {
    std::fs::read_to_string(path)
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// 当前分支短名（detached 时给 `HEAD`）。
fn current_branch(repo: &Path) -> String {
    let out = GitRunner::run(repo, &["symbolic-ref", "--short", "HEAD"], None, LOCAL_TIMEOUT);
    match out {
        Ok(o) if o.ok() => o.text().trim().to_string(),
        _ => "HEAD".to_string(),
    }
}

/// 不是任何多步操作的中途，但索引里有未合并项（见 `OpState::kind` 的注释）。
///
/// 常量而不是散落的字面量：前端 `OpKind` 联合类型、`opVerb()` 的映射、以及这里的
/// `supports` 判定必须是同一个词，写错一个字母就会静默退回「没有冲突」。
pub const KIND_UNMERGED: &str = "unmerged";

/// 判定仓库停在哪种**多步操作的中途**。
///
/// 只看 `.git` 下的中间态文件，**看不到 stash 冲突**：`git stash pop` 撞车不写
/// `MERGE_HEAD`（它根本不是一次合并），只留下索引里的未合并项。所以这个函数说
/// `idle` 时并不等于「没有冲突」—— 那是 [`get_op_state`] 补判的事（`ls-files -u`）。
pub fn op_kind(repo: &Path) -> &'static str {
    if exists(repo, "rebase-merge") || exists(repo, "rebase-apply") {
        return "rebasing";
    }
    if exists(repo, "MERGE_HEAD") {
        return "merging";
    }
    if exists(repo, "CHERRY_PICK_HEAD") {
        return "cherryPicking";
    }
    if exists(repo, "REVERT_HEAD") {
        return "reverting";
    }
    "idle"
}

/// 变基 / 拣选在第几个提交（读不到给 None）。
fn op_step(repo: &Path, kind: &str) -> Option<OpStep> {
    match kind {
        "rebasing" => {
            // rebase-merge 用 msgnum/end；rebase-apply 用 next/last
            let dir = if exists(repo, "rebase-merge") { "rebase-merge" } else { "rebase-apply" };
            let index = read_trimmed(&git_dir(repo).join(dir).join(if dir == "rebase-merge" { "msgnum" } else { "next" }));
            let total = read_trimmed(&git_dir(repo).join(dir).join(if dir == "rebase-merge" { "end" } else { "last" }));
            let hash = read_trimmed(&git_dir(repo).join("REBASE_HEAD"));
            let short = if hash.len() >= 7 { hash[..7].to_string() } else { hash };
            Some(OpStep {
                index: index.parse().unwrap_or(1),
                total: total.parse().unwrap_or(1),
                hash: short,
            })
        }
        "cherryPicking" | "reverting" => {
            let total = count_sequencer_todo(repo);
            Some(OpStep { index: 1, total, hash: short_hash(&read_trimmed(&git_dir(repo).join(if kind == "cherryPicking" { "CHERRY_PICK_HEAD" } else { "REVERT_HEAD" }))) })
        }
        _ => None,
    }
}

fn short_hash(full: &str) -> String {
    if full.len() >= 7 { full[..7].to_string() } else { full.to_string() }
}

/// 跑一条只读 git 命令，成功时返回 trim 后的输出；命令失败 / 输出为空一律 `None`。
///
/// 为什么统一成 `Option`：它只服务于 [`side_tip`]，而那里「拿不到」的唯一正确处理
/// 就是整侧不给（见 `side_tip` 的注释），不需要区分是哪种失败。
fn git_line(repo: &Path, args: &[&str]) -> Option<String> {
    let out = GitRunner::run(repo, args, None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    let text = out.text().trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 取某一侧的「来源」信息：短 hash + 作者 + 作者时间。**任一项取不到就整侧 `None`。**
///
/// 为什么不做「缺啥填空串」：前端把 `Some` 当作「这一侧有来源可显示」的信号，
/// 一个 `hash == ""` 的假对象会渲染出 `zzj（本地）  → ` 这种半截来源行，
/// 比诚实地整行不显示更糟（用户会以为作者/时间丢了是 App 的 bug）。
///
/// `rev` 可以是 `HEAD` 这种 ref 名，也可以是 `.git/MERGE_HEAD` 里的完整 hash ——
/// 两种都走 `rev-parse` 取短 hash，保证两侧的缩写口径完全一致（同一个 `--short=7`），
/// 不会出现「ours 7 位、theirs 8 位」这种对不齐。
fn side_tip(repo: &Path, rev: &str) -> Option<MergeSide> {
    let hash = git_line(repo, &["rev-parse", "--short=7", rev])?;
    // `%x00` 而不是空格：作者名里可以有空格（`Jane.Doe` 这种还算好的，
    // `姓 名` 更常见），用空白切会把名字截半；NUL 不可能出现在作者名里。
    let raw = git_line(repo, &["log", "-1", "--format=%an%x00%aI", rev])?;
    let (author, date) = raw.split_once('\0')?;
    if author.is_empty() || date.is_empty() {
        return None;
    }
    Some(MergeSide {
        hash,
        author: author.to_string(),
        date: date.to_string(),
    })
}

/// 合并态两侧的提交信息（ours = 当前分支尖端，theirs = `.git/MERGE_HEAD`）。
///
/// 非合并态一律 `(None, None)` —— 理由见 [`OpState::ours_tip`] 的注释：
/// 变基 / 拣选期间没有「一条稳定的提交」能代表某一侧。
fn merge_tips(repo: &Path, kind: &str) -> (Option<MergeSide>, Option<MergeSide>) {
    if kind != "merging" {
        return (None, None);
    }
    let ours = side_tip(repo, "HEAD");
    // 冲突进行中 HEAD 仍停在合并前的当前分支尖端（合并提交还没产生），
    // 所以 `HEAD` 就是 ours 侧；theirs 侧只能靠 git 写下的 MERGE_HEAD。
    let merge_head = read_trimmed(&git_dir(repo).join("MERGE_HEAD"));
    let theirs = if merge_head.is_empty() {
        None
    } else {
        side_tip(repo, &merge_head)
    };
    (ours, theirs)
}

/// `.git/sequencer/todo` 里还剩几条（读不到给 1，避免显示 0/0）。
fn count_sequencer_todo(repo: &Path) -> u32 {
    let text = std::fs::read_to_string(git_dir(repo).join("sequencer").join("todo")).unwrap_or_default();
    let n = text.lines().filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#')).count();
    if n == 0 { 1 } else { n as u32 }
}

/// 合并 / 变基的「从哪来」。
fn op_from(repo: &Path, kind: &str) -> String {
    match kind {
        "merging" => {
            // MERGE_MSG 首行通常形如 `Merge branch 'feature/x'` 或 `Merge branch 'x' of …`
            let msg = read_trimmed(&git_dir(repo).join("MERGE_MSG"));
            msg.split('\'').nth(1).unwrap_or("").to_string()
        }
        "rebasing" => {
            // rebase-merge/head-name 形如 `refs/heads/feature/x`
            let raw = read_trimmed(&git_dir(repo).join("rebase-merge").join("head-name"));
            raw.strip_prefix("refs/heads/").unwrap_or(&raw).to_string()
        }
        _ => String::new(),
    }
}

/// 变基的「到哪去」：`rebase-merge/onto` 是目标提交，但用户认的是分支名 ——
/// 优先用 `onto_name`（git 2.26+ 会写 `refs/heads/main` 这种可读名）。
fn rebase_onto_name(repo: &Path) -> String {
    let dir = git_dir(repo).join("rebase-merge");
    let named = read_trimmed(&dir.join("onto_name"));
    if !named.is_empty() {
        return named.strip_prefix("refs/heads/").unwrap_or(&named).to_string();
    }
    let onto = read_trimmed(&dir.join("onto"));
    short_hash(&onto)
}

/* ============================== 路径安全 ============================== */

/// 前端传来的 `file_path` 必须是**仓库内的相对路径**。
///
/// 四个入口（读三段内容 / 写结果 / 标记 / 取消标记）都直接 `repo.join(file_path)`
/// 再读写磁盘，`file_path` 又完全来自前端：不挡的话 `../../.ssh/id_rsa` 这类路径
/// 能读、`C:/Windows/x` 能写（`join` 遇到绝对路径会整段替换掉仓库根）。
/// 判定复用预览那一条（`preview::is_safe_relative`），全仓只有一份实现。
fn require_relative(file_path: &str) -> Result<(), AppError> {
    if crate::preview::is_safe_relative(file_path) {
        return Ok(());
    }
    Err(AppError::new(ErrCode::GitFailed, "路径不合法：只能处理仓库内的相对路径")
        .with_detail(file_path.to_string()))
}

/* ============================== 冲突清单 ============================== */

/// 一行的 stage 记录（`git ls-files -u -z`）。
struct UnmergedRecord {
    path: String,
    stages: [bool; 3],
}

/// `git ls-files -u -z`：每个未合并路径最多三条（stage 1/2/3）。
///
/// 为什么不用 `status --porcelain=v2` 的 `u` 记录：那份只给 `UU` 这种两位码，
/// 而这里要的是「哪一侧还存在」（`DU` 与 `UD` 的界面完全不同），stage 位最直接。
fn unmerged(repo: &Path) -> Result<Vec<UnmergedRecord>, AppError> {
    let out = GitRunner::run(repo, &["ls-files", "-u", "-z"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("ls-files", &out));
    }
    let mut map: std::collections::BTreeMap<String, [bool; 3]> = std::collections::BTreeMap::new();
    for record in out.stdout.split('\0') {
        if record.is_empty() {
            continue;
        }
        // `<mode> SP <sha> SP <stage> TAB <path>`
        let Some((meta, path)) = record.split_once('\t') else { continue };
        let stage: usize = meta.split(' ').nth(2).and_then(|s| s.parse().ok()).unwrap_or(0);
        if !(1..=3).contains(&stage) {
            continue;
        }
        map.entry(path.to_string()).or_insert([false; 3])[stage - 1] = true;
    }
    Ok(map
        .into_iter()
        .map(|(path, stages)| UnmergedRecord { path, stages })
        .collect())
}

/// 两位码（与 `git status --porcelain` 的 unmerged 码同义）。
///
/// 不能只看 stage 2/3 在不在：`AA`（双方新增）与 `UU`（双方修改）的两侧都存在，
/// 区别只在 base 有没有 —— 少了这一位，双方新增会被显示成"双方修改"。
fn conflict_code(stages: [bool; 3]) -> String {
    match stages {
        [true, true, true] => "UU",
        [false, true, true] => "AA",
        [true, false, true] => "DU",
        [true, true, false] => "UD",
        [false, true, false] => "AU",
        [false, false, true] => "UA",
        _ => "DD",
    }
    .to_string()
}

/// 冲突标记的分段状态。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Section {
    Ours,
    Base,
    Theirs,
}

fn is_binary_file(path: &Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else { return false };
    bytes.iter().take(8000).any(|b| *b == 0)
}

/// 读仓库当前状态（含冲突清单）。**只读，不取写锁。**
///
/// 两路判据缺一不可：`op_kind` 认「多步操作的中途」（中间态文件），
/// `git ls-files -u` 认「索引里还有未合并项」（`unmerged` 那一态，见 [`KIND_UNMERGED`]）。
/// 老实现只看前者，于是「贮藏并更新」恢复改动撞车时这里直接空手返回 `idle`，
/// 冲突视图无从进入，用户被赶去终端。
pub fn get_op_state(repo: &Path) -> Result<OpState, AppError> {
    let base = op_kind(repo);
    /*
     * 清单只跑一次，两路判据共用：`unmerged` 这一态的存在与否就是「清单空不空」。
     *
     * **性能代价（实测 ≈75ms/次，空闲仓库）**：空闲态从「一条 git 命令都不跑」变成
     * 一条只读的 `git ls-files -u` —— 一次 `git` 子进程 + 读一遍 index，不扫工作区、
     * 不哈希内容，仍随索引规模线性。
     *
     * 调用点的真实口径（别再照抄「只有三处」那种说法）：
     * - `store.applyRepo` 末尾（前端：`open_repo` / 切标签 / 二十多处窄更新落点）；
     * - 写操作收尾与冲突相关分支（`runHistoryOp`、`stashPop` / `stashApply`、
     *   `syncPullRebase` / `syncPullMerge`、`refreshAfterConflict`）；
     * - 冲突文件每次保存 / 标记之后的回包（`save_resolution` / `mark_resolved` 直接回本函数）；
     * - 状态栏「回到冲突视图」与拉取受阻弹窗的显式入口。
     * `useFocusRefresh` 只刷 status / log，不碰这里。
     *
     * 为什么不放弃这条查询：它是 `unmerged` 那一态唯一的判据（`stash pop` 撞车不写任何
     * 中间态文件）。前端那边已经把最高频的那条（`applyRepo`）条件化成「换仓库 / 工作区不
     * 干净 / 已知停在中间态」才探，所以这里保留一次查询是值当的 —— 否则这类冲突在应用内
     * 永远无解。
     */
    let records = unmerged(repo);
    let kind = if base == "idle" {
        match &records {
            Ok(list) if !list.is_empty() => KIND_UNMERGED,
            /*
             * 索引干净 = 真的没有进行中的操作。
             * 清单读不出来（仓库损坏 / 权限）时也走这一条：老实现对 idle 不做任何
             * git 查询，一条查不到不能把「没有操作」变成一个错误弹窗。
             */
            _ => return Ok(OpState { kind: "idle".to_string(), ..Default::default() }),
        }
    } else {
        base
    };
    let branch = current_branch(repo);
    let (from, onto) = match kind {
        "merging" => (op_from(repo, kind), branch.clone()),
        "rebasing" => (op_from(repo, kind), rebase_onto_name(repo)),
        _ => (String::new(), branch.clone()),
    };
    let files = records?
        .into_iter()
        .map(|rec| {
            let abs = repo.join(&rec.path);
            ConflictFile {
                path: rec.path.clone(),
                code: conflict_code(rec.stages),
                base_exists: rec.stages[0],
                ours_exists: rec.stages[1],
                theirs_exists: rec.stages[2],
                binary: is_binary_file(&abs),
                resolved: false,
            }
        })
        .collect::<Vec<_>>();
    let unresolved = files.len() as u32;
    let supports = OpSupports {
        // `unmerged` 没有可收尾的动作：它不隶属任何多步操作，所以没有
        // `--continue` / `--abort` 可跑；「跳过」同理（没有「这一条提交」可言）。
        continue_op: kind != KIND_UNMERGED,
        abort_op: kind != KIND_UNMERGED,
        // 合并没有「跳过这个提交」——`git merge --skip` 不存在
        skip_op: matches!(kind, "rebasing" | "cherryPicking" | "reverting"),
    };
    let (ours_tip, theirs_tip) = merge_tips(repo, kind);
    Ok(OpState {
        kind: kind.to_string(),
        from,
        onto,
        ours_tip,
        theirs_tip,
        step: op_step(repo, kind),
        files,
        supports,
        unresolved,
    })
}

/* ============================== 三段内容 ============================== */

/// 取某一 stage 的整份内容（`git show :N:path`）。该 stage 不存在时给 None。
fn stage_content(repo: &Path, stage: u8, path: &str) -> Option<String> {
    let spec = format!(":{stage}:{path}");
    let out = GitRunner::run(repo, &["show", &spec], None, LOCAL_TIMEOUT).ok()?;
    if !out.ok() {
        return None;
    }
    Some(out.stdout)
}

/// 把带冲突标记的文本切成块；同时给出每块在文本里的字节区间与两侧首行行号。
///
/// 只认 `<<<<<<<` / `|||||||` / `=======` / `>>>>>>>` 四种行首标记 ——
/// 这与 git 写进工作区的形态逐一对应，不做「宽松匹配」（宽松会把文档里讲的冲突标记也吃掉）。
pub fn parse_blocks(text: &str) -> Vec<ConflictBlock> {
    let mut blocks: Vec<ConflictBlock> = Vec::new();
    let mut state: Option<Section> = None;
    let mut current = ConflictBlock::default();
    let mut line_no = 0u32;
    let mut offset = 0usize;

    for raw_line in text.split_inclusive('\n') {
        line_no += 1;
        let line = raw_line.trim_end_matches(['\n', '\r']);
        if line.starts_with("<<<<<<<") {
            current = ConflictBlock {
                start: offset,
                ours_start: line_no + 1,
                ..Default::default()
            };
            state = Some(Section::Ours);
        } else if line.starts_with("|||||||") && matches!(state, Some(Section::Ours)) {
            // diff3 风格的 base 段
            current.base = Some(Vec::new());
            state = Some(Section::Base);
        } else if line == "=======" && matches!(state, Some(Section::Ours) | Some(Section::Base)) {
            current.theirs_start = line_no + 1;
            state = Some(Section::Theirs);
        } else if line.starts_with(">>>>>>>") && matches!(state, Some(Section::Theirs)) {
            current.end = offset + raw_line.len();
            blocks.push(std::mem::take(&mut current));
            state = None;
        } else if let Some(which) = state {
            match which {
                Section::Ours => current.ours.push(line.to_string()),
                Section::Base => {
                    if let Some(base) = current.base.as_mut() {
                        base.push(line.to_string());
                    }
                }
                Section::Theirs => current.theirs.push(line.to_string()),
            }
        }
        offset += raw_line.len();
    }
    blocks
}

/// 读一个冲突文件的三段内容与块。**只读。**
pub fn read_versions(repo: &Path, file_path: &str) -> Result<ConflictVersions, AppError> {
    require_relative(file_path)?;
    let abs = repo.join(file_path);
    let result = std::fs::read(&abs)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .map_err(|_| AppError::path_missing(file_path))?;
    let binary = result.as_bytes().iter().take(8000).any(|b| *b == 0);
    let blocks = if binary { Vec::new() } else { parse_blocks(&result) };
    Ok(ConflictVersions {
        path: file_path.to_string(),
        base: stage_content(repo, 1, file_path),
        ours: stage_content(repo, 2, file_path),
        theirs: stage_content(repo, 3, file_path),
        result,
        binary,
        blocks,
    })
}

/* ============================== 写盘与标记 ============================== */

/// 写结果；`mark == true` 时顺带 `git add`（一次往返完成「保存并标记」）。
///
/// 返回写完之后的最新状态，前端不必再拉一次。
pub fn save_resolution(
    repo: &Path,
    file_path: &str,
    content: &str,
    mark: bool,
) -> Result<OpState, AppError> {
    require_relative(file_path)?;
    let abs = repo.join(file_path);
    std::fs::write(&abs, content.as_bytes()).map_err(|e| {
        AppError::new(ErrCode::GitFailed, format!("写入失败：{file_path}"))
            .with_detail(e.to_string())
    })?;
    if mark {
        let out = GitRunner::run_write(repo, &["add", "--", file_path], None, LOCAL_TIMEOUT)?;
        if !out.ok() {
            return Err(GitRunner::failure("add", &out));
        }
    }
    get_op_state(repo)
}

/// 只做 `git add`（文本已经在磁盘上，用户点「标记为已解决」）。
pub fn mark_resolved(repo: &Path, file_path: &str) -> Result<OpState, AppError> {
    require_relative(file_path)?;
    let out = GitRunner::run_write(repo, &["add", "--", file_path], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("add", &out));
    }
    get_op_state(repo)
}

/// 取消标记：`git checkout -m -- path` 重新生成冲突标记。
///
/// **不能用 `git restore --staged`**：那只把 index 退回 unmerged，工作区里仍是用户
/// 写好的结果 —— 界面显示「未解决」但文件里没有标记，用户找不到冲突在哪，
/// 而且下一次「取远端」会以这版结果为底，静默丢内容。
pub fn mark_unresolved(repo: &Path, file_path: &str) -> Result<OpState, AppError> {
    require_relative(file_path)?;
    let out = GitRunner::run_write(repo, &["checkout", "-m", "--", file_path], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("checkout", &out));
    }
    get_op_state(repo)
}

/* ============================== 继续 / 放弃 / 跳过 ============================== */

fn op_verb(kind: &str) -> &'static str {
    match kind {
        "merging" => "merge",
        "rebasing" => "rebase",
        "cherryPicking" => "cherry-pick",
        "reverting" => "revert",
        _ => "merge",
    }
}

/// 收尾当前操作（冲突全部解决、且已 `git add` 之后）。
///
/// **合并不能跑 `git merge --continue`**：它内部会调起提交编辑器去确认合并信息，
/// 而 [`GitRunner`] 没设 `GIT_EDITOR`（Tauri 里弹编辑器会卡住整个进程），实测直接失败：
/// `error: there was a problem with the editor 'false'`。
///
/// 合并的收尾因此改跑 `git commit --no-edit --cleanup=strip`，两个参数各有原因：
/// - `--no-edit` 复用 `.git/MERGE_MSG`（就是 git 自己在冲突前写好的那条合并信息），
///   语义与 `merge --continue` 完全一致，只是不开编辑器；
/// - `--cleanup=strip` 会把 `# Conflicts:` / `#` 开头的注释行剥掉 —— 不剥的话那些行
///   会原样留在提交正文里，用户往后每次看 `git log` 都能看到一份过时的冲突文件清单。
///
/// **变基的 `--continue` 也会调起编辑器**（merge 后端要用户确认被重放那条提交的信息），
/// 这一段以前写着「不带编辑器问题」，实测是错的 —— GUI 进程（不是从终端启动）里 `TERM`
/// 没设、`GIT_EDITOR` 也没设，git 会一路退到 `vim`：
///
/// ```text
/// error: cannot spawn vim: No such file or directory
/// error: unable to start editor 'vim'
/// error: could not commit staged changes.
/// ```
///
/// 用户在冲突视图里把冲突全解决了、点「继续变基」，看到的却只有一句「git 命令执行失败」，
/// 仓库原地不动 —— 观感就是「卡住了」，而进度其实只差这一下提交。
/// 所以收尾一律带上 `-c core.editor=true`：把编辑器换成一个什么都不做的 no-op，
/// 提交信息沿用重放前那份原文（等于在编辑器里直接 `:wq`），不开任何窗口。
///
/// 拣选 / 回滚一并带上：它们在当前 git 上本来不弹编辑器（实测），但不同版本行为不一，
/// 统一成「收尾不开编辑器」比按版本猜更稳 —— 三者都不该让 GUI 去等一个终端编辑器。
pub fn continue_op(repo: &Path) -> Result<OpState, AppError> {
    let kind = op_kind(repo);
    if kind == "idle" {
        return Err(AppError::new(ErrCode::OperationConflict, "当前没有进行中的合并或变基"));
    }
    // `label` 只用于失败时的日志与兜底错误，语义仍是「继续这个操作」
    let (label, out) = if kind == "merging" {
        let out = GitRunner::run_write(
            repo,
            &["commit", "--no-edit", "--cleanup=strip"],
            None,
            LOCAL_TIMEOUT,
        )?;
        ("commit", out)
    } else {
        let verb = op_verb(kind);
        let out = GitRunner::run_write(
            repo,
            &["-c", "core.editor=true", verb, "--continue"],
            None,
            LOCAL_TIMEOUT,
        )?;
        (verb, out)
    };
    if !out.ok() {
        // 还有冲突：git 会用非零退出告诉我们，这不是「失败」而是「还没弄完」。
        // `commit` 这条路给的是 `fatal: Exiting because of an unresolved conflict.`，
        // 与 `--continue` 的 `error: Committer identity unknown` 之类不同，所以两个词都认。
        let stderr = out.stderr.to_lowercase();
        if stderr.contains("conflict") || stderr.contains("unresolved") {
            return Err(AppError::new(
                ErrCode::OperationConflict,
                "还有文件没有解决，无法继续",
            )
            .with_detail(out.stderr));
        }
        return Err(GitRunner::failure(label, &out));
    }
    get_op_state(repo)
}

pub fn abort_op(repo: &Path) -> Result<OpState, AppError> {
    let kind = op_kind(repo);
    if kind == "idle" {
        return Err(AppError::new(ErrCode::OperationConflict, "当前没有进行中的合并或变基"));
    }
    let verb = op_verb(kind);
    let out = GitRunner::run_write(repo, &[verb, "--abort"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure(verb, &out));
    }
    get_op_state(repo)
}

pub fn skip_op(repo: &Path) -> Result<OpState, AppError> {
    let kind = op_kind(repo);
    if kind == "merging" || kind == "idle" {
        return Err(AppError::new(ErrCode::OperationConflict, "合并没有「跳过这个提交」"));
    }
    let verb = op_verb(kind);
    let out = GitRunner::run_write(repo, &[verb, "--skip"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure(verb, &out));
    }
    get_op_state(repo)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_two_way_blocks_with_offsets() {
        let text = "a\n<<<<<<< HEAD\nx\ny\n=======\nz\n>>>>>>> feat\nb\n";
        let blocks = parse_blocks(text);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].ours, vec!["x", "y"]);
        assert_eq!(blocks[0].theirs, vec!["z"]);
        assert!(blocks[0].base.is_none());
        // 区间恰好覆盖 `<<<<<<<` 到 `>>>>>>>` 那一整行（含换行）
        assert_eq!(&text[blocks[0].start..blocks[0].end], "<<<<<<< HEAD\nx\ny\n=======\nz\n>>>>>>> feat\n");
        assert_eq!(blocks[0].ours_start, 3);
        assert_eq!(blocks[0].theirs_start, 6);
    }

    #[test]
    fn parses_diff3_base_section() {
        let text = "<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> other\n";
        let blocks = parse_blocks(text);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].base.as_deref(), Some(&["b".to_string()][..]));
        assert_eq!(blocks[0].ours, vec!["a"]);
        assert_eq!(blocks[0].theirs, vec!["c"]);
    }

    #[test]
    fn ignores_text_without_markers() {
        let blocks = parse_blocks("a\nb\nc\n");
        assert!(blocks.is_empty());
        // 文档里讲到冲突标记的段落不该被当成冲突
        assert!(parse_blocks("用 <<<<<<< 表示开始\n").is_empty());
    }

    #[test]
    fn maps_stage_bits_to_porcelain_codes() {
        assert_eq!(conflict_code([true, true, true]), "UU");
        // 没有 base 但两侧都在 = 双方新增，不是「双方修改」
        assert_eq!(conflict_code([false, true, true]), "AA");
        assert_eq!(conflict_code([true, false, true]), "DU");
        assert_eq!(conflict_code([true, true, false]), "UD");
        assert_eq!(conflict_code([false, true, false]), "AU");
        assert_eq!(conflict_code([false, false, true]), "UA");
        assert_eq!(conflict_code([false, false, false]), "DD");
    }

    /* ------------------ 合并态两侧来源（冲突视图「来源」行） ------------------ */

    /// 在 `repo` 里跑一条 git 命令。`expect_ok == false` 时**允许**非零退出（冲突是预期结局）。
    fn git_in(repo: &Path, args: &[&str], expect_ok: bool) -> std::process::Output {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        if expect_ok {
            assert!(
                output.status.success(),
                "git {args:?} 失败：{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        output
    }

    /// 命令的 stdout（trim 后），夹具断言用。
    fn stdout_of(repo: &Path, args: &[&str]) -> String {
        let out = git_in(repo, args, true);
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// 夹具：一个已 `init`、配好身份的**空**仓库。
    ///
    /// 作者名固定成 `Jane.Doe`：来源行要显示作者，且名字带 `.`，
    /// 才能断言得出「取到的是 git 里配置的作者名，而不是被分隔符切过的半截」。
    fn fixture_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        git_in(dir.path(), &["init", "-q", "-b", "main"], true);
        git_in(dir.path(), &["config", "user.name", "Jane.Doe"], true);
        git_in(dir.path(), &["config", "user.email", "jane.doe@example.com"], true);
        dir
    }

    /// 把 `a.txt` 写成 `text` 并提交。
    fn commit_a(dir: &Path, text: &str, msg: &str) {
        std::fs::write(dir.join("a.txt"), text).expect("write a.txt");
        git_in(dir, &["add", "a.txt"], true);
        git_in(dir, &["commit", "-q", "-m", msg], true);
    }

    /// 造一次**真实**的两方冲突合并：`main` 与 `feat` 改的是 `a.txt` 的同一行。
    ///
    /// 返回的仓库停在「合并冲突」上（`.git/MERGE_HEAD` 存在、`a.txt` 带冲突标记）。
    /// `git merge` 以非零退出是这次合并的正常结局，所以那里不 panic。
    fn conflicting_merge_fixture() -> tempfile::TempDir {
        let dir = fixture_repo();
        commit_a(dir.path(), "base\n", "base");
        git_in(dir.path(), &["checkout", "-q", "-b", "feat"], true);
        commit_a(dir.path(), "from-feat\n", "feat 侧");
        git_in(dir.path(), &["checkout", "-q", "main"], true);
        commit_a(dir.path(), "from-main\n", "main 侧");
        let out = git_in(dir.path(), &["merge", "--no-edit", "feat"], false);
        assert!(!out.status.success(), "这一次合并应当冲突，实际却成功了");
        dir
    }

    /// 造一次**真实**的变基冲突（`feat` 上的提交重放到 `main` 上时撞车）。
    fn conflicting_rebase_fixture() -> tempfile::TempDir {
        let dir = fixture_repo();
        commit_a(dir.path(), "base\n", "base");
        git_in(dir.path(), &["checkout", "-q", "-b", "feat"], true);
        commit_a(dir.path(), "from-feat\n", "feat 侧");
        git_in(dir.path(), &["checkout", "-q", "main"], true);
        commit_a(dir.path(), "from-main\n", "main 侧");
        git_in(dir.path(), &["checkout", "-q", "feat"], true);
        let out = git_in(dir.path(), &["rebase", "main"], false);
        assert!(!out.status.success(), "这一次变基应当冲突，实际却成功了");
        dir
    }

    /// `date` 是不是 `%aI` 那种形态（`2026-07-15T14:09:43+08:00`）。
    ///
    /// 不做 `chrono::DateTime::parse_from_rfc3339`（本模块没必要引依赖进来）：
    /// 这里要的是「git 原样给的是 ISO 8601」，不是「能解析成哪个时刻」。
    fn looks_like_iso8601(value: &str) -> bool {
        let bytes = value.as_bytes();
        if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
            return false;
        }
        let year: u32 = value.get(..4).and_then(|s| s.parse().ok()).unwrap_or(0);
        let hour: u32 = value.get(11..13).and_then(|s| s.parse().ok()).unwrap_or(99);
        let tail = value.get(19..).unwrap_or("");
        // 年份 / 时次在合理范围内（挡住 `0000-00-00T99…` 这种残片），尾巴必须是时区
        (2000..=2100).contains(&year) && hour <= 23 && tail.contains(['+', '-', 'Z'])
    }

    /// 合并态：两侧来源都应有值，hash 与 git 自己给的短 hash 逐字一致。
    #[test]
    fn merging_op_state_reports_both_side_tips() {
        let dir = conflicting_merge_fixture();
        let repo = dir.path();
        let state = get_op_state(repo).expect("get_op_state 应成功");
        assert_eq!(state.kind, "merging");

        let ours = state.ours_tip.as_ref().expect("合并态 ours_tip 应为 Some");
        let theirs = state.theirs_tip.as_ref().expect("合并态 theirs_tip 应为 Some");

        // ours = 当前分支尖端；theirs = git 写进 MERGE_HEAD 的那条提交
        let head_short = stdout_of(repo, &["rev-parse", "--short=7", "HEAD"]);
        let merge_head = read_trimmed(&git_dir(repo).join("MERGE_HEAD"));
        assert_eq!(merge_head.len(), 40, "MERGE_HEAD 应是完整 hash：{merge_head:?}");
        let theirs_short = stdout_of(repo, &["rev-parse", "--short=7", &merge_head]);

        assert_eq!(ours.hash, head_short, "ours 应是 HEAD 的短 hash");
        assert_eq!(theirs.hash, theirs_short, "theirs 应是被合并分支尖端的短 hash");
        assert_eq!(ours.hash.len(), 7, "短 hash 应为 7 位：{:?}", ours.hash);
        assert_eq!(theirs.hash.len(), 7, "短 hash 应为 7 位：{:?}", theirs.hash);
        assert_ne!(ours.hash, theirs.hash, "两侧是两个不同的提交");

        // 作者 / 时间两条来自 `git log -1 --format=%an%x00%aI`
        assert_eq!(ours.author, "Jane.Doe");
        assert_eq!(theirs.author, "Jane.Doe");
        assert!(looks_like_iso8601(&ours.date), "ours.date 不是 ISO 8601：{:?}", ours.date);
        assert!(looks_like_iso8601(&theirs.date), "theirs.date 不是 ISO 8601：{:?}", theirs.date);

        // 分支名（既有字段）不受影响
        assert_eq!(state.onto, "main");
        assert_eq!(state.from, "feat");

        // 序列化成 camelCase（前端按 `oursTip.hash` 读）
        let json = serde_json::to_value(&state).expect("serialize");
        assert_eq!(json["oursTip"]["hash"], serde_json::json!(ours.hash.as_str()));
        assert_eq!(json["oursTip"]["author"], serde_json::json!("Jane.Doe"));
        assert_eq!(json["theirsTip"]["hash"], serde_json::json!(theirs.hash.as_str()));
    }

    /// 变基态：两侧来源都是 `None`（重放过程中的临时两方没有「一条提交」可指）。
    #[test]
    fn rebasing_op_state_has_no_side_tips() {
        let dir = conflicting_rebase_fixture();
        let state = get_op_state(dir.path()).expect("get_op_state 应成功");
        assert_eq!(state.kind, "rebasing");
        assert!(state.ours_tip.is_none(), "变基不该给 ours_tip");
        assert!(state.theirs_tip.is_none(), "变基不该给 theirs_tip");
        // 「进行到第几个提交」仍然要有（变基的进度只由 step 表达）
        assert!(state.step.is_some(), "变基态应有 step");

        let json = serde_json::to_value(&state).expect("serialize");
        assert!(json["oursTip"].is_null(), "变基态序列化后应是 null");
        assert!(json["theirsTip"].is_null(), "变基态序列化后应是 null");
    }

    /// 空闲态：没有中间状态，两侧来源自然是 `None`。
    #[test]
    fn idle_op_state_has_no_side_tips() {
        let dir = fixture_repo();
        commit_a(dir.path(), "base\n", "base");
        let state = get_op_state(dir.path()).expect("get_op_state 应成功");
        assert_eq!(state.kind, "idle");
        assert!(state.ours_tip.is_none());
        assert!(state.theirs_tip.is_none());
    }

    /* ------------------ 贮藏恢复冲突（`git stash pop` 不写 MERGE_HEAD） ------------------ */

    /// 造一次**真实**的贮藏恢复冲突：贮藏里那一份与当前分支改的是 `a.txt` 的同一行。
    ///
    /// 返回的仓库停在「索引里有未合并项」上，但 `.git` 下**没有**任何中间态文件 ——
    /// `git stash pop` 不是一次合并，它只把双方内容写进 index 的 stage 1/2/3。
    /// 这正是老实现把这一态判成 `idle`、界面进不去冲突视图的原因。
    fn stash_conflict_fixture() -> tempfile::TempDir {
        let dir = fixture_repo();
        commit_a(dir.path(), "base\n", "base");
        // 先造出「要贮藏的那一份」，再把它收进 stash（工作区回到 base 的干净状态）
        std::fs::write(dir.path().join("a.txt"), "from-stash\n").expect("write a.txt");
        git_in(dir.path(), &["stash", "push", "-m", "wip"], true);
        assert_eq!(stdout_of(dir.path(), &["status", "--porcelain"]), "", "贮藏后工作区应当干净");
        // 本地分支也改同一行并提交 —— 只有「双方都改过同一行」才会在 pop 时撞车
        commit_a(dir.path(), "from-branch\n", "本地侧");
        let out = git_in(dir.path(), &["stash", "pop"], false);
        assert!(!out.status.success(), "这一次 stash pop 应当冲突，实际却成功了");
        dir
    }

    /// 贮藏恢复冲突必须能被认出来：新 kind + 非空清单 + 三项收尾动作全 false。
    #[test]
    fn stash_pop_conflict_reports_unmerged_kind_with_files() {
        let dir = stash_conflict_fixture();
        let repo = dir.path();
        // 前提证据：`.git` 下没有中间态文件，`op_kind` 认不出来，只能靠 `ls-files -u`
        assert_eq!(op_kind(repo), "idle", "stash pop 冲突不写 MERGE_HEAD");
        assert!(!git_dir(repo).join("MERGE_HEAD").exists());
        /*
         * 索引形状与**合并冲突完全一致**：同一个路径三条 stage 记录（1 base / 2 ours /
         * 3 theirs），`status --porcelain=v2` 那条是 `u UU …` 的普通未合并项。
         * 这条实测对过（真实 `git stash pop` 撞车现场），所以后端的清单 / 三段内容
         * 读取逻辑可以整条复用，不需要为 stash 冲突另写一份解析。
         */
        let raw = stdout_of(repo, &["ls-files", "-u"]);
        assert_eq!(raw.lines().count(), 3, "应当是 stage 1/2/3 三条：{raw}");
        assert!(raw.lines().all(|line| line.ends_with("a.txt")), "三条都指向同一个文件：{raw}");
        let porcelain = stdout_of(repo, &["status", "--porcelain=v2"]);
        assert!(
            porcelain.lines().any(|line| line.starts_with("u ")),
            "porcelain v2 里应当是一条未合并项：{porcelain}"
        );

        let state = get_op_state(repo).expect("get_op_state 应成功");
        assert_eq!(state.kind, KIND_UNMERGED);
        assert_eq!(state.files.len(), 1, "应当有一个未合并文件：{:?}", state.files);
        let file = &state.files[0];
        assert_eq!(file.path, "a.txt");
        assert_eq!(file.code, "UU", "双方都改过同一行");
        assert!(!file.resolved);
        assert_eq!(state.unresolved, 1);

        // 没有 --continue / --abort / --skip 可言：收尾就是「把文件都 git add 完」
        assert!(!state.supports.continue_op);
        assert!(!state.supports.abort_op);
        assert!(!state.supports.skip_op);
        // 不是多步操作：没有进度，也没有两侧尖端（那两个字段是合并态专属）
        assert!(state.step.is_none());
        assert!(state.ours_tip.is_none());
        assert!(state.theirs_tip.is_none());
        // 「到哪去」是当前分支；「从哪来」空着（贮藏不是一条分支）
        assert_eq!(state.onto, "main");
        assert_eq!(state.from, "");

        // 序列化成 camelCase：前端按 `kind` / `files` / `supports` 读
        let json = serde_json::to_value(&state).expect("serialize");
        assert_eq!(json["kind"], serde_json::json!(KIND_UNMERGED));
        assert_eq!(json["supports"]["continueOp"], serde_json::json!(false));
        assert_eq!(json["files"][0]["code"], serde_json::json!("UU"));
    }

    /// 把冲突文件 `git add` 掉之后这一态自己消失（索引干净 = 没有冲突）。
    ///
    /// 前端的收尾正是靠这一条：`mark_resolved` / `save_resolution` 回的就是
    /// `get_op_state`，最后一个文件 add 完返回 `idle`，界面才有理由退出冲突视图。
    #[test]
    fn unmerged_kind_disappears_once_every_file_is_added() {
        let dir = stash_conflict_fixture();
        let repo = dir.path();
        assert_eq!(get_op_state(repo).expect("get_op_state").kind, KIND_UNMERGED);

        // 走产品里同一条路：`mark_resolved` = `git add` + 重新探测
        let state = mark_resolved(repo, "a.txt").expect("mark_resolved 应成功");
        assert_eq!(state.kind, "idle", "索引干净之后不再有冲突可言");
        assert!(state.files.is_empty());
        assert_eq!(state.unresolved, 0);
    }

    /* ------------------ 路径越界（四个入口共用一条判定） ------------------ */

    /// 前端传的 `file_path` 越界（绝对路径 / `..`）必须在碰磁盘之前被拦掉。
    ///
    /// 之前 `save_resolution` 直接 `repo.join(file_path)` 再 `fs::write`，
    /// `../escape.txt` 会真的写到仓库外面去（绝对路径更直接，`join` 会整段替换）。
    #[test]
    fn rejects_file_paths_outside_the_repo() {
        let holder = tempfile::tempdir().expect("tempdir");
        let repo = holder.path().join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir repo");
        let outside = holder.path().join("escape.txt");

        let err = save_resolution(&repo, "../escape.txt", "x", false).expect_err("越界写应失败");
        assert!(err.message.contains("不合法"), "{}", err.message);
        assert!(!outside.exists(), "越界写不能落盘");

        assert!(read_versions(&repo, "../escape.txt").is_err(), "越界读应失败");
        assert!(mark_resolved(&repo, "C:/Windows/not-here.txt").is_err());
        assert!(mark_unresolved(&repo, "/etc/passwd").is_err());

        // 正常相对路径不该被误拦（否则冲突界面直接不可用）
        assert!(require_relative("src/冲突 文件.txt").is_ok());
    }

    /* ------------------ linked worktree：`.git` 是文件 ------------------ */

    /// worktree 的 `.git` 是文件（一行 `gitdir: <路径>`），中间态必须照样认出来。
    ///
    /// 不认那一行时 `git_dir()` 指着 `<worktree>/.git`（是个文件），
    /// `MERGE_HEAD` / `rebase-merge` 一律「不存在」→ worktree 里冲突了，
    /// 界面却显示「没有进行中的合并」。
    #[test]
    fn detects_op_state_inside_a_linked_worktree() {
        let holder = tempfile::tempdir().expect("tempdir");
        let main = holder.path().join("main");
        std::fs::create_dir_all(&main).expect("mkdir main");
        git_in(&main, &["init", "-q", "-b", "main"], true);
        git_in(&main, &["config", "user.name", "t"], true);
        git_in(&main, &["config", "user.email", "t@example.com"], true);
        commit_a(&main, "base\n", "base");
        git_in(&main, &["checkout", "-q", "-b", "feat"], true);
        commit_a(&main, "from-feat\n", "feat 侧");
        git_in(&main, &["checkout", "-q", "main"], true);
        commit_a(&main, "from-main\n", "main 侧");

        let worktree = holder.path().join("wt");
        git_in(
            &main,
            &["worktree", "add", "-q", worktree.to_str().expect("utf8"), "feat"],
            true,
        );
        assert!(worktree.join(".git").is_file(), "worktree 的 .git 应当是文件（不是目录）");

        let out = git_in(&worktree, &["merge", "--no-edit", "main"], false);
        assert!(!out.status.success(), "这一次合并应当冲突，实际却成功了");

        let state = get_op_state(&worktree).expect("get_op_state 应成功");
        assert_eq!(state.kind, "merging", "worktree 里的合并态必须认出来");
        assert!(state.unresolved > 0, "应当有未解决文件：{:?}", state.files);
        assert_eq!(state.onto, "feat", "ours 侧是 worktree 当前分支");
        assert_eq!(state.from, "main", "theirs 侧是被合并的分支");
    }
}

