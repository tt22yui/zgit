//! svn stderr → `ErrCode` 分类表（docs/13 §11.6）。
//!
//! **为什么不复用 `infra::error::classify_stderr`**：那张表认的是 git 的英文串
//! （`not a git repository` / `[rejected]` / `permission denied (publickey)`…）。
//! 把 svn 的 `E155011` 混进去，会让「git 侧的分类」多出一堆永远不会命中的分支，
//! 更糟的是两边共用一个 `conflict` 关键字判定（git 会给 `StashConflict`，
//! svn 该给 `SvnConflict`）。docs/14 §2 的要求是：**`classify_stderr` 不动**，
//! svn 的分类写在这里。
//!
//! 判据全部是**子串**（不是退出码）：svn 的退出码粒度太粗（1 = 什么都可能是），
//! 而 `E1xxxxx` 这类错误号是稳定的契约。

use crate::error::{AppError, ErrCode};

use super::runner::SvnOutput;

/// 工作副本需要升级（docs/13 §11.7：样本未取得，判据写成「任一命中即算」）。
pub fn is_wc_needs_upgrade(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("e155036") || text.contains("svn upgrade")
}

/// 工作副本被锁（`E155004` / `run 'svn cleanup'`）。
pub fn is_wc_locked(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("e155004") || text.contains("run 'svn cleanup'")
}

/// 不是工作副本（`E155007`）。
pub fn is_not_a_wc(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("e155007") || text.contains("is not a working copy")
}

/// 连不上服务器（`E170013` / `E175002` / `E730061` / `Unable to connect`）。
pub fn is_unreachable(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("e170013")
        || text.contains("e175002")
        || text.contains("e730061")
        || text.contains("unable to connect")
}

/// 分类：svn stderr → 错误码（未命中兜底 `SvnFailed`）。
///
/// **顺序有意义**：
/// 1. 先判 out-of-date（`E155011`/`E160028`）—— 它同时带 `E1700xx` 的场合很少，
///    但一旦命中，用户的下一步是「先更新」，比「网络不通」更精确；
/// 2. 再判冲突（`E155015`）；
/// 3. 再判锁（本人锁 / 他人锁分开：一个要 cleanup，一个要找人解锁）；
/// 4. 最后才是「连不上」与「不是工作副本」。
pub fn classify(stderr: &str) -> ErrCode {
    let text = stderr.to_lowercase();

    if is_wc_needs_upgrade(stderr) {
        return ErrCode::SvnWcNeedsUpgrade;
    }
    if text.contains("e155011") || text.contains("e160028") || text.contains("is out of date") {
        return ErrCode::SvnOutOfDate;
    }
    if text.contains("e155015") || text.contains("remains in conflict") {
        return ErrCode::SvnConflict;
    }
    if text.contains("e195022") || text.contains("e160037") || text.contains("is locked in another working copy") {
        return ErrCode::SvnLockedByOther;
    }
    if is_wc_locked(stderr) {
        return ErrCode::SvnWcLocked;
    }
    if text.contains("e200009") || text.contains("is not under version control") {
        // `?` 项混进提交（docs/13 §11.10 实测）：语义上是「路径不在版本控制下」
        return ErrCode::SvnFailed;
    }
    if is_unreachable(stderr) {
        return ErrCode::SvnUnreachable;
    }
    if is_not_a_wc(stderr) {
        // 复用 `NotARepo`（docs/13 §11.6「沿用不新增」）：前端只改文案，码不动
        return ErrCode::NotARepo;
    }
    ErrCode::SvnFailed
}

/// 把一次失败结果包装成 `AppError`（详情里保留 svn 原文，供「查看详细输出」）。
///
/// 与 git 的 `failed_command` 同口径：**与前端文案表重复的码一律给空串**，
/// 由前端 `errorText()` 兜底到 `ERROR_INFO.title`；只有前端表里说不清的才补一句。
pub fn failed(command: &str, out: &SvnOutput) -> AppError {
    let code = classify(&out.stderr);
    let message = match code {
        ErrCode::SvnMissing => "未找到 svn，请先安装 Subversion 命令行客户端",
        ErrCode::SvnWcNeedsUpgrade => "",
        ErrCode::SvnWcLocked => "",
        ErrCode::SvnLockedByOther => "",
        ErrCode::SvnOutOfDate => "",
        ErrCode::SvnConflict => "",
        ErrCode::SvnUnreachable => "",
        ErrCode::SvnNothingToCommit => "",
        ErrCode::SvnExternalsBlocked => "",
        ErrCode::NotARepo => "",
        _ => "svn 命令执行失败",
    };
    AppError::new(code, message).or_detail(format!("svn {command}\n{}", out.stderr.trim_end()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn out(stderr: &str, code: i32) -> SvnOutput {
        SvnOutput { stdout: String::new(), stderr: stderr.to_string(), code }
    }

    /// 判据全部来自 docs/13 §11.6 的表格（「实测」那几行是真的抓到的原文片段）。
    #[test]
    fn classifies_real_stderr_samples() {
        assert_eq!(
            classify("svn: E155011: Commit failed (details follow):\nsvn: E160028: File '/trunk/a.txt' is out of date"),
            ErrCode::SvnOutOfDate
        );
        assert_eq!(
            classify("svn: E155015: Commit failed (details follow):\nsvn: E155015: Aborting commit: 'a.txt' remains in conflict"),
            ErrCode::SvnConflict
        );
        assert_eq!(
            classify("svn: E195022: File 'a.txt' is locked in another working copy"),
            ErrCode::SvnLockedByOther
        );
        assert_eq!(
            classify("svn: E155004: Working copy 'D:/wc' locked.\nsvn: run 'svn cleanup' to remove locks"),
            ErrCode::SvnWcLocked
        );
        assert_eq!(
            classify("svn: E170013: Unable to connect to a repository at URL 'svn://x'\nsvn: E730061: Could not resolve hostname"),
            ErrCode::SvnUnreachable
        );
        assert_eq!(
            classify("svn: E155007: 'D:\\tmp' is not a working copy"),
            ErrCode::NotARepo
        );
        assert_eq!(classify("svn: E200009: 'c.txt' is not under version control"), ErrCode::SvnFailed);
        assert_eq!(classify("something else entirely"), ErrCode::SvnFailed);
    }

    #[test]
    fn upgrade_beats_everything() {
        assert!(is_wc_needs_upgrade(
            "svn: E155036: The working copy at 'D:/wc' is too old (format 29). Please run 'svn upgrade'"
        ));
        assert_eq!(
            classify("svn: E155036: Working copy too old; run 'svn upgrade' first"),
            ErrCode::SvnWcNeedsUpgrade
        );
    }

    #[test]
    fn failure_keeps_stderr_in_detail() {
        let err = failed("commit", &out("svn: E155015: 'a.txt' remains in conflict", 1));
        assert_eq!(err.code, ErrCode::SvnConflict);
        assert!(err.detail.unwrap_or_default().contains("E155015"), "detail 必须保留原文");
    }
}
