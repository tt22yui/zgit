//! 历史列表右键菜单的写操作（v0.7）。
//!
//! 菜单里的 9 个动作，按「会不会改工作区」分两类：
//!
//! | 动作 | git 命令 | 脏工作区检查 | 可能冲突 |
//! |---|---|---|---|
//! | 创建标签 | `tag [-a -m <msg>] <name> <rev>` | 否 | 否 |
//! | 创建补丁 | `format-patch -1 <rev> -o <dir>` | 否 | 否 |
//! | 修改提交信息 | `commit --amend -m <msg>` | 否（非 HEAD 的祖先才要） | 否 |
//! | 回滚 | `revert --no-edit <hash>` | 是 | 是 |
//! | 重置 | `reset --mixed\|--hard <hash>` | **否**（v0.3.1：模式由用户选） | 否 |
//! | 撤销最近提交 | `reset --soft HEAD^` | **否**（`--soft` 不动索引与工作区） | 否 |
//! | 检出提交 | `checkout <hash>` | 是 | 可能（`would be overwritten`） |
//! | 拣选 | `cherry-pick <hash>` | 是 | 是 |
//! | 合并 | `merge <hash>` | 是 | 是 |
//! | 变基 | `rebase <hash>` | 是 | 是 |
//!
//! 三条硬约定：
//! 1. **冲突不自动 abort** —— 冲突现场留在工作区，用户可能正要手工解决；
//!    前端拿 `OPERATION_CONFLICT` 提示「去终端处理，或点放弃」；
//! 2. 所有调用走 [`GitRunner`]（SSH 私钥注入 / 超时 / 隐藏窗口），绝不拼 shell 字符串；
//! 3. 本地操作一律 [`LOCAL_TIMEOUT`]：这几个动作都不打网络。

use std::path::Path;

use crate::error::{is_identity_missing, is_operation_conflict, AppError, ErrCode};
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{MergePreview, MergeResult, ResetMode, UndoCommitResult};
use crate::paths::repo_dir;

/// 提交 hash 不能为空（其余合法性由 git 自己判定，报错原文进 detail）。
fn require_rev<'a>(rev: &'a str, what: &str) -> Result<&'a str, AppError> {
    let value = rev.trim();
    if value.is_empty() {
        return Err(AppError::new(
            ErrCode::GitFailed,
            format!("没有拿到{what}，刷新列表后再试"),
        ));
    }
    Ok(value)
}

/// 标签名不能为空（与 `tag.rs::require_name` 同一套：只挡空，其它交给 git）。
fn require_tag_name(tag: &str) -> Result<&str, AppError> {
    let name = tag.trim();
    if name.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "标签名不能为空"));
    }
    /*
     * 与 `tag::require_name` 同一条判据：以 `-` 开头的名字会被 git 当成选项
     * （`-l` 变成「列出标签」，退出码 0，用户以为建成功了）。
     */
    if name.starts_with('-') {
        return Err(AppError::new(ErrCode::GitFailed, "标签名不能以 - 开头").with_detail(name));
    }
    Ok(name)
}

/// 工作区是否干净：`git status --porcelain` 有任意一行输出就算脏。
///
/// 为什么用 `--porcelain` 而不是 `diff-index`：未跟踪文件也算「脏」——
/// 检出 / 重置时它们会被覆盖或带走，用户必须先把它们处理掉。
fn ensure_clean(repo: &Path) -> Result<(), AppError> {
    let out = GitRunner::run(repo, &["status", "--porcelain"], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("status", &out));
    }
    if !out.stdout.trim().is_empty() {
        return Err(AppError::new(
            ErrCode::WorktreeDirty,
            "工作区有未提交的改动，先提交或贮藏这些改动再操作",
        ));
    }
    Ok(())
}

/// 冲突时的统一错误：文案固定，stderr 原文进 detail。
fn conflict_error(out: &crate::git_runner::GitOutput) -> AppError {
    AppError::new(
        ErrCode::OperationConflict,
        "有冲突需要手动解决：到终端里处理，或点「放弃」回滚这次操作",
    )
    .with_detail(out.stderr.clone())
}

/// 把 stdout 并进 stderr 的**诊断副本**（`git merge` 的冲突声明走 stdout）。
///
/// 为什么需要这一层：`git merge` 把「哪个文件冲突了」（`CONFLICT (content): …`）与
/// `Automatic merge failed; fix conflicts and then commit the result.` 打在 **stdout**，
/// stderr 里只剩零星 hint。而 `write_failure` 只读 stderr —— 直接把原始结果交给它，
/// 「有冲突」会被判成普通 `GIT_FAILED`，前端因此进不了冲突视图（v0.1.0 修正的 bug）。
///
/// 只拼这份**副本**：共享的 `write_failure` 与其它调用点（回滚 / 拣选 / 变基…）行为不变。
fn merged_streams(out: &crate::git_runner::GitOutput) -> crate::git_runner::GitOutput {
    let mut merged = out.clone();
    merged.stderr = format!("{}{}", out.stdout, out.stderr);
    merged
}

/// 写操作失败兜底：先认冲突，再认「提交不存在」，再认身份缺失，最后给一句动作相关的话。
fn write_failure(out: &crate::git_runner::GitOutput, fallback: &str) -> AppError {
    if is_operation_conflict(&out.stderr) {
        return conflict_error(out);
    }
    let stderr = out.stderr.to_lowercase();
    if is_identity_missing(&out.stderr) {
        return AppError::new(ErrCode::CommitIdentityMissing, "请先配置 Git 用户名与邮箱")
            .with_detail(out.stderr.clone());
    }
    let message = if stderr.contains("unknown revision")
        || stderr.contains("bad revision")
        || stderr.contains("not a valid object name")
        || stderr.contains("invalid reference")
    {
        "这个提交已经不存在了"
    } else {
        fallback
    };
    AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone())
}

/* ============================== 1) 创建标签 ============================== */

/// 在指定提交上打标签：有说明走附注标签，没说明走轻量标签。
///
/// * `message` 为 `None` 或 trim 后为空 → `git tag <name> <rev>`（**轻量**）；
/// * 非空 → `git tag -a -m <msg> <name> <rev>`（**附注**）。
///
/// 为什么默认轻量：打标签最常见的用法是「给这个提交起个名字」，轻量标签一步到位、
/// 不需要 `user.name` / `user.email`，也不多出一个 tag 对象；只有用户主动写了说明，
/// 才让他承担附注标签的代价（要配置身份）。所以这条分叉由**说明是否为空**决定，
/// 前端不额外问「要哪种」—— 空着就是轻量，这个按钮的行为跟改之前完全一样。
///
/// 附注标签的说明用 `-m` 直接给，**不走编辑器**：`-a` 不带 `-m` 会拉起 `core.editor`，
/// 在这个桌面应用里等于把窗口挂死。说明里的换行原样进 tag 对象（多行说明合法）。
pub fn create_tag(repo: &str, tag: &str, rev: &str, message: Option<&str>) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let name = require_tag_name(tag)?;
    let target = require_rev(rev, "提交哈希")?;

    // 只有空白（比如用户敲了几个空格又删掉）也算「没写说明」，按轻量走
    let note = message.map(str::trim).filter(|text| !text.is_empty());
    let out = match note {
        Some(text) => GitRunner::run_write(
            &dir,
            &["tag", "-a", "-m", text, name, target],
            None,
            LOCAL_TIMEOUT,
        )?,
        None => GitRunner::run_write(&dir, &["tag", name, target], None, LOCAL_TIMEOUT)?,
    };
    if out.ok() {
        return Ok(());
    }
    /*
     * 附注标签要记 tagger，跟 `git commit` 一样依赖 user.name / user.email。
     * 这条必须排在「同名标签已存在」之前：身份缺失时 git 的 stderr 也可能夹着别的
     * 提示，而用户唯一能照做的动作是「去配身份」或「留空说明」。
     * （不做集成测试：本机 git 配置会污染这条路径，见下方单测注释。）
     */
    if is_identity_missing(&out.stderr) {
        return Err(AppError::new(
            ErrCode::CommitIdentityMissing,
            "附注标签要记录打标签的人：先在 git 里配置 user.name / user.email，或留空说明改为轻量标签",
        )
        .with_detail(out.stderr.clone()));
    }
    let stderr = out.stderr.to_lowercase();
    let message = if stderr.contains("already exists") {
        "同名标签已存在"
    } else if stderr.contains("not a valid tag name")
        || stderr.contains("is not a valid tag name")
        || stderr.contains("refusing to create")
    {
        "这个标签名 git 不接受（别用空格、~ ^ : ? * [ \\ 等字符）"
    } else {
        "创建标签失败"
    };
    Err(AppError::new(ErrCode::GitFailed, message).with_detail(out.stderr.clone()))
}

/* ============================== 2) 创建补丁 ============================== */

/// 单条提交导出成补丁：`git format-patch -1 [--start-number N] <rev> -o <dir>`。
///
/// `start_number` 只在多条非连续导出时给（让文件名按 0001、0002… 顺延）；
/// 单条走原命令（参数一字不改），返回**文件名**（不含目录）。
fn export_one_patch(
    repo: &Path,
    target: &str,
    out_dir: &str,
    start_number: Option<usize>,
) -> Result<String, AppError> {
    let start = start_number.map(|number| number.to_string());
    let out = match start.as_deref() {
        Some(number) => GitRunner::run_write(
            repo,
            &["format-patch", "-1", "--start-number", number, target, "-o", out_dir],
            None,
            LOCAL_TIMEOUT,
        )?,
        None => GitRunner::run_write(
            repo,
            &["format-patch", "-1", target, "-o", out_dir],
            None,
            LOCAL_TIMEOUT,
        )?,
    };
    if !out.ok() {
        return Err(write_failure(&out, "生成补丁失败"));
    }
    // `format-patch` 把生成的文件路径打到 stdout（一行一个；`-1` 只会有一个）
    let produced = out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .last()
        .unwrap_or("");
    if produced.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "补丁没有生成成功"));
    }
    let name = produced
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(produced)
        .trim();
    Ok(name.to_string())
}

/// 选中的这串 commit（**旧 → 新**）是否是一条连续线性链（每条都是单亲、且父提交正好是上一条）。
///
/// 只有连续线性才敢用一次 `format-patch oldest^..newest`：跨分支 / 有合并 / 漏了中间提交时，
/// 区间会多带出没选中的提交；根提交没有 `^` 父，也走不了区间。
fn is_linear_chain(repo: &Path, oldest_first: &[&str]) -> bool {
    let Some(first) = oldest_first.first() else {
        return false;
    };
    // 根提交没有父提交，`oldest^` 解析失败 → 不能走区间
    if rev_parse(repo, &format!("{first}^")).is_err() {
        return false;
    }
    for pair in oldest_first.windows(2) {
        let (prev, next) = (pair[0], pair[1]);
        let Ok(prev_full) = rev_parse(repo, prev) else {
            return false;
        };
        let Ok(parent_full) = rev_parse(repo, &format!("{next}^")) else {
            return false;
        };
        if parent_full != prev_full {
            return false;
        }
        // 合并提交能解析出第二个父 → 不是单亲线性
        if rev_parse(repo, &format!("{next}^2")).is_ok() {
            return false;
        }
    }
    true
}

/// 连续线性区间一次导出：`git format-patch <oldest>^..<newest> -o <dir>`。
///
/// 任何一条不满足（不是线性连续 / 产生数量与选中数对不上）就返回 Err，由调用方退回逐条导出。
fn export_range_patch(
    repo: &Path,
    oldest_first: &[&str],
    out_dir: &str,
    expected: usize,
) -> Result<Vec<String>, AppError> {
    if !is_linear_chain(repo, oldest_first) {
        return Err(AppError::new(ErrCode::GitFailed, "选中的提交不是连续线性区间"));
    }
    let first = oldest_first.first().copied().unwrap_or("");
    let last = oldest_first.last().copied().unwrap_or("");
    if first.is_empty() || last.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中要导出的提交"));
    }
    let range = format!("{first}^..{last}");
    let out = GitRunner::run_write(
        repo,
        &["format-patch", range.as_str(), "-o", out_dir],
        None,
        LOCAL_TIMEOUT,
    )?;
    if !out.ok() {
        return Err(write_failure(&out, "生成补丁失败"));
    }
    let names: Vec<String> = out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            line.rsplit(['/', '\\'])
                .next()
                .unwrap_or(line)
                .trim()
                .to_string()
        })
        .collect();
    if names.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "补丁没有生成成功"));
    }
    if names.len() != expected {
        // 区间多带或少带了提交（例如中间夹了没选中的提交）→ 退回逐条导出，宁可慢也不能错
        return Err(AppError::new(ErrCode::GitFailed, "补丁数量与选中提交不一致"));
    }
    Ok(names)
}

/// 把一条或多条提交导出成补丁。
///
/// `revs` 是提交 hash 列表（前端按**列表行序：新 → 旧**传），文件按时间旧 → 新输出：
/// - 连续线性区间 → 一次 `format-patch <oldest>^..<newest>`（编号自然连续）；
/// - 否则 → 逐条 `format-patch -1`（编号用 `--start-number` 顺延，避免互相覆盖）。
///
/// 返回**文件名**列表（不含目录）：前端拼「已导出 N 个补丁」提示，完整路径用 toast 副文案的目录。
pub fn create_patch(repo: &str, revs: &[String], dir: &str) -> Result<Vec<String>, AppError> {
    let repo = repo_dir(repo)?;
    let out_dir = dir.trim();
    if out_dir.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选择保存目录"));
    }
    if revs.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中要导出的提交"));
    }
    let targets = revs
        .iter()
        .map(|rev| require_rev(rev, "提交哈希").map(str::to_string))
        .collect::<Result<Vec<String>, AppError>>()?;
    // 目录可能是用户新建的（对话框允许），先确保它存在
    std::fs::create_dir_all(out_dir).map_err(|e| {
        AppError::new(ErrCode::PathMissing, "这个目录写不进去，换一个试试").with_detail(e.to_string())
    })?;

    if targets.len() == 1 {
        let name = export_one_patch(&repo, &targets[0], out_dir, None)?;
        return Ok(vec![name]);
    }

    // 前端是「新 → 旧」，补丁按「旧 → 新」输出
    let oldest_first: Vec<&str> = targets.iter().rev().map(String::as_str).collect();
    if let Ok(names) = export_range_patch(&repo, &oldest_first, out_dir, oldest_first.len()) {
        return Ok(names);
    }
    let mut names = Vec::with_capacity(oldest_first.len());
    for (index, target) in oldest_first.iter().enumerate() {
        let name = export_one_patch(&repo, target, out_dir, Some(index + 1))?;
        names.push(name);
    }
    Ok(names)
}

/* ============================== 3) 修改提交信息 ============================== */

/// 读一条提交的**完整**提交信息（`%B`：标题 + 正文），供「修改提交信息」弹窗回填。
///
/// 为什么需要这条读命令：列表里的 `Commit.msg` 来自 `%s`，**只有标题**。
/// 如果拿标题回填再 `--amend -m`，带正文的提交（合并提交、conventional commits 的说明段）
/// 会在保存后被静默截成一行 —— 用户只是想改个错别字，结果丢了正文。
///
/// 只读，不取写锁。
pub fn commit_message(repo: &str, rev: &str) -> Result<String, AppError> {
    let dir = repo_dir(repo)?;
    let target = require_rev(rev, "提交哈希")?;
    let out = GitRunner::run(&dir, &["log", "-1", "--format=%B", target], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(write_failure(&out, "读取提交信息失败"));
    }
    // git 的 `%B` 末尾带换行，去掉多余的尾部空白（内容里的空行保留）
    Ok(out.stdout.trim_end().to_string())
}

/// 修改某条提交的说明文字：`git commit --amend -m <msg>`（必要时重放后缀）。
///
/// - `hash` 就是 HEAD → 直接 `git commit --amend -m`（保留「已暂存改动一起进」的 git 语义）；
/// - `hash` 是 HEAD 的祖先 → detached 到该提交、amend，再把后缀 rebase 到改写后的提交上。
///
/// 非 HEAD 这条路有三个硬前提（不满足就明确报错，绝不半途而废）：
/// 1. **必须是当前分支的祖先** —— 否则改的是一条不属于当前分支的历史；
/// 2. **工作区必须干净** —— `rebase` 不接受脏工作区，且 detach 时改动会被带过去；
/// 3. **后缀里不能有 merge** —— 默认 rebase 会把 merge 拍平，历史拓扑会变。
///    要支持就得上 `--rebase-merges`，那是另一件事。
///
/// 「未推送」由调用方（前端菜单）保证：已推送的提交改写后会让远端分叉，
/// 后端不做这层判断，是因为「有没有 upstream」本身也不总是成立。
pub fn amend_message(repo: &str, hash: &str, message: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    if message.trim().is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "提交信息不能为空"));
    }
    let target = require_rev(hash, "提交哈希")?;
    let target_sha = rev_parse(&dir, target)?;
    let head_sha = rev_parse(&dir, "HEAD")?;

    if target_sha == head_sha {
        let out =
            GitRunner::run_write(&dir, &["commit", "--amend", "-m", message], None, LOCAL_TIMEOUT)?;
        return if out.ok() { Ok(()) } else { Err(write_failure(&out, "修改提交信息失败")) };
    }

    rewrite_ancestor_message(&dir, &target_sha, message)
}

/// 改写「当前分支上某条祖先提交」的说明文字，并重放它之后的提交。
///
/// 步骤：detach 到目标 → amend → 切回分支 → `rebase --onto <新提交> <旧提交> <分支>`。
/// 任何一步失败都尽量把 HEAD 放回原分支；rebase 失败会先 `--abort` 再报错，
/// 此时**原历史没有被修改**（新提交只存在于已丢弃的 detached 状态里）。
fn rewrite_ancestor_message(dir: &Path, target: &str, message: &str) -> Result<(), AppError> {
    if !is_ancestor(dir, target, "HEAD")? {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "这条提交不在当前分支的历史里，不能直接改提交信息",
        ));
    }
    ensure_clean(dir)?;
    if has_merges_after(dir, target)? {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "这条提交之后有合并提交，改提交信息需要重写合并历史，暂不支持",
        ));
    }
    let branch = crate::refs::current_branch(dir);
    if branch.trim().is_empty() || branch == "HEAD" {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "当前处于游离 HEAD，先切换到一个分支再改提交信息",
        ));
    }

    let detached = GitRunner::run_write(dir, &["checkout", "--detach", target], None, LOCAL_TIMEOUT)?;
    if !detached.ok() {
        return Err(write_failure(&detached, "切到目标提交失败"));
    }

    let amended = GitRunner::run_write(dir, &["commit", "--amend", "-m", message], None, LOCAL_TIMEOUT)?;
    if !amended.ok() {
        // amend 失败（大概率是 hooks）：回分支，历史未变
        let _ = GitRunner::run_write(dir, &["checkout", branch.as_str()], None, LOCAL_TIMEOUT);
        return Err(write_failure(&amended, "修改提交信息失败"));
    }
    let new_sha = rev_parse(dir, "HEAD")?;

    let back = GitRunner::run_write(dir, &["checkout", branch.as_str()], None, LOCAL_TIMEOUT)?;
    if !back.ok() {
        let _ = GitRunner::run_write(dir, &["checkout", branch.as_str()], None, LOCAL_TIMEOUT);
        return Err(write_failure(&back, "改完之后切回分支失败，请到终端里执行 git checkout"));
    }

    let rebased = GitRunner::run_write(
        dir,
        &["rebase", "--onto", new_sha.as_str(), target, branch.as_str()],
        None,
        LOCAL_TIMEOUT,
    )?;
    if !rebased.ok() {
        // 先 abort 再切回分支：abort 会把 HEAD 恢复到 rebase 前的分支状态
        let _ = GitRunner::run_write(dir, &["rebase", "--abort"], None, LOCAL_TIMEOUT);
        let _ = GitRunner::run_write(dir, &["checkout", branch.as_str()], None, LOCAL_TIMEOUT);
        return Err(write_failure(&rebased, "重放后续提交失败，已回滚到原历史"));
    }
    Ok(())
}

/// `rev-parse --verify <rev>` → 完整 sha。
fn rev_parse(dir: &Path, rev: &str) -> Result<String, AppError> {
    let out = GitRunner::run(dir, &["rev-parse", "--verify", rev], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(AppError::new(ErrCode::GitFailed, format!("找不到提交 {rev}"))
            .with_detail(out.stderr.clone()));
    }
    Ok(out.text().trim().to_string())
}

/// `ancestor` 是否是 `descendant` 的祖先（`merge-base --is-ancestor`，退出码 0 即真）。
fn is_ancestor(dir: &Path, ancestor: &str, descendant: &str) -> Result<bool, AppError> {
    let out =
        GitRunner::run(dir, &["merge-base", "--is-ancestor", ancestor, descendant], None, LOCAL_TIMEOUT)?;
    // 退出码 1 = 不是祖先（正常语义，不是错误）；>=2 才算命令失败（对象不存在 / 不在仓库里）。
    // 早先这里一律 `Ok(out.code == 0)`，把 128 也当成「不是祖先」—— 于是调用方给出
    // 「这条提交不在当前分支的历史里」这种与真实原因无关的提示，还掩盖了真实错误。
    match out.code {
        0 => Ok(true),
        1 => Ok(false),
        code => Err(AppError::new(
            ErrCode::GitFailed,
            "判断这条提交与当前分支的关系失败，刷新列表后再试",
        )
        .with_detail(format!("git merge-base 退出码 {code}：{}", out.stderr.trim()))),
    }
}

/// `target..HEAD` 之间是否有 merge 提交。
fn has_merges_after(dir: &Path, target: &str) -> Result<bool, AppError> {
    let range = format!("{target}..HEAD");
    let out = GitRunner::run(dir, &["rev-list", "--merges", "--count", range.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(GitRunner::failure("rev-list", &out));
    }
    Ok(out.text().trim().parse::<u32>().unwrap_or(0) > 0)
}

/* ==================== 4~9) 会动工作区 / 可能冲突的动作 ==================== */

/// 回滚一个或多个提交：`git revert --no-edit <hash>...`。
///
/// `--no-edit` 用默认的 revert 信息，不弹编辑器（编辑器在 Tauri 里会卡住进程）。
/// 多条时按传入顺序依次回滚；中途冲突 git 会停在 sequencer 半路状态，
/// `write_failure` 把冲突翻成 `OPERATION_CONFLICT`，由用户决定继续或放弃。
pub fn revert_commit(repo: &str, hashes: &[String]) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    if hashes.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中要回滚的提交"));
    }
    let targets = hashes
        .iter()
        .map(|hash| require_rev(hash, "提交哈希").map(str::to_string))
        .collect::<Result<Vec<String>, AppError>>()?;
    ensure_clean(&dir)?;
    let mut args: Vec<&str> = vec!["revert", "--no-edit"];
    args.extend(targets.iter().map(String::as_str));
    let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let fallback = if targets.len() == 1 {
        "回滚这个提交失败"
    } else {
        "回滚这些提交失败"
    };
    Err(write_failure(&out, fallback))
}

/// 把当前分支重置到某个提交：`git reset --mixed|--hard <hash>`。
///
/// v0.3.1 起**不再做 `ensure_clean`**，模式由用户在弹窗里选：
/// - `Mixed`：只移动 HEAD 与索引，工作区文件**原样不动** —— 那条提交带来的差异
///   会变成「未暂存改动」，用户可以接着改或提交，`reset` 因此不再是破坏性操作；
/// - `Hard`：连工作区一起丢 —— 但这个「丢」是用户在弹窗里明确点过
///   「放弃所有本地更改」的（弹窗里那句红字就是为此存在）。
///
/// 为什么去掉脏工作区拦截：`git reset --hard` 本来就不会被本地改动挡住
/// （它就是要覆盖它们），拦住只会让「我想丢掉这些改动」变成做不到的事；
/// 而 `--mixed` 更是与脏净无关。风险由前端弹窗讲清楚，后端不再第二次替用户做主。
pub fn reset_to(repo: &str, hash: &str, mode: ResetMode) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let target = require_rev(hash, "提交哈希")?;
    let flag = match mode {
        ResetMode::Mixed => "--mixed",
        ResetMode::Hard => "--hard",
    };
    let out = GitRunner::run_write(&dir, &["reset", flag, target], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(write_failure(&out, "重置到这个提交失败"))
}

/// 撤销最近一次提交：`git reset --soft HEAD^`。
///
/// 语义（与弹窗文案逐字对齐）：提交从当前分支上**撤回**，它的改动退回**暂存区**，
/// 工作区文件一个字节都不动。所以这里刻意：
/// - 用 `--soft`（不是 `--mixed` 也不是 `--hard`）—— `--soft` 不碰索引与工作区；
/// - **不做 `ensure_clean`** —— 有未提交改动时撤销提交依然安全（`--soft` 只动 HEAD），
///   拦住它反而挡住「刚提交完发现有东西忘了加，先退回来再说」这个最常见用法；
/// - 不碰远端：本地撤销不会推送任何东西，用户想真的删掉远端提交得自己强推。
///
/// 初始提交（没有父提交）会明确报错：那种情况下「撤销」只能删分支，不是这里的事。
pub fn undo_last_commit(repo: &str) -> Result<UndoCommitResult, AppError> {
    let dir = repo_dir(repo)?;
    let head = GitRunner::run(&dir, &["rev-parse", "--verify", "HEAD"], None, LOCAL_TIMEOUT)?;
    if !head.ok() {
        return Err(AppError::new(ErrCode::GitFailed, "这个分支还没有任何提交").with_detail(head.stderr.clone()));
    }
    let parent = GitRunner::run(&dir, &["rev-parse", "--verify", "HEAD^"], None, LOCAL_TIMEOUT)?;
    if !parent.ok() {
        return Err(AppError::new(ErrCode::GitFailed, "这是初始提交，没有上一条可以退回")
            .with_detail(parent.stderr.clone()));
    }
    let parent_sha = parent.text().trim().to_string();
    // 撤销**之前**把被撤掉的提交信息读出来：`--soft` 之后它就只在 reflog 里了
    let short = GitRunner::run(&dir, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT)?;
    let subject = GitRunner::run(&dir, &["log", "-1", "--format=%s", "HEAD"], None, LOCAL_TIMEOUT)?;
    let full = head.text().trim().to_string();

    let out = GitRunner::run_write(&dir, &["reset", "--soft", parent_sha.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(write_failure(&out, "撤销这次提交失败"));
    }

    // 退回暂存区的文件数（`--soft` 之后索引里就是「被撤掉那条提交 + 原本暂存的东西」）
    let staged = GitRunner::run(&dir, &["diff", "--cached", "--name-only"], None, LOCAL_TIMEOUT)?;
    let restored_files = if staged.ok() { staged.lines().count() as u32 } else { 0 };

    Ok(UndoCommitResult {
        hash: full,
        short_hash: short.text().trim().to_string(),
        subject: subject.text().trim().to_string(),
        new_head: parent_sha,
        restored_files,
    })
}

/// 检出某个提交：`git checkout <hash>`（游离 HEAD）。
///
/// 关掉 git 的 detachedHead 长篇提示，改由前端 toast 说明后果。
pub fn checkout_commit(repo: &str, hash: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let target = require_rev(hash, "提交哈希")?;
    ensure_clean(&dir)?;
    let out = GitRunner::run_write(
        &dir,
        &["-c", "advice.detachedHead=false", "checkout", target],
        None,
        LOCAL_TIMEOUT,
    )?;
    if out.ok() {
        return Ok(());
    }
    Err(write_failure(&out, "检出这个提交失败"))
}

/// 拣选到当前分支：`git cherry-pick <hash>...`（多提交按传入顺序依次拣选）。
///
/// 中途冲突 git 会停在 sequencer 半路状态，`write_failure` 翻成 `OPERATION_CONFLICT`，
/// 用户可继续解决后 `cherry-pick --continue` 或 `--abort` 放弃。
pub fn cherry_pick(repo: &str, hashes: &[String]) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    if hashes.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "没有选中要拣选的提交"));
    }
    let targets = hashes
        .iter()
        .map(|hash| require_rev(hash, "提交哈希").map(str::to_string))
        .collect::<Result<Vec<String>, AppError>>()?;
    ensure_clean(&dir)?;
    let mut args: Vec<&str> = vec!["cherry-pick"];
    args.extend(targets.iter().map(String::as_str));
    let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    let fallback = if targets.len() == 1 {
        "拣选这个提交失败"
    } else {
        "拣选这些提交失败"
    };
    Err(write_failure(&out, fallback))
}

/// 把选中的连续提交压缩成一条新提交：`reset --soft <oldest>^` + `commit -m <message>`。
///
/// 约束（全部在写入前校验，任何一条不满足都直接拒绝，不做半套操作）：
/// 1. `hashes` 至少两条，按列表行序（**新 → 旧**）传入；
/// 2. 最新一条必须是当前 HEAD —— 不然 `reset --soft` 会把 HEAD 拉走、丢掉别的分支；
/// 3. 必须是连续单亲父子链（`hashes[i]` 的父提交正好是 `hashes[i+1]`，且不是 merge）；
/// 4. 最早一条必须有父提交（根提交走不了 `reset --soft`，暂不支持压缩整段历史）；
/// 5. 选中的提交都还没推送到上游（改写已推送历史会与远端分叉）。
///
/// 工作区保持干净（与回滚 / 拣选同一道 `ensure_clean`）：否则 `--soft` 之后
/// `commit` 会把用户暂存区里没打算提交的改动一起并进去。
pub fn squash_commits(repo: &str, hashes: &[String], message: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let subject = message.trim();
    if subject.is_empty() {
        return Err(AppError::new(ErrCode::GitFailed, "新的提交信息不能为空"));
    }
    if hashes.len() < 2 {
        return Err(AppError::new(ErrCode::GitFailed, "至少选中两条提交才能压缩"));
    }
    ensure_clean(&dir)?;
    let targets = hashes
        .iter()
        .map(|hash| require_rev(hash, "提交哈希").map(str::to_string))
        .collect::<Result<Vec<String>, AppError>>()?;

    let head = rev_parse(&dir, "HEAD")?;
    let newest = rev_parse(&dir, &targets[0])?;
    if head != newest {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "只能压缩当前 HEAD 上的提交：选中的最新一条必须是 HEAD",
        ));
    }
    for pair in targets.windows(2) {
        let newer = rev_parse(&dir, &pair[0])?;
        let older = rev_parse(&dir, &pair[1])?;
        // 合并提交有第二个父，压进来会把两条历史线并掉，不在这次能力范围内
        if rev_parse(&dir, &format!("{newer}^2")).is_ok() {
            return Err(AppError::new(ErrCode::GitFailed, "不能压缩合并提交"));
        }
        let parent = rev_parse(&dir, &format!("{newer}^"))?;
        if parent != older {
            return Err(AppError::new(
                ErrCode::GitFailed,
                "选中的提交不是连续的父子链，请只选择一段连续的提交",
            ));
        }
    }
    let oldest = rev_parse(&dir, &targets[targets.len() - 1])?;
    let parent = rev_parse(&dir, &format!("{oldest}^")).map_err(|_| {
        AppError::new(
            ErrCode::GitFailed,
            "不能压缩到初始提交：选中的最早一条没有父提交",
        )
    })?;

    /*
     * 未推送校验：有上游时，选中段里只要有一条是上游的祖先就说明已经推送过了。
     * 没有上游（没配 upstream / 游离 HEAD）视为都能改 —— 这与「修改提交信息」的口径一致。
     */
    if let Ok(upstream) = rev_parse(&dir, "@{u}") {
        for target in &targets {
            let full = rev_parse(&dir, target)?;
            if is_ancestor(&dir, &full, &upstream)? {
                return Err(AppError::new(
                    ErrCode::GitFailed,
                    "选中的提交已经推送过了，压缩会改写已推送的历史",
                ));
            }
        }
    }

    let out = GitRunner::run_write(&dir, &["reset", "--soft", parent.as_str()], None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        return Err(write_failure(&out, "压缩提交失败"));
    }
    let commit = GitRunner::run_write(
        &dir,
        &["commit", "--allow-empty", "-m", subject],
        None,
        LOCAL_TIMEOUT,
    )?;
    if commit.ok() {
        return Ok(());
    }
    // `commit` 失败（例如没配身份）：把 HEAD 拨回压缩前，索引与工作区仍是原样，不留下半成品
    let _ = GitRunner::run_write(&dir, &["reset", "--soft", newest.as_str()], None, LOCAL_TIMEOUT);
    Err(write_failure(&commit, "压缩提交失败"))
}

/// 把某个提交合并进当前分支：`git merge <hash>`。
pub fn merge_commit(repo: &str, hash: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let target = require_rev(hash, "提交哈希")?;
    ensure_clean(&dir)?;
    // `--no-edit`：需要产生合并提交时不打开编辑器
    let out = GitRunner::run_write(&dir, &["merge", "--no-edit", target], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    // **`git merge` 的冲突声明写在 stdout 上**（`CONFLICT (content): …` /
    // `Automatic merge failed; …`），`write_failure` 只读 stderr —— 直接把 `out` 交给它，
    // 冲突会被误判成普通 `GIT_FAILED`，前端就不会进冲突视图（v0.1.0 修正）。
    // 只改这份诊断副本，共享的 `write_failure` 与其它调用点行为不变。
    Err(write_failure(&merged_streams(&out), "合并这个提交失败"))
}

/// 以某个提交为基点变基当前分支：`git rebase <hash>`。
pub fn rebase_onto(repo: &str, hash: &str) -> Result<(), AppError> {
    let dir = repo_dir(repo)?;
    let target = require_rev(hash, "提交哈希")?;
    ensure_clean(&dir)?;
    let out = GitRunner::run_write(&dir, &["rebase", target], None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(());
    }
    Err(write_failure(&out, "变基失败"))
}

/* ================ 10) 合并分支（v0.1.0：侧栏右键「合并到当前分支」） ================ */

/// 某个完整 ref 是否存在（`git rev-parse --verify --quiet`：不存在只给退出码 1）。
///
/// 为什么不用 `git show-ref --verify`：那条在不存在时也退出 1，但**没有** `--quiet`，
/// 要把 stderr 当噪声过滤；`rev-parse --quiet` 是「安静地问一句」的标准写法。
///
/// 退出码 1 是「没有这个 ref」这个**正常答案**，只有 1 以外（128 等）才算真失败 ——
/// 把 128 也当成「不存在」会让「这里不是 Git 仓库」被误报成「分支已被删除」。
fn ref_exists(repo: &Path, full_ref: &str) -> Result<bool, AppError> {
    let out = GitRunner::run(
        repo,
        &["rev-parse", "--verify", "--quiet", full_ref],
        None,
        LOCAL_TIMEOUT,
    )?;
    match out.code {
        0 => Ok(true),
        1 => Ok(false),
        code => Err(AppError::new(ErrCode::GitFailed, "读不到这个仓库的分支列表")
            .with_detail(format!("git rev-parse {full_ref} 退出码 {code}"))),
    }
}

/// `git rev-list --count <range>`；取不到一律给 0。
///
/// 为什么吞掉失败：这几个数字只用于「预览差额」和「快进并入几条」这类**展示**，
/// 为了一条算不准的计数把整次合并拦下来毫无道理 —— HEAD 一定存在时它也不会失败。
fn rev_list_count(repo: &Path, range: &str) -> u32 {
    match GitRunner::run(repo, &["rev-list", "--count", range], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().parse::<u32>().unwrap_or(0),
        _ => 0,
    }
}

/// 当前 HEAD 的短 hash（7 位）；HEAD 不存在（空仓库）时给空串。
fn short_head(repo: &Path) -> String {
    match GitRunner::run(repo, &["rev-parse", "--short", "HEAD"], None, LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out.text().to_string(),
        _ => String::new(),
    }
}

/// 把侧栏里的分支名解析成「能安全传给 git 的 revision」。
///
/// 返回 `(revision, 是否需要用 -m 显式指定提交信息)`。
///
/// 为什么要这一层，而不是把名字直接丢给 `git merge`：
/// 1. **同名 tag 会静默劫持**。仓库里同时有分支 `feat` 与 tag `feat` 时，
///    `git merge feat` 只 warn 一句 `refname 'feat' is ambiguous` 然后**合 tag**：
///    标题变成 `Merge tag 'feat'`，用户以为合的是分支，历史里却记着标签。
///    所以歧义时必须传完整 ref（`refs/heads/feat`）—— 但传完整 ref 后 git 生成的
///    标题会变成 `Merge commit 'refs/heads/feat'`，同样不像话，于是再补一个 `-m`。
///    两者必须成对出现：只传完整 ref 不补 `-m`，标题依然难看。
/// 2. **分支可能已经不在**（侧栏是缓存）。先探一次，才能给出「刷新侧栏再试」
///    这种可操作的提示，而不是把 git 的英文原话丢给用户。
fn merge_target(repo: &Path, name: &str) -> Result<(String, bool), AppError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "没有拿到分支名，刷新侧栏后再试",
        ));
    }
    // 侧栏里远端分支显示成 `origin/feat`，正好等于 `refs/remotes/` 之后的那一段
    let local_ref = format!("refs/heads/{name}");
    let remote_ref = format!("refs/remotes/{name}");
    let full_ref = if ref_exists(repo, &local_ref)? {
        local_ref
    } else if ref_exists(repo, &remote_ref)? {
        remote_ref
    } else {
        return Err(AppError::new(
            ErrCode::GitFailed,
            format!("找不到分支 {name}，可能已被删除，刷新侧栏再试"),
        ));
    };
    // 本地与远端都叫这个名字的极端情况：优先本地（`else if` 已经保证），
    // 此时短名是**不**歧义的 —— 对 git 而言 `feat` 仍然会被 tag 抢，所以照样要判 tag。
    let ambiguous = ref_exists(repo, &format!("refs/tags/{name}"))?;
    if ambiguous {
        Ok((full_ref, true))
    } else {
        Ok((name.to_string(), false))
    }
}

/// 只在同名 tag 歧义时用到的合并标题。
///
/// 文案与 git 自己的默认标题逐字对齐（`Merge branch 'x'` / `Merge remote-tracking
/// branch 'origin/x'`），这样「有没有歧义」不会体现为用户可见的文案差异。
fn merge_message(name: &str, full_ref: &str) -> String {
    if full_ref.starts_with("refs/remotes/") {
        format!("Merge remote-tracking branch '{name}'")
    } else {
        format!("Merge branch '{name}'")
    }
}

/// 合并前的双方差额（只读，**不取写锁**）。
///
/// 刻意**不**做 `ensure_clean`：预览是只读的，工作区脏不脏与「差几条提交」无关 ——
/// 拦住它只会让用户在最需要看清差额的时候（改了一半想先看看）拿不到数字。
/// 真正动手的 [`merge_branch`] 才检查干净。
pub fn merge_preview(repo: &str, name: &str) -> Result<MergePreview, AppError> {
    let dir = repo_dir(repo)?;
    let (rev, _) = merge_target(&dir, name)?;
    Ok(MergePreview {
        ahead: rev_list_count(&dir, &format!("HEAD..{rev}")),
        behind: rev_list_count(&dir, &format!("{rev}..HEAD")),
    })
}

/// 把某个分支合并进当前分支：`git merge --no-edit <branch>`。
///
/// 与 [`merge_commit`]（历史右键，按提交 hash 合）是**两个入口**，别合并：
/// 那条按 hash 合出来的标题是 `Merge commit '<40 位 hash>'`，分支入口要的是
/// `Merge branch 'feat'` —— 同一个动作，用户从侧栏点进来想要的记录不是 hash。
///
/// 与 git 语义对齐的两个细节：
/// - **目标就是当前分支**不报错，直接给 `upToDate`（git 也是 `Already up to date`，
///   报错会让「手滑点自己」变成一次吓人的失败）；这条捷径**先于** `ensure_clean`，
///   因为它不会动任何文件，脏工作区不该挡住它；
/// - 冲突**不自动 abort**（与文件头第 1 条硬约定一致）：仓库停在合并中间，
///   前端拿 `OPERATION_CONFLICT` 引导用户去冲突面板，收尾走 `conflict::continue_op`。
pub fn merge_branch(repo: &str, name: &str) -> Result<MergeResult, AppError> {
    let dir = repo_dir(repo)?;
    let (rev, needs_message) = merge_target(&dir, name)?;

    // 1. 游离 HEAD 没有「当前分支」可言：合并结果无处安放，明确拒绝而不是硬做
    let branch = crate::refs::current_branch(&dir);
    if branch.trim().is_empty() || branch == "HEAD" {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "游离 HEAD 上不能合并：先切到一个分支",
        ));
    }

    // 2. 目标就是当前分支 → 已最新。`rev_parse` 失败（空仓库）时退化为空串，
    //    下面的比较自然不成立，交给 git 自己去说 `Already up to date`。
    let head_sha = rev_parse(&dir, "HEAD").unwrap_or_default();
    let target_sha = rev_parse(&dir, &rev).unwrap_or_default();
    if !head_sha.is_empty() && head_sha == target_sha && branch == name.trim() {
        return Ok(MergeResult {
            kind: MergeResult::KIND_UP_TO_DATE.to_string(),
            head: short_head(&dir),
            commits: 0,
        });
    }

    // 3. 会动工作区：沿用现有实现（未跟踪文件也算脏）
    ensure_clean(&dir)?;
    let old = head_sha;

    // 4. `--no-edit`：需要产生合并提交时不打开编辑器（GitRunner 没设 GIT_EDITOR）
    let message = if needs_message {
        Some(merge_message(name.trim(), &rev))
    } else {
        None
    };
    let mut args: Vec<&str> = vec!["merge", "--no-edit"];
    if let Some(text) = message.as_deref() {
        args.push("-m");
        args.push(text);
    }
    args.push(rev.as_str());

    let out = GitRunner::run_write(&dir, &args, None, LOCAL_TIMEOUT)?;
    if !out.ok() {
        // **`git merge` 的冲突声明写在 stdout 上**（`CONFLICT (content): …` /
        // `Automatic merge failed; …`），真正的命令错误才走 stderr —— 只读 stderr 会
        // 把「有冲突」误判成「合并失败」，用户就看不到「去冲突面板处理」的引导。
        // 所以本函数内的文案判断与诊断详情都按「两个流合起来」看。
        let text = format!("{}{}", out.stdout, out.stderr).to_lowercase();
        // 动作内映射，**不动共享的 write_failure**：这两条只在「按分支合并」时说得通，
        // 加到 write_failure 里会让「合并某个提交」也冒出「找不到分支」的怪话。
        if text.contains("not something we can merge") {
            return Err(AppError::new(
                ErrCode::GitFailed,
                format!("找不到分支 {}，可能已被删除，刷新侧栏再试", name.trim()),
            )
            .with_detail(out.stderr.clone()));
        }
        if text.contains("refusing to merge unrelated histories") {
            return Err(
                AppError::new(ErrCode::GitFailed, "这两个分支没有共同的提交历史")
                    .with_detail(out.stderr.clone()),
            );
        }
        // 复用既有兜底（冲突 → OPERATION_CONFLICT / 身份缺失 / 动作兜底）：
        // 把 stdout 并进 stderr 再交给它（见 `merged_streams`），共享的 write_failure 不动。
        // 冲突 → OPERATION_CONFLICT（现场保留），其余按既有兜底
        return Err(write_failure(&merged_streams(&out), "合并这个分支失败"));
    }

    // 5. 结局判定读的是 git 自己说的话：HEAD 有没有动不足以区分
    //    「空合并」与「已最新」（两者都不动 HEAD）。
    let head = short_head(&dir);
    let stdout = out.stdout.to_lowercase();
    if stdout.contains("already up to date") || stdout.contains("already up-to-date") {
        return Ok(MergeResult {
            kind: MergeResult::KIND_UP_TO_DATE.to_string(),
            head,
            commits: 0,
        });
    }
    if stdout.contains("fast-forward") {
        // 快进的条数 = 从合并前的 HEAD 到现在的 HEAD 之间新增的提交数
        let range = if old.is_empty() {
            // 空仓库（HEAD 曾不存在）：这次带进来的是全部提交
            "HEAD".to_string()
        } else {
            format!("{old}..HEAD")
        };
        return Ok(MergeResult {
            kind: MergeResult::KIND_FAST_FORWARD.to_string(),
            head,
            commits: rev_list_count(&dir, &range),
        });
    }
    // 其余成功路径都是「生成了一条合并提交」
    Ok(MergeResult {
        kind: MergeResult::KIND_MERGED.to_string(),
        head,
        commits: 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 在 `repo` 里跑一条 git 命令，失败直接炸测试。
    fn git(repo: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// 单提交列表的简写（批量接口的旧单条用例走它）。
    fn one(hash: &str) -> Vec<String> {
        vec![hash.to_string()]
    }

    /// 造两条提交的临时仓库：c1（a.txt）→ c2（b.txt）。
    ///
    /// 返回 (TempDir, path, c1, c2)。`TempDir` 必须被调用方持有，否则仓库当场被删。
    fn fixture() -> (tempfile::TempDir, String, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "t"]);
        git(repo, &["config", "user.email", "t@e.com"]);
        git(repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-qm", "c1"]);
        std::fs::write(repo.join("b.txt"), "b\n").expect("write");
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-qm", "c2"]);
        let c2 = git(repo, &["rev-parse", "HEAD"]);
        let c1 = git(repo, &["rev-parse", "HEAD~1"]);
        let path = dir.path().to_string_lossy().to_string();
        (dir, path, c1, c2)
    }

    /// 当前 HEAD 的 hash。
    fn head(repo: &Path) -> String {
        git(repo, &["rev-parse", "HEAD"])
    }

    /// 写一个文件并提交（`add -A` 一并管住新增/修改两种情形）。
    fn commit_file(repo: &Path, file: &str, content: &str, message: &str) {
        std::fs::write(repo.join(file), content).expect("write");
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-qm", message]);
    }

    /// 在 `feat` 上写 `count` 条提交（从 `base` 起），写完停在 `feat` 上。
    fn feat_with_commits(repo: &Path, base: &str, count: u32) {
        git(repo, &["checkout", "-q", "-b", "feat", base]);
        for index in 1..=count {
            let file = format!("f{index}.txt");
            commit_file(repo, &file, "x\n", &format!("f{index}"));
        }
    }

    #[test]
    fn create_tag_points_at_the_requested_commit() {
        let (_dir, repo, c1, _c2) = fixture();
        create_tag(&repo, "v1", &c1, None).expect("打标签应成功");

        let target = git(Path::new(&repo), &["rev-list", "-n", "1", "v1"]);
        assert_eq!(target, c1, "标签应指向传入的那个提交");

        let err = create_tag(&repo, "v1", &c1, None).expect_err("同名标签应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("同名标签"), "{}", err.message);
    }

    /// 有说明 → 附注标签：仓库里多出一个 `tag` 对象，说明能原样读回来。
    ///
    /// 判据用 `git cat-file -t`（`tag` vs `commit`）而不是「有没有 `.git/refs/tags`」：
    /// 两种标签都存在同一个 ref 路径下，只有对象类型能区分它们。
    ///
    /// 「没配 user.name / user.email → `COMMIT_IDENTITY_MISSING`」这条**故意不做集成测试**：
    /// 它依赖本机的全局 git 配置，开发机上通常是有身份的，测试只能靠清环境变量去伪造，
    /// 一旦哪天 git 改了提示语就会假红。这条路径由 `error::is_identity_missing` 的
    /// 单测（`fatal: empty ident name` 等字样）与本函数里那次分支判断共同守住。
    #[test]
    fn create_tag_with_message_creates_annotated_tag() {
        let (_dir, repo, c1, _c2) = fixture();
        let dir = Path::new(&repo);

        create_tag(&repo, "v1", &c1, Some("发布 1.0")).expect("建附注标签应成功");

        assert_eq!(git(dir, &["cat-file", "-t", "v1"]), "tag", "有说明时应是附注标签");
        assert_eq!(
            git(dir, &["for-each-ref", "--format=%(contents:subject)", "refs/tags/v1"]),
            "发布 1.0",
            "说明要能读回来（标题）"
        );
        // `-n1` 是给人看的那条路径：附注标签显示的是说明第一行，不是提交标题
        assert!(git(dir, &["tag", "-n1", "v1"]).contains("发布 1.0"));
        // 指向的仍是那个提交：解引用后是 commit，且 hash 一致
        assert_eq!(git(dir, &["cat-file", "-t", "v1^{}"]), "commit");
        assert_eq!(git(dir, &["rev-parse", "v1^{}"]), c1);
    }

    /// 无说明 → 轻量标签，且与改动之前**一模一样**（ref 直接指向 commit）。
    ///
    /// `None` 与 `Some("  ")` 都算「没写说明」：用户在输入框里敲了空格又删干净，
    /// 不该因此变成「附注标签 + 身份缺失报错」。
    #[test]
    fn create_tag_without_message_stays_lightweight() {
        let (_dir, repo, c1, _c2) = fixture();
        let dir = Path::new(&repo);

        create_tag(&repo, "v-none", &c1, None).expect("无说明应建成功");
        create_tag(&repo, "v-blank", &c1, Some("  ")).expect("纯空白说明按无说明处理");

        for name in ["v-none", "v-blank"] {
            assert_eq!(git(dir, &["cat-file", "-t", name]), "commit", "{name} 应是轻量标签");
            let refname = format!("refs/tags/{name}");
            assert_eq!(
                git(dir, &["for-each-ref", "--format=%(objecttype)", refname.as_str()]),
                "commit",
                "{name} 的 ref 应直接指向提交"
            );
            /*
             * 这里**不能**用 `%(contents)` 判「没有说明」：ref 直接指向提交时，
             * `%(contents)` 会退化成那条提交的信息（本例是 `c1`），看起来像「标签带说明」。
             * 轻量标签「没有自己的对象」这件事只有 `cat-file -t` / `%(objecttype)` 说得清。
             */
            let deref = format!("{refname}^{{}}");
            assert_eq!(git(dir, &["rev-parse", deref.as_str()]), c1);
        }
    }

    /// 多行说明是合法的：`-m` 里的换行原样进 tag 对象，不会被 `-m` 合并成一行。
    ///
    /// （git 只在**多次**传 `-m` 时把各段拼成多段；这里是一次 `-m` 里带换行。）
    #[test]
    fn create_tag_accepts_multiline_message() {
        let (_dir, repo, c1, _c2) = fixture();
        let dir = Path::new(&repo);

        create_tag(&repo, "v2", &c1, Some("标题行\n\n正文第二段")).expect("多行说明应建成功");

        assert_eq!(git(dir, &["cat-file", "-t", "v2"]), "tag");
        let body = git(dir, &["for-each-ref", "--format=%(contents)", "refs/tags/v2"]);
        assert!(body.contains("标题行"), "{body}");
        assert!(body.contains("正文第二段"), "{body}");
        assert!(
            git(dir, &["for-each-ref", "--format=%(contents:subject)", "refs/tags/v2"])
                == "标题行",
            "多行说明的标题是第一个非空行"
        );
    }

    /// 以 `-` 开头的名字必须当场拒绝。
    ///
    /// `git tag -l <rev>` 的退出码是 0 —— 不挡的话接口回「成功」，实际上一个标签没建。
    #[test]
    fn create_tag_rejects_dash_prefixed_name() {
        let (_dir, repo, c1, _c2) = fixture();
        let err = create_tag(&repo, "-l", &c1, None).expect_err("前导 - 应被拒绝");
        assert!(err.message.contains("不能以 - 开头"), "{}", err.message);
        // 真去列一遍：一个标签都没有（不是「建了个叫 -l 的标签」）
        let tags = git(Path::new(&repo), &["tag", "--list"]);
        assert!(tags.trim().is_empty(), "不该产生任何标签：{tags}");
    }

    #[test]
    fn create_tag_rejects_empty_name_and_rev() {
        let (_dir, repo, c1, _c2) = fixture();
        assert_eq!(
            create_tag(&repo, "  ", &c1, None).unwrap_err().code,
            ErrCode::GitFailed
        );
        assert_eq!(
            create_tag(&repo, "v1", "", None).unwrap_err().code,
            ErrCode::GitFailed
        );
    }

    #[test]
    fn create_patch_writes_a_patch_file() {
        let (_dir, repo, _c1, c2) = fixture();
        let out_dir = tempfile::tempdir().expect("tempdir");
        let names = create_patch(&repo, &one(&c2), &out_dir.path().to_string_lossy()).expect("导出补丁应成功");
        assert_eq!(names.len(), 1);
        let name = &names[0];
        assert!(name.ends_with(".patch"), "返回的应是补丁文件名：{name}");
        assert!(out_dir.path().join(name).is_file(), "补丁文件应真的落盘");

        let err = create_patch(&repo, &one(&c2), "  ").expect_err("没选目录应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    #[test]
    fn amend_message_rewrites_head_message() {
        let (_dir, repo, _c1, c2) = fixture();
        amend_message(&repo, &c2, "c2（改过）").expect("改提交信息应成功");
        let subject = git(Path::new(&repo), &["log", "-1", "--pretty=%s"]);
        assert_eq!(subject, "c2（改过）");

        assert_eq!(amend_message(&repo, &c2, "   ").unwrap_err().code, ErrCode::GitFailed);
    }

    /// 改**非 HEAD** 的祖先提交：目标信息变了，后缀被重放到改写后的提交上。
    ///
    /// 判据用「提交条数不变 + 两条信息都对 + HEAD 的父提交就是改写后的 c1」，
    /// 不断言 hash（hash 必然变，钉死具体值只会让测试变脆）。
    #[test]
    fn amend_message_rewrites_ancestor_and_replays_descendants() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        let before = git(path, &["rev-list", "--count", "HEAD"]);

        amend_message(&repo, &c1, "c1（改过）").expect("改更早的提交应成功");

        assert_eq!(git(path, &["rev-list", "--count", "HEAD"]), before, "条数应不变");
        // 最新提交仍是 c2 的信息，说明后缀被正确重放
        assert_eq!(git(path, &["log", "-1", "--pretty=%s"]), "c2");
        // HEAD 的父提交就是改写后的 c1
        assert_eq!(git(path, &["log", "-1", "--pretty=%s", "HEAD^"]), "c1（改过）");
        // 工作区仍然干净（rebase 收尾正常）
        assert_eq!(git(path, &["status", "--porcelain"]), "");
    }

    /// `merge-base --is-ancestor` 的「不是祖先」（退出码 1）与「命令失败」（128）必须分开：
    /// 早先一律 `code == 0`，对象不存在时也只会说「这条提交不在当前分支的历史里」。
    #[test]
    fn is_ancestor_separates_false_from_command_failure() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        assert!(is_ancestor(path, &c1, "HEAD").expect("c1 是 HEAD 的祖先"));
        assert!(!is_ancestor(path, "HEAD", &c1).expect("不是祖先也是正常答案"));
        let err = is_ancestor(path, "0000000000000000000000000000000000000000", "HEAD")
            .expect_err("对象不存在属于命令失败");
        assert_eq!(err.code, ErrCode::GitFailed);
    }

    /// 工作区有改动时拒绝改祖先提交：`rebase` 不接受脏工作区，
    /// 而且 detach 会把改动带过去，很容易被 `--amend` 一起吞进提交。
    #[test]
    fn amend_message_of_ancestor_requires_clean_worktree() {
        let (_dir, repo, c1, _c2) = fixture();
        std::fs::write(Path::new(&repo).join("dirty.txt"), "x\n").expect("write");

        let err = amend_message(&repo, &c1, "不该成功").expect_err("工作区脏应失败");
        assert_eq!(err.code, ErrCode::WorktreeDirty);
    }

    /// 不属于当前分支历史的提交：直接拒绝，不去改别人的历史。
    #[test]
    fn amend_message_rejects_commit_outside_current_branch() {
        let (_dir, repo, _c1, _c2) = fixture();
        let path = Path::new(&repo);
        // 造一条游离的提交（不在任何分支上）
        git(path, &["checkout", "-q", "--detach", "HEAD"]);
        std::fs::write(path.join("orphan.txt"), "o\n").expect("write");
        git(path, &["add", "orphan.txt"]);
        git(path, &["commit", "-q", "-m", "orphan"]);
        let orphan = git(path, &["rev-parse", "HEAD"]);
        git(path, &["checkout", "-q", "main"]);

        let err = amend_message(&repo, &orphan, "不该成功").expect_err("非祖先应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("不在当前分支"), "message={}", err.message);
    }

    /// **钉住 git 的语义，别让它悄悄变**：`git commit --amend` 会把**已暂存**的改动
    /// 一起吃进那条提交（工作区里没 `add` 的改动则不会）。这不是 bug，是 `--amend` 的定义，
    /// 也是「改提交信息」和「顺手补一个文件」在 git 里本来是同一件事的原因。
    ///
    /// 保留这条行为而不在后端悄悄加 `--only`：加 `--only` 会让「我以为只是改个错别字，
    /// 结果暂存区的东西没进去」变成新的困惑。要改产品行为，先改这条测试和菜单文案。
    #[test]
    fn amend_message_folds_staged_changes_into_the_commit() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        // c.txt 进暂存区但没提交；d.txt 只在工作区，连 add 都没有
        std::fs::write(path.join("c.txt"), "c\n").expect("write");
        git(path, &["add", "c.txt"]);
        std::fs::write(path.join("d.txt"), "d\n").expect("write");

        amend_message(&repo, &c2, "c2（改了信息）").expect("改提交信息应成功");

        let files = git(path, &["show", "--name-only", "--pretty=format:", "HEAD"]);
        assert!(files.contains("c.txt"), "已暂存的文件应被一起提交：{files}");
        assert!(!files.contains("d.txt"), "没暂存的改动不该被带走：{files}");

        // 提交条数不变（amend 是改写，不是新增）
        assert_eq!(git(path, &["rev-list", "--count", "HEAD"]), "2");
        // 暂存区已清空，只剩未跟踪的 d.txt
        let status = git(path, &["status", "--porcelain"]);
        assert!(status.contains("?? d.txt"), "只剩未跟踪文件：{status}");
        assert!(!status.contains("c.txt"), "c.txt 已被提交：{status}");
    }

    /// `commit_message` 必须返回**全文**（`%B`），不能只给标题。
    ///
    /// 它是「修改提交信息」弹窗的回填数据源：只给标题的话，保存时 `--amend -m`
    /// 会把正文吃掉（列表里的 `Commit.msg` 就是 `%s`，只有标题）。
    #[test]
    fn commit_message_returns_the_full_body() {
        let (dir, repo, _c1, _c2) = fixture();
        let path = Path::new(&repo);
        // 造一条带正文的提交：git commit -m 标题 -m 正文
        std::fs::write(path.join("e.txt"), "e\n").expect("write");
        git(path, &["add", "e.txt"]);
        git(path, &["commit", "-qm", "feat: 带正文", "-m", "正文第一段。\n正文第二段。"]);
        let rev = head(path);

        let message = commit_message(&repo, &rev).expect("读提交信息应成功");
        assert!(message.starts_with("feat: 带正文"), "{message}");
        assert!(message.contains("正文第一段。"), "正文不能丢：{message}");
        assert!(message.contains("正文第二段。"), "多行正文也要在：{message}");
        // 尾部空白被去掉，内容里的空行保留
        assert_eq!(message, message.trim_end());
        assert!(message.contains("\n\n"), "标题与正文之间的空行要保留：{message:?}");

        assert_eq!(commit_message(&repo, " ").unwrap_err().code, ErrCode::GitFailed);
        drop(dir);
    }

    #[test]
    fn revert_commit_adds_an_inverse_commit() {
        let (_dir, repo, _c1, c2) = fixture();
        let before = git(Path::new(&repo), &["rev-list", "--count", "HEAD"]);
        revert_commit(&repo, &one(&c2)).expect("回滚应成功");
        let after = git(Path::new(&repo), &["rev-list", "--count", "HEAD"]);
        assert_eq!(
            before.parse::<u32>().expect("count") + 1,
            after.parse::<u32>().expect("count"),
            "revert 应多出一个提交"
        );
        assert!(!Path::new(&repo).join("b.txt").exists(), "回滚后 b.txt 应被删掉");
    }

    #[test]
    fn reset_to_moves_head_back() {
        let (_dir, repo, c1, _c2) = fixture();
        reset_to(&repo, &c1, ResetMode::Mixed).expect("重置应成功");
        assert_eq!(head(Path::new(&repo)), c1);
    }

    /// `--hard` 不是 `--mixed`：被丢掉那条提交带进工作区的文件必须一起消失。
    ///
    /// 这是「硬重置」四个字的唯一可验证含义 —— 若哪天有人把参数改成 `reset <rev>`，
    /// HEAD 断言仍然会过，只有这条会红。
    #[test]
    fn reset_to_discards_the_worktree_of_the_dropped_commit() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        assert!(path.join("b.txt").is_file(), "前提：c2 带来了 b.txt");

        reset_to(&repo, &c1, ResetMode::Hard).expect("重置应成功");

        assert_eq!(head(path), c1);
        assert!(!path.join("b.txt").exists(), "--hard 应该把 b.txt 一起丢掉");
        assert_eq!(git(path, &["status", "--porcelain"]), "", "重置后工作区应是干净的");
    }

    /// v0.3.1：`--mixed` 只动 HEAD 与索引 —— 被撤掉那条提交带来的文件要留在工作区。
    #[test]
    fn reset_to_mixed_keeps_worktree_files_as_unstaged() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);

        reset_to(&repo, &c1, ResetMode::Mixed).expect("混合重置应成功");

        assert_eq!(head(path), c1);
        assert!(path.join("b.txt").is_file(), "--mixed 不该删除工作区文件");
        // 索引退回到 c1：b.txt 变成「未跟踪」而不是「未暂存」（它从未进过 c1 的索引）
        let status = git(path, &["status", "--porcelain"]);
        assert!(status.contains("?? b.txt"), "b.txt 应退回未跟踪：{status}");
        // a.txt 内容没被动过
        assert_eq!(std::fs::read_to_string(path.join("a.txt")).expect("read"), "a\n");
    }

    /// v0.3.1：硬重置**不**因为未跟踪文件而失败 —— 它只覆盖已跟踪的内容。
    #[test]
    fn reset_to_hard_keeps_untracked_files() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        std::fs::write(path.join("scratch.txt"), "x\n").expect("write");

        reset_to(&repo, &c1, ResetMode::Hard).expect("硬重置不该被未跟踪文件拦住");
        assert!(path.join("scratch.txt").is_file(), "未跟踪文件必须保留");
        assert_eq!(head(path), c1);
    }

    /// 撤销最近一次提交：HEAD 退一步，改动回到**索引**，工作区文件不变。
    #[test]
    fn undo_last_commit_moves_changes_into_the_index() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);

        let result = undo_last_commit(&repo).expect("撤销应成功");

        assert_eq!(result.hash, c2, "返回的是被撤销的那条提交");
        assert_eq!(result.subject, "c2");
        assert_eq!(result.short_hash.len(), 7);
        assert_eq!(head(path), result.new_head, "HEAD 应退到父提交");
        assert_eq!(git(path, &["log", "-1", "--pretty=%s"]), "c1");
        // 改动进了索引：b.txt 处于「已暂存的新增」，工作区文件还在
        assert!(path.join("b.txt").is_file(), "工作区文件不动");
        let status = git(path, &["status", "--porcelain"]);
        assert!(status.starts_with("A  b.txt"), "b.txt 应在暂存区：{status}");
        assert_eq!(result.restored_files, 1);
    }

    /// 初始提交没有父提交 → 明确报错，且不移动 HEAD。
    #[test]
    fn undo_last_commit_rejects_initial_commit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "t"]);
        git(repo, &["config", "user.email", "t@e.com"]);
        git(repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("a.txt"), "a\n").expect("write");
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-qm", "c1"]);
        let before = head(repo);

        let error = undo_last_commit(&repo.to_string_lossy()).expect_err("初始提交应失败");
        assert_eq!(error.code, ErrCode::GitFailed);
        assert!(error.message.contains("初始提交"), "{}", error.message);
        assert_eq!(head(repo), before, "失败不得移动 HEAD");
    }

    /// 独立的脏工作区用例：已跟踪文件的未暂存修改同样算脏。
    #[test]
    fn checkout_commit_rejects_modified_tracked_files() {
        let (_dir, repo, c1, _c2) = fixture();
        std::fs::write(Path::new(&repo).join("a.txt"), "改了一半\n").expect("write");

        let err = checkout_commit(&repo, &c1).expect_err("有未提交改动时不该检出");
        assert_eq!(err.code, ErrCode::WorktreeDirty);
        // 拒绝要发生在动 HEAD 之前：还在 main 上
        assert_eq!(git(Path::new(&repo), &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    }

    #[test]
    fn checkout_commit_enters_detached_head() {
        let (_dir, repo, c1, _c2) = fixture();
        checkout_commit(&repo, &c1).expect("检出提交应成功");
        let out = std::process::Command::new("git")
            .args(["symbolic-ref", "-q", "--short", "HEAD"])
            .current_dir(&repo)
            .output()
            .expect("spawn git");
        assert!(!out.status.success(), "检出提交后应处于游离 HEAD");
    }

    #[test]
    fn dirty_worktree_blocks_destructive_operations() {
        let (_dir, repo, c1, c2) = fixture();
        // 未跟踪文件也算脏：检出时可能被覆盖
        std::fs::write(Path::new(&repo).join("dirty.txt"), "x\n").expect("write");

        // 注意：`reset_to` 从 v0.3.1 起不再被脏工作区拦住（模式由用户在弹窗里选定），
        // 因此不在这张表里。
        for code in [
            revert_commit(&repo, &one(&c2)).unwrap_err().code,
            checkout_commit(&repo, &c1).unwrap_err().code,
            cherry_pick(&repo, &one(&c2)).unwrap_err().code,
            merge_commit(&repo, &c2).unwrap_err().code,
            rebase_onto(&repo, &c1).unwrap_err().code,
        ] {
            assert_eq!(code, ErrCode::WorktreeDirty);
        }
    }

    #[test]
    fn cherry_pick_replays_a_commit_from_another_branch() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // side 从 c1 起一条只加 c.txt 的提交，然后回 main 把它拣过来
        git(path, &["checkout", "-q", "-b", "side", &c1]);
        std::fs::write(path.join("c.txt"), "c\n").expect("write");
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "c3"]);
        let c3 = head(path);
        git(path, &["checkout", "-q", "main"]);

        cherry_pick(&repo, &one(&c3)).expect("拣选应成功");
        assert!(path.join("c.txt").is_file(), "拣选后 c.txt 应出现在 main 上");
        let subject = git(path, &["log", "-1", "--pretty=%s"]);
        assert_eq!(subject, "c3");
    }

    #[test]
    fn cherry_pick_reports_conflict_without_aborting() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        // side 在 a.txt 上写别的内容，制造真实冲突
        git(path, &["checkout", "-q", "-b", "side", &c2]);
        std::fs::write(path.join("a.txt"), "from side\n").expect("write");
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "side: a.txt"]);
        let side = head(path);
        git(path, &["checkout", "-q", "main"]);
        std::fs::write(path.join("a.txt"), "from main\n").expect("write");
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "main: a.txt"]);

        let err = cherry_pick(&repo, &one(&side)).expect_err("冲突应失败");
        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(err.message.contains("有冲突需要手动解决"), "{}", err.message);
        // 冲突现场必须留着（不自动 abort）
        let in_progress = path.join(".git").join("CHERRY_PICK_HEAD");
        assert!(in_progress.is_file(), "冲突后应保留 CHERRY_PICK_HEAD");
    }

    #[test]
    fn merge_and_rebase_work_on_clean_tree() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // side 从 c1 起一条只加 c.txt 的提交（与 main 的 b.txt 不冲突）
        git(path, &["checkout", "-q", "-b", "side", &c1]);
        std::fs::write(path.join("c.txt"), "c\n").expect("write");
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "c3"]);
        let c3 = head(path);

        // main:c2 变基到 c3 之上 → 历史变成 c1 → c3 → c2'
        git(path, &["checkout", "-q", "main"]);
        rebase_onto(&repo, &c3).expect("变基应成功");
        assert!(
            std::process::Command::new("git")
                .args(["merge-base", "--is-ancestor", &c3, "HEAD"])
                .current_dir(path)
                .status()
                .expect("spawn git")
                .success(),
            "变基后 c3 应成为 HEAD 的祖先"
        );

        // 再合并一次：变基后当前分支已包含 c3，merge 是空操作但必须成功
        merge_commit(&repo, &c3).expect("合并应成功");
        assert!(path.join("c.txt").is_file());
        assert!(path.join("b.txt").is_file(), "变基不该丢掉 main 自己的提交");
    }

    /* ==================== v0.1.0：合并分支（按分支名） ==================== */

    /// 快进：目标分支上多出 2 条提交 → `fastForward` 且 `commits == 2`，HEAD 前移。
    ///
    /// 判据钉在「几条」而不是「成功」：快进最容易写错的地方是把条数算成 0 或算成
    /// 两侧差分之和（`--count HEAD...feat`），只有具体条数能抓到。
    #[test]
    fn merge_branch_fast_forwards_and_reports_commit_count() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // feat 从 c1 起两条提交；main 退回 c1 → main 落后 feat 恰好 2 条
        feat_with_commits(path, &c1, 2);
        let feat_tip = head(path);
        git(path, &["checkout", "-q", "main"]);
        git(path, &["reset", "-q", "--hard", &c1]);
        assert_eq!(head(path), c1, "前提：main 现在在 c1");

        let result = merge_branch(&repo, "feat").expect("快进应成功");

        assert_eq!(result.kind, "fastForward");
        assert_eq!(result.commits, 2, "并入的应是 feat 上的那两条提交");
        assert_eq!(head(path), feat_tip, "快进后 HEAD 应指到 feat 的顶端");
        assert_eq!(result.head, feat_tip[..7], "回传的应是合并后的短 hash");
        assert_eq!(result.head.len(), 7);
        assert!(path.join("f2.txt").is_file(), "feat 的文件应落到工作区");
    }

    /// 真合并：双方各有对方没有的提交 → `merged`，`commits == 1`，标题留分支名。
    ///
    /// 标题断言是这条测试的重点：走 hash 的 `merge_commit` 会生成
    /// `Merge commit '<40 位>'`，那正是本功能要避免的形态。
    #[test]
    fn merge_branch_creates_one_merge_commit_named_after_the_branch() {
        let (_dir, repo, _c1, _c2) = fixture();
        let path = Path::new(&repo);
        // feat 从 c2 起加 c.txt；main 再自己加 d.txt → 双方分叉
        git(path, &["checkout", "-q", "-b", "feat"]);
        commit_file(path, "c.txt", "c\n", "feat: c");
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "d.txt", "d\n", "main: d");
        let before = head(path);

        let result = merge_branch(&repo, "feat").expect("合并应成功");

        assert_eq!(result.kind, "merged");
        assert_eq!(result.commits, 1, "真合并只新增那条合并提交");
        assert_ne!(head(path), before);
        assert_eq!(
            git(path, &["log", "-1", "--pretty=%s"]),
            "Merge branch 'feat'",
            "标题应是分支名，不是 hash"
        );
        // 双方的改动都在
        assert!(path.join("c.txt").is_file());
        assert!(path.join("d.txt").is_file());
    }

    /// 目标就是当前分支 → `upToDate`、不报错、不产生提交。
    ///
    /// 脏工作区下也必须给 `upToDate`：这条捷径排在 `ensure_clean` 之前，
    /// 因为它一个文件都不会动 —— 报 `WorktreeDirty` 等于拿「手滑点了自己」惩罚用户。
    #[test]
    fn merge_branch_of_itself_is_up_to_date_even_on_dirty_tree() {
        let (_dir, repo, _c1, _c2) = fixture();
        let path = Path::new(&repo);
        let before = head(path);
        let count_before = git(path, &["rev-list", "--count", "HEAD"]);
        // 未跟踪文件也算脏
        std::fs::write(path.join("dirty.txt"), "x\n").expect("write");

        let result = merge_branch(&repo, "main").expect("合并自己不该报错");

        assert_eq!(result.kind, "upToDate");
        assert_eq!(result.commits, 0);
        assert_eq!(head(path), before, "不该产生提交");
        assert_eq!(git(path, &["rev-list", "--count", "HEAD"]), count_before);
        assert_eq!(result.head, before[..7]);
    }

    /// 目标分支是 HEAD 的祖先（「空合并」）→ 仍是 `upToDate`，不是 `merged`。
    ///
    /// 这条走的是**另一条判定路径**：目标不是当前分支，所以上面那条快捷返回不成立，
    /// 只能靠 git 自己的 `Already up to date.` 认出来。少了它，
    /// 「合一个已经合过的分支」会被错报成 `merged / 1`（而历史里根本没有新提交）。
    #[test]
    fn merge_branch_of_an_ancestor_is_up_to_date() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // old 停在 c1（main 的祖先），main 在 c2
        git(path, &["branch", "old", &c1]);
        let before = head(path);
        let count_before = git(path, &["rev-list", "--count", "HEAD"]);

        let result = merge_branch(&repo, "old").expect("合一个已合过的分支不该报错");

        assert_eq!(result.kind, "upToDate");
        assert_eq!(result.commits, 0);
        assert_eq!(head(path), before, "不该产生提交");
        assert_eq!(git(path, &["rev-list", "--count", "HEAD"]), count_before);
    }

    /// 冲突：返回 `OPERATION_CONFLICT`，且仓库**停在合并中间**（不自动 abort）。
    #[test]
    fn merge_branch_reports_conflict_and_keeps_merge_state() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        git(path, &["checkout", "-q", "-b", "feat", &c2]);
        commit_file(path, "a.txt", "from feat\n", "feat: a.txt");
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "a.txt", "from main\n", "main: a.txt");

        let err = merge_branch(&repo, "feat").expect_err("冲突应失败");

        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(err.message.contains("有冲突需要手动解决"), "{}", err.message);
        assert!(
            path.join(".git").join("MERGE_HEAD").is_file(),
            "冲突后必须留 MERGE_HEAD，前端要靠它认出 merging"
        );
        assert_eq!(crate::conflict::op_kind(path), "merging");
    }

    /// 历史右键的 `merge_commit`（按 hash 合）冲突时也必须给 `OPERATION_CONFLICT`。
    ///
    /// v0.1.0 修正：原实现把 git 的原始结果直接交给 `write_failure`，而 `git merge` 的
    /// `CONFLICT (content): …` 打在 **stdout**、stderr 只剩 hint —— 只读 stderr 的那版
    /// 会把它判成普通 `GIT_FAILED`，前端于是进不了冲突视图，用户只看到一句「合并失败」。
    /// 这条测试就是那个 bug 的回归护栏。
    #[test]
    fn merge_commit_reports_conflict_instead_of_generic_failure() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        git(path, &["checkout", "-q", "-b", "feat", &c2]);
        commit_file(path, "a.txt", "from feat\n", "feat: a.txt");
        let tip = head(path);
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "a.txt", "from main\n", "main: a.txt");

        let err = merge_commit(&repo, &tip).expect_err("冲突应失败");

        assert_eq!(err.code, ErrCode::OperationConflict, "message={}", err.message);
        assert!(
            path.join(".git").join("MERGE_HEAD").is_file(),
            "冲突后必须留 MERGE_HEAD（前端靠它认出 merging）"
        );
        // detail 里要能看到是哪个文件冲突了（那行原文在 stdout）
        let detail = err.detail.unwrap_or_default();
        assert!(detail.to_lowercase().contains("conflict"), "detail={detail}");
        assert!(detail.contains("a.txt"), "detail 应带冲突文件名：{detail}");
    }

    /// 不存在的分支 → 文案点明「找不到分支」，不是 git 的英文原话。
    #[test]
    fn merge_branch_rejects_missing_branch() {
        let (_dir, repo, _c1, _c2) = fixture();

        let err = merge_branch(&repo, "no-such-branch").expect_err("不存在的分支应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("找不到分支"), "{}", err.message);

        // 空名是「侧栏没给数据」，文案不同（刷新侧栏）
        let empty = merge_branch(&repo, "   ").expect_err("空分支名应失败");
        assert_eq!(empty.code, ErrCode::GitFailed);
        assert!(empty.message.contains("没有拿到分支名"), "{}", empty.message);
    }

    /// 同名 tag 歧义：git 默认会**静默合 tag**，后端必须传完整 ref 把它掰回分支。
    ///
    /// 构造：tag `feat` 指向 c2（= main，合它等于「已最新」），分支 `feat` 指向 c1 上的
    /// 一条新提交。若走了 tag，标题会是 `Merge tag 'feat'` 或根本没有提交；
    /// 只有走了分支才会有这一条标题为 `Merge branch 'feat'` 的合并提交。
    #[test]
    fn merge_branch_beats_same_named_tag_ambiguity() {
        let (_dir, repo, c1, c2) = fixture();
        let path = Path::new(&repo);
        git(path, &["tag", "feat", &c2]);
        // 分支 feat 与 tag feat 同名，但指向 c1 起的另一条提交
        feat_with_commits(path, &c1, 1);
        git(path, &["checkout", "-q", "main"]);

        let result = merge_branch(&repo, "feat").expect("有同名 tag 时也必须合并分支");

        assert_eq!(result.kind, "merged", "tag 指向 main，若被劫持会是 upToDate");
        let subject = git(path, &["log", "-1", "--pretty=%s"]);
        assert_eq!(subject, "Merge branch 'feat'", "不能变成 Merge tag：{subject}");
        assert!(path.join("f1.txt").is_file(), "合并的应是分支那一侧的提交");
    }

    /// 预览：构造 3 / 1 的不对称，两个数字都不能反、不能串。
    #[test]
    fn merge_preview_counts_both_sides() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // feat：c1 + 3 条；main：c1 + 1 条（c2）
        feat_with_commits(path, &c1, 3);
        git(path, &["checkout", "-q", "main"]);

        let preview = merge_preview(&repo, "feat").expect("预览应成功");

        assert_eq!(preview.ahead, 3, "HEAD..feat = feat 独有 3 条");
        assert_eq!(preview.behind, 1, "feat..HEAD = main 独有 1 条（c2）");
        // 反向看一眼：从 feat 的视角数字必须对调
        git(path, &["checkout", "-q", "feat"]);
        let flipped = merge_preview(&repo, "main").expect("预览应成功");
        assert_eq!(flipped.ahead, 1);
        assert_eq!(flipped.behind, 3);
    }

    /// 预览不因脏工作区失败（它一个文件都不动）。
    #[test]
    fn merge_preview_works_on_dirty_tree() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        feat_with_commits(path, &c1, 1);
        git(path, &["checkout", "-q", "main"]);
        std::fs::write(path.join("dirty.txt"), "x\n").expect("write");

        let preview = merge_preview(&repo, "feat").expect("脏工作区也要能预览");
        assert_eq!(preview.ahead, 1);
        assert_eq!(preview.behind, 1);
    }

    /// `continue_op`（merging）：解决冲突后收尾必须成功，且提交正文里**没有** `# Conflicts`。
    ///
    /// 这条测试同时钉住「为什么不能用 `git merge --continue`」：GitRunner 没设
    /// `GIT_EDITOR`，`merge --continue` 会去调编辑器然后失败。注释行残留则是
    /// `--cleanup=strip` 的判据 —— 少了它正文里会留一份过时的冲突文件清单。
    #[test]
    fn continue_op_concludes_merge_without_editor_or_conflict_comments() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        git(path, &["checkout", "-q", "-b", "feat", &c2]);
        commit_file(path, "a.txt", "from feat\n", "feat: a.txt");
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "a.txt", "from main\n", "main: a.txt");
        merge_branch(&repo, "feat").expect_err("前提：先制造冲突");

        // 手工解决并标记
        std::fs::write(path.join("a.txt"), "resolved\n").expect("write");
        git(path, &["add", "a.txt"]);

        let state = crate::conflict::continue_op(path).expect("解决完应能收尾");

        assert_eq!(state.kind, "idle", "收尾后应回到 idle");
        assert!(!path.join(".git").join("MERGE_HEAD").exists());
        let body = git(path, &["log", "-1", "--pretty=%B"]);
        assert!(body.starts_with("Merge branch 'feat'"), "正文：{body:?}");
        assert!(!body.contains("# Conflicts"), "冲突注释不该留在提交正文：{body:?}");
        assert!(!body.contains("a.txt"), "冲突文件清单也不该留下：{body:?}");
        // 合并提交必须有两个父提交，否则「收尾」把它变成了普通提交
        assert_eq!(
            git(path, &["log", "-1", "--pretty=%P"]).split_whitespace().count(),
            2,
            "收尾产生的必须是合并提交"
        );
        assert_eq!(std::fs::read_to_string(path.join("a.txt")).expect("read"), "resolved\n");
    }

    /// 冲突还没解决就点「继续」→ `OPERATION_CONFLICT` + 既有文案，且仓库仍停在合并中间。
    #[test]
    fn continue_op_refuses_while_files_are_unresolved() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        git(path, &["checkout", "-q", "-b", "feat", &c2]);
        commit_file(path, "a.txt", "from feat\n", "feat: a.txt");
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "a.txt", "from main\n", "main: a.txt");
        merge_branch(&repo, "feat").expect_err("前提：先制造冲突");

        let err = crate::conflict::continue_op(path).expect_err("未解决不该继续");

        assert_eq!(err.code, ErrCode::OperationConflict);
        assert!(err.message.contains("还有文件没有解决"), "{}", err.message);
        assert!(path.join(".git").join("MERGE_HEAD").is_file(), "失败不得结束合并");
    }

    /* ============== 多选历史右键：批量补丁 / 回滚 / 拣选 ============== */

    /// 多条**连续线性**提交：走一次 `format-patch oldest^..newest`，按旧→新产出，
    /// 文件名编号连续且每个文件都在盘上。
    #[test]
    fn create_patch_exports_a_contiguous_range_in_one_run() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        commit_file(path, "c.txt", "c\n", "c3");
        let c3 = head(path);
        commit_file(path, "d.txt", "d\n", "c4");
        let c4 = head(path);
        let out_dir = tempfile::tempdir().expect("tempdir");
        // 前端按「新 → 旧」传（c2 不是根提交，`c2^` 可解析 → 走区间）
        let revs = vec![c4.clone(), c3.clone(), c2.clone()];
        let names = create_patch(&repo, &revs, &out_dir.path().to_string_lossy()).expect("批量导出应成功");
        assert_eq!(names.len(), 3, "应导出 3 个补丁：{names:?}");
        assert!(names[0].starts_with("0001-"), "{}", names[0]);
        assert!(names[1].starts_with("0002-"), "{}", names[1]);
        assert!(names[2].starts_with("0003-"), "{}", names[2]);
        for name in &names {
            assert!(out_dir.path().join(name).is_file(), "补丁文件应落盘：{name}");
        }
        // 第一封补丁应是最旧的 c2，不是最新的 c4；区间一次生成会带 1/3 编号
        let first = std::fs::read_to_string(out_dir.path().join(&names[0])).expect("read");
        assert!(first.contains("Subject: [PATCH 1/3] c2"), "{first}");
    }

    /// 不连续的提交（跨分支 / 中间漏一条）：逐条 `-1` 导出，只导出选中的那些，
    /// 不会把没选中的提交夹带出来。
    #[test]
    fn create_patch_exports_non_contiguous_commits_one_by_one() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        commit_file(path, "c.txt", "c\n", "c3");
        let c3 = head(path);
        // 只选 c3 与 c1（跳过 c2）
        let revs = vec![c3.clone(), c1.clone()];
        let out_dir = tempfile::tempdir().expect("tempdir");
        let names = create_patch(&repo, &revs, &out_dir.path().to_string_lossy()).expect("非连续导出应成功");
        assert_eq!(names.len(), 2, "只应导出选中的两条：{names:?}");
        let all: String = names
            .iter()
            .map(|name| std::fs::read_to_string(out_dir.path().join(name)).expect("read"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(names[0].starts_with("0001-"), "{}", names[0]);
        assert!(names[1].starts_with("0002-"), "{}", names[1]);
        assert!(all.contains("Subject: [PATCH] c1"), "{all}");
        assert!(all.contains("Subject: [PATCH] c3"), "{all}");
        assert!(!all.contains("Subject: [PATCH] c2"), "没选中的 c2 不能被带出来：{all}");
    }

    /// 多条回滚：按「新 → 旧」顺序传，生成两条反向提交，工作区退回 c0 的状态。
    #[test]
    fn revert_commit_reverts_multiple_commits() {
        let (_dir, repo, c1, c2) = fixture();
        let path = Path::new(&repo);
        let before = git(path, &["rev-list", "--count", "HEAD"]);
        revert_commit(&repo, &vec![c2.clone(), c1.clone()]).expect("批量回滚应成功");
        let after = git(path, &["rev-list", "--count", "HEAD"]);
        assert_eq!(
            before.parse::<u32>().expect("count") + 2,
            after.parse::<u32>().expect("count"),
            "两条提交应生成两条反向提交"
        );
        assert!(!path.join("a.txt").exists(), "c1 加的文件应被回滚掉");
        assert!(!path.join("b.txt").exists(), "c2 加的文件应被回滚掉");
    }

    /// 多条拣选：按「旧 → 新」顺序传，两条提交依次落到当前分支上。
    #[test]
    fn cherry_pick_replays_multiple_commits_in_order() {
        let (_dir, repo, c1, _c2) = fixture();
        let path = Path::new(&repo);
        // side 从 c1 起两条提交 c3 → c4；main 停在 c1
        git(path, &["checkout", "-q", "-b", "side", &c1]);
        commit_file(path, "c.txt", "c\n", "c3");
        let c3 = head(path);
        commit_file(path, "d.txt", "d\n", "c4");
        let c4 = head(path);
        git(path, &["checkout", "-q", "main"]);
        git(path, &["reset", "-q", "--hard", &c1]);

        cherry_pick(&repo, &vec![c3.clone(), c4.clone()]).expect("批量拣选应成功");
        assert!(path.join("c.txt").is_file(), "c3 的文件应落盘");
        assert!(path.join("d.txt").is_file(), "c4 的文件应落盘");
        let subjects = git(path, &["log", "--pretty=%s", "-2"]);
        // log 默认新→旧：后拣选的 c4 在上面
        assert_eq!(subjects.lines().collect::<Vec<_>>(), vec!["c4", "c3"]);
    }


    /* ============== 第二批：压缩提交 ============== */

    /// 压缩连续未推送的 3 条提交（最新是 HEAD）：生成一条新提交，内容不变，条数减少。
    #[test]
    fn squash_commits_merges_contiguous_range_into_one() {
        let (_dir, repo, _c1, c2) = fixture();
        let path = Path::new(&repo);
        commit_file(path, "c.txt", "c\n", "c3");
        let c3 = head(path);
        commit_file(path, "d.txt", "d\n", "c4");
        let c4 = head(path);
        let before_count = git(path, &["rev-list", "--count", "HEAD"]);
        assert_eq!(before_count, "4");

        // 行序新→旧：c4, c3, c2（最早 c2 的父是 c1，可 reset --soft）
        squash_commits(&repo, &vec![c4.clone(), c3.clone(), c2.clone()], "squashed: c2..c4")
            .expect("压缩应成功");

        let after_count = git(path, &["rev-list", "--count", "HEAD"]);
        assert_eq!(after_count, "2", "4 条压成 c1 + 新提交 2 条");
        let subject = git(path, &["log", "-1", "--pretty=%s"]);
        assert_eq!(subject, "squashed: c2..c4");
        assert_ne!(head(path), c4, "压缩会改写历史，hash 应该变");
        // 文件内容都保留
        assert!(path.join("a.txt").is_file());
        assert!(path.join("b.txt").is_file());
        assert!(path.join("c.txt").is_file());
        assert!(path.join("d.txt").is_file());
        // 新提交的父就是 c1
        assert_eq!(git(path, &["rev-parse", "HEAD^"]), git(path, &["rev-parse", &format!("{c2}^")]));
    }

    /// 最新一条不是 HEAD：拒绝，不改动历史。
    #[test]
    fn squash_commits_rejects_when_newest_is_not_head() {
        let (_dir, repo, c1, c2) = fixture();
        let path = Path::new(&repo);
        commit_file(path, "c.txt", "c\n", "c3");
        let before = head(path);
        // 最新选的是 c2（不是 HEAD c3）
        let err = squash_commits(&repo, &vec![c2.clone(), c1.clone()], "x").expect_err("应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("HEAD"), "{}", err.message);
        assert_eq!(head(path), before, "拒绝时不能动 HEAD");
    }

    /// 不连续的选中（跳过 c2 选 c3 + c1）与包含根提交：都拒绝。
    #[test]
    fn squash_commits_rejects_non_contiguous_and_root_range() {
        let (_dir, repo, c1, c2) = fixture();
        let path = Path::new(&repo);
        commit_file(path, "c.txt", "c\n", "c3");
        let c3 = head(path);

        let err = squash_commits(&repo, &vec![c3.clone(), c1.clone()], "x").expect_err("不连续应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("连续"), "{}", err.message);

        // c3 + c2 + c1：最早是根提交 c1，没有父提交可 reset
        let err = squash_commits(&repo, &vec![c3, c2, c1], "x").expect_err("根提交段应失败");
        assert_eq!(err.code, ErrCode::GitFailed);
        assert!(err.message.contains("初始提交"), "{}", err.message);
    }

}
