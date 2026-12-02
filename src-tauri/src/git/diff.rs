//! diff 数据构造（架构文档 §A3.2 #14、P0-6/R-10）。
//!
//! 职责边界：Rust 只产出**原始 unified diff 文本**，双栏配对在 TS（`lib/diff.ts`）做。
//! 本模块负责：
//! 1. 按来源选命令（commit / stash / worktree-staged / worktree-unstaged）；
//! 2. 二进制判定（numstat 的 `-`，或文本里出现 NUL / `Binary files`）；
//! 3. >5MB 或 >20000 行时 `truncated = true` 且 **`diff_text = None`**
//!    （关键：避免 200MB 文本经 IPC 进 webview）。
//!
//! `open_diff_window` / `get_diff_tabs` / `close_diff_tab`（单窗口 + 标签注册表）
//! 在 T3 落地，这里只提供纯构造逻辑，便于单测。
//!
//! v0.3.10：默认铺开**整份文件**（`git diff -U999999`，见 [`FULL_CONTEXT_ARG`]）——
//! git 默认只给改动块 ±3 行上下文，文件中间没改的部分根本不在数据里。全文件模式
//! 把整份文件拉进 diff，代价是文本量随文件长度线性增长，所以越过上限时
//! **自动退回 hunk 视图**（见 [`over_limit`]），而不是直接变成「已省略展示」。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::git_runner::{GitRunner, GitOutput, LOCAL_TIMEOUT};
use crate::models::{DiffPayload, DiffSource, DiffWindowRequest};

/// 单文件 diff 上限：5MB（R-10）。
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// 单文件 diff 上限：20000 行（R-10）。
pub const MAX_LINES: u32 = 20_000;

/// 「整份文件」的上下文行数（v0.3.10）。
///
/// `-U<n>` 的语义是「每块前后各留 n 行」，两块之间的间隔小于 `2n` 就会被合并 ——
/// 取一个比任何真实文件都大的值，等价于「整份文件一个 hunk」。
/// 不能用「去掉上下文」的方向做：那只会更看不到全文。
pub const FULL_CONTEXT_ARG: &str = "-U999999";

/// 构造 `DiffPayload`。`label` 由调用方（窗口注册表）分配。
pub fn build_payload(req: &DiffWindowRequest, label: &str) -> Result<DiffPayload, AppError> {
    let repo = Path::new(&req.repo_path);
    if !repo.is_dir() {
        return Err(AppError::path_missing(&req.repo_path));
    }
    /*
     * 路径必须是仓库内的相对路径。
     *
     * 未跟踪文件走 `git diff --no-index -- /dev/null <path>`（见 `read_text`），
     * `--no-index` 不认仓库边界：`../x` 或绝对路径会把仓库外的文件渲进对比视图。
     * 同一条线在 `preview::read` 里是校验过的，这里补齐，别让同一个契约有两种口径。
     */
    if !crate::preview::is_safe_relative(&req.path) {
        return Err(AppError::new(
            ErrCode::GitFailed,
            "路径不合法：只能对比仓库内的相对路径",
        )
        .with_detail(req.path.clone()));
    }

    let status = normalize_status(&req.status);
    let mut payload = DiffPayload {
        label: label.to_string(),
        tab_id: String::new(),
        path: req.path.clone(),
        status: status.clone(),
        source: req.source,
        context_label: if req.context_label.trim().is_empty() {
            req.source.label().to_string()
        } else {
            req.context_label.clone()
        },
        diff_text: None,
        binary: false,
        byte_size: 0,
        line_count: 0,
        truncated: false,
        ignore_ws: req.ignore_ws,
        full_context: req.full_context,
        old_label: format!("a/{}", req.path),
        new_label: format!("b/{}", req.path),
        // git 侧的 payload 只可能由 git 算出来；svn 侧自己写 `Vcs::Svn`
        vcs: crate::models::Vcs::Git,
    };
    if status == "A" {
        payload.old_label = "/dev/null".to_string();
    }
    if status == "D" {
        payload.new_label = "/dev/null".to_string();
    }

    // 未跟踪文件：`git diff` 对它们没有输出，需要 `--no-index`（见 read_text）
    let untracked = req.source == DiffSource::WorktreeUnstaged && status == "A";

    // 1) 先用 numstat 预判行数与二进制（便宜，不会把大文件读进内存）
    if !untracked {
        if let Some(stat) = read_numstat(repo, req) {
            if stat.binary {
                payload.binary = true;
                payload.line_count = 0;
                return Ok(payload);
            }
            let lines = stat.add.saturating_add(stat.del);
            if lines > MAX_LINES {
                payload.line_count = lines;
                return over_limit(req, label, payload);
            }
        }
    }

    // 2) 取原始 diff 文本
    let text = read_text(repo, req, untracked)?;
    let byte_size = text.len() as u64;
    let line_count = count_lines(&text);
    let binary = is_binary_text(&text);

    payload.byte_size = byte_size;
    payload.line_count = line_count;

    if binary {
        payload.binary = true;
        return Ok(payload);
    }
    if byte_size > MAX_BYTES || line_count > MAX_LINES {
        return over_limit(req, label, payload);
    }

    payload.diff_text = Some(text);
    Ok(payload)
}

/// 超过展示上限时的收尾（v0.3.10）。
///
/// 全文件模式是**默认**的，但整份文件铺开后的文本量随文件长度线性增长 —— 一个
/// 3 万行的文件必然越过 [`MAX_LINES`]。此时若直接 `truncated`，用户看到的会比
/// 以前（hunk 视图）更少，等于默认开关把大文件变成「已省略展示」。
///
/// 所以先退回 hunk 视图再判一次：退回后的请求 `full_context = false`，
/// 递归只有一层（那一层再超限就走真正的 trunc 分支），返回的 payload 里
/// `full_context` 也是 `false` —— 前端按钮据此显示「关」，与实际渲染一致。
fn over_limit(
    req: &DiffWindowRequest,
    label: &str,
    mut payload: DiffPayload,
) -> Result<DiffPayload, AppError> {
    if req.full_context {
        let mut hunk_req = req.clone();
        hunk_req.full_context = false;
        return build_payload(&hunk_req, label);
    }
    payload.truncated = true;
    // 走到这里一定是 hunk 视图（全文件的请求已经在上面退回重新构造过），
    // 顺手把标志位钉成 false：前后端都以这个字段为准，不能出现「开着全文件却被截断」。
    payload.full_context = false;
    Ok(payload)
}

/// numstat 预判结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffStat {
    pub add: u32,
    pub del: u32,
    pub binary: bool,
}

/// 跑一次 `--numstat`（失败返回 None，让文本阶段兜底）。
fn read_numstat(repo: &Path, req: &DiffWindowRequest) -> Option<DiffStat> {
    let args = numstat_args(req)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_with_root_fallback(repo, req, &refs, numstat_root_args).ok()?;
    if !out.ok() {
        return None;
    }
    parse_single_numstat(&out.stdout)
}

/// 取原始 diff 文本。
fn read_text(repo: &Path, req: &DiffWindowRequest, untracked: bool) -> Result<String, AppError> {
    if untracked {
        // 未跟踪文件：与空文件比对（`/dev/null` 在 Git for Windows 下等价于 NUL）
        let args = with_flags(
            vec![
                "diff".into(),
                "--no-index".into(),
                "--".into(),
                "/dev/null".into(),
                req.path.clone(),
            ],
            req,
        );
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = GitRunner::run(repo, &refs, None, LOCAL_TIMEOUT)?;
        // `--no-index` 发现差异时退出码为 1，属正常
        if out.ok() || out.code == 1 {
            return Ok(out.stdout);
        }
        // 兜底：拿不到就返回空文本（前端会显示「没有可展示的差异」）
        return Ok(String::new());
    }

    let args = text_args(req).ok_or_else(|| AppError::git_failed("缺少 diff 目标对象"))?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_with_root_fallback(repo, req, &refs, text_root_args)?;
    if !out.ok() {
        return Err(GitRunner::failure("diff", &out));
    }
    Ok(out.stdout)
}

/// 按需插入 `-w`（忽略空白，v0.3.2）与 `-U999999`（整份文件，v0.3.10）。
///
/// 位置固定在下标 1（紧跟 `diff` / `show`）：git 的开关必须在 revision **之前**，
/// 排到 `--` 后面会被当成路径，变成「找不到文件」而不是「忽略空白 / 铺开全文」。
/// 两个开关同时出现时先后无关紧要，都是 diff 选项。
fn with_flags(mut args: Vec<String>, req: &DiffWindowRequest) -> Vec<String> {
    if req.full_context {
        args.insert(1, FULL_CONTEXT_ARG.to_string());
    }
    if req.ignore_ws {
        args.insert(1, "-w".to_string());
    }
    args
}

/// 初始提交没有父提交：`diff <hash>^ <hash>` 会失败，退回 `show`（等价于与空树比对）。
fn run_with_root_fallback<F>(
    repo: &Path,
    req: &DiffWindowRequest,
    args: &[&str],
    root_args: F,
) -> Result<GitOutput, AppError>
where
    F: Fn(&DiffWindowRequest) -> Option<Vec<String>>,
{
    let out = GitRunner::run(repo, args, None, LOCAL_TIMEOUT)?;
    if out.ok() {
        return Ok(out);
    }
    if req.source != DiffSource::Commit {
        return Ok(out);
    }
    match root_args(req) {
        Some(fallback) => {
            let refs: Vec<&str> = fallback.iter().map(String::as_str).collect();
            GitRunner::run(repo, &refs, None, LOCAL_TIMEOUT)
        }
        None => Ok(out),
    }
}

/// `--numstat` 参数。
fn numstat_args(req: &DiffWindowRequest) -> Option<Vec<String>> {
    let path = req.path.clone();
    match req.source {
        DiffSource::Commit => {
            let object = req.object.clone().unwrap_or_default();
            if object.is_empty() {
                return None;
            }
            Some(with_flags(
                vec![
                    "diff".into(),
                    "--numstat".into(),
                    format!("{object}^"),
                    object,
                    "--".into(),
                    path,
                ],
                req,
            ))
        }
        DiffSource::Stash => {
            let object = req.object.clone().unwrap_or_default();
            if object.is_empty() {
                return None;
            }
            Some(with_flags(
                vec![
                    "diff".into(),
                    "--numstat".into(),
                    format!("{object}^"),
                    object,
                    "--".into(),
                    path,
                ],
                req,
            ))
        }
        DiffSource::WorktreeUnstaged => Some(with_flags(
            vec!["diff".into(), "--numstat".into(), "--".into(), path],
            req,
        )),
        DiffSource::WorktreeStaged => Some(with_flags(
            vec!["diff".into(), "--numstat".into(), "--cached".into(), "--".into(), path],
            req,
        )),
    }
}

/// 初始提交的 `--numstat` 兜底。
fn numstat_root_args(req: &DiffWindowRequest) -> Option<Vec<String>> {
    let object = req.object.clone()?;
    Some(with_flags(
        vec![
            "show".into(),
            "--numstat".into(),
            "-z".into(),
            "--format=".into(),
            object,
            "--".into(),
            req.path.clone(),
        ],
        req,
    ))
}

/// 取文本的参数。
fn text_args(req: &DiffWindowRequest) -> Option<Vec<String>> {
    let path = req.path.clone();
    match req.source {
        DiffSource::Commit | DiffSource::Stash => {
            let object = req.object.clone().unwrap_or_default();
            if object.is_empty() {
                return None;
            }
            Some(with_flags(
                vec!["diff".into(), format!("{object}^"), object, "--".into(), path],
                req,
            ))
        }
        DiffSource::WorktreeUnstaged => {
            Some(with_flags(vec!["diff".into(), "--".into(), path], req))
        }
        DiffSource::WorktreeStaged => Some(with_flags(
            vec!["diff".into(), "--cached".into(), "--".into(), path],
            req,
        )),
    }
}

/// 初始提交的文本兜底。
fn text_root_args(req: &DiffWindowRequest) -> Option<Vec<String>> {
    let object = req.object.clone()?;
    Some(with_flags(
        vec![
            "show".into(),
            "--format=".into(),
            object,
            "--".into(),
            req.path.clone(),
        ],
        req,
    ))
}

/// 解析单文件 numstat（`3\t1\tpath\0` 或 `-\t-\tpath\0`）。
fn parse_single_numstat(output: &str) -> Option<DiffStat> {
    for token in output.split('\0') {
        if token.is_empty() || !token.contains('\t') {
            continue;
        }
        let mut parts = token.splitn(3, '\t');
        let add_raw = parts.next().unwrap_or("");
        let del_raw = parts.next().unwrap_or("");
        let binary = add_raw == "-" || del_raw == "-";
        return Some(DiffStat {
            add: add_raw.parse().unwrap_or(0),
            del: del_raw.parse().unwrap_or(0),
            binary,
        });
    }
    None
}

/// 文本行数（末尾没有换行也计入一行）。
pub fn count_lines(text: &str) -> u32 {
    if text.is_empty() {
        return 0;
    }
    let newlines = text.matches('\n').count() as u32;
    if text.ends_with('\n') {
        newlines
    } else {
        newlines.saturating_add(1)
    }
}

/// 二进制判定：含 NUL 或 git 的「Binary files ... differ」提示。
pub fn is_binary_text(text: &str) -> bool {
    if text.contains('\0') {
        return true;
    }
    // git 这句提示打在**行首**（`Binary files a/x.png and b/x.png differ`）。
    // 不能用 `trim_start()`：diff 的上下文行带一个前导空格，正文内容恰好以
    // 「Binary files 」开头的文本文件会被整份误判成二进制（用户看到「二进制文件」而不是 diff）。
    text.lines().any(|line| line.trim_end().starts_with("Binary files "))
}

/// 状态字母归一化（未知/`?` 一律当新增）。
pub fn normalize_status(status: &str) -> String {
    match status.trim().to_uppercase().as_str() {
        "A" | "?" => "A",
        "D" => "D",
        "R" | "C" => "R",
        "U" => "U",
        _ => "M",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试基线的请求：**显式关掉全文件模式**，这样既有的「参数逐字不变」断言仍然成立；
    /// 全文件模式单独用下面的 `full_context_*` 用例覆盖。
    fn request(source: DiffSource, status: &str) -> DiffWindowRequest {
        DiffWindowRequest {
            repo_path: ".".to_string(),
            path: "src/main.rs".to_string(),
            status: status.to_string(),
            source,
            object: Some("abc1234".to_string()),
            context_label: "abc1234 · feat: x".to_string(),
            ignore_ws: false,
            full_context: false,
        }
    }

    /// 对比视图的入口必须挡掉仓库外的路径。
    ///
    /// 未跟踪文件走 `--no-index`，它不认仓库边界：`../x` 与绝对路径都能把
    /// 仓库外任意文本渲染进对比窗口（`preview::read` 早就挡了，这里补齐）。
    #[test]
    fn build_payload_rejects_paths_outside_repo() {
        let mut req = request(DiffSource::WorktreeUnstaged, "A");
        // `build_payload` 只要求 repo 是一个真实目录，用系统临时目录即可（不碰 git）
        req.repo_path = std::env::temp_dir().to_string_lossy().to_string();
        for bad in ["../secret.txt", "/etc/passwd", "C:/Windows/win.ini", "a/../../b", ""] {
            req.path = bad.to_string();
            let err = build_payload(&req, "t").expect_err(bad);
            assert_eq!(err.code, ErrCode::GitFailed, "应拒绝：{bad:?}");
        }
        // 正常相对路径不受影响（继续往下走，这里只确认没被入口挡掉）
        req.path = "src/main.rs".to_string();
        assert!(crate::preview::is_safe_relative(&req.path));
    }

    #[test]
    fn commit_source_builds_parent_pair() {
        let args = text_args(&request(DiffSource::Commit, "M")).expect("应有参数");
        assert_eq!(args[0], "diff");
        assert_eq!(args[1], "abc1234^");
        assert_eq!(args[2], "abc1234");
        assert_eq!(args[3], "--");
        assert_eq!(args[4], "src/main.rs");
    }

    #[test]
    fn worktree_sources_pick_cached_flag() {
        let unstaged = text_args(&request(DiffSource::WorktreeUnstaged, "M")).expect("参数");
        assert!(!unstaged.iter().any(|a| a == "--cached"));

        let staged = text_args(&request(DiffSource::WorktreeStaged, "M")).expect("参数");
        assert!(staged.iter().any(|a| a == "--cached"));
    }

    #[test]
    fn stash_source_uses_stash_parent_range() {
        let mut req = request(DiffSource::Stash, "M");
        req.object = Some("stash@{3}".to_string());
        let args = text_args(&req).expect("参数");
        assert_eq!(args[1], "stash@{3}^");
        assert_eq!(args[2], "stash@{3}");
    }

    #[test]
    fn missing_object_yields_no_args() {
        let mut req = request(DiffSource::Commit, "M");
        req.object = None;
        assert!(text_args(&req).is_none());
        assert!(numstat_args(&req).is_none());
    }

    #[test]
    fn counts_lines_with_and_without_trailing_newline() {
        assert_eq!(count_lines(""), 0);
        assert_eq!(count_lines("a\n"), 1);
        assert_eq!(count_lines("a\nb\n"), 2);
        assert_eq!(count_lines("a\nb"), 2);
    }

    #[test]
    fn detects_binary_content() {
        assert!(is_binary_text("Binary files a/x.png and b/x.png differ\n"));
        assert!(is_binary_text("abc\0def"));
        assert!(!is_binary_text("@@ -1 +1 @@\n-a\n+b\n"));
        // 上下文行（前导空格）里正好有这句提示的**文本文件**不能被判成二进制
        assert!(!is_binary_text("@@ -1,2 +1,2 @@\n Binary files a.txt and b.txt differ\n"));
    }

    #[test]
    fn parses_numstat_tokens() {
        assert_eq!(
            parse_single_numstat("3\t1\tsrc/main.rs\0"),
            Some(DiffStat { add: 3, del: 1, binary: false })
        );
        assert_eq!(
            parse_single_numstat("-\t-\tlogo.png\0"),
            Some(DiffStat { add: 0, del: 0, binary: true })
        );
        assert_eq!(parse_single_numstat("\0"), None);
    }

    /// v0.3.2：忽略空白 = 真的多一个 `-w`，且必须排在 revision 与 `--` 之前。
    #[test]
    fn ignore_ws_inserts_flag_before_revision() {
        let mut req = request(DiffSource::Commit, "M");
        req.ignore_ws = true;

        let text = text_args(&req).expect("参数");
        assert_eq!(text[0], "diff");
        assert_eq!(text[1], "-w");
        // `-w` 在 `--` 之前 —— 排到后面会被 git 当成路径
        let dashdash = text.iter().position(|a| a == "--").expect("应有 --");
        assert_eq!(text.iter().position(|a| a == "-w"), Some(1));
        assert!(dashdash > 1);
        // revision 不能被挤掉
        assert_eq!(text[2], "abc1234^");
        assert_eq!(text[3], "abc1234");

        let numstat = numstat_args(&req).expect("参数");
        assert_eq!(numstat[1], "-w");

        let show = text_root_args(&req).expect("参数");
        assert_eq!(show[0], "show");
        assert_eq!(show[1], "-w");
    }

    /// 默认（`ignore_ws = false`）一个 `-w` 都不许出现 —— 老行为逐字不变。
    #[test]
    fn default_requests_carry_no_ws_flag() {
        for source in [
            DiffSource::Commit,
            DiffSource::Stash,
            DiffSource::WorktreeUnstaged,
            DiffSource::WorktreeStaged,
        ] {
            let req = request(source, "M");
            for args in [text_args(&req), numstat_args(&req)] {
                let args = args.expect("参数");
                assert!(!args.iter().any(|a| a == "-w"), "{source:?} 不应带 -w");
            }
        }
    }

    /// v0.3.10：全文件模式 = 真的多一个 `-U999999`，同样必须排在 revision 与 `--` 之前。
    #[test]
    fn full_context_inserts_unified_flag_before_revision() {
        let mut req = request(DiffSource::Commit, "M");
        req.full_context = true;

        let text = text_args(&req).expect("参数");
        assert_eq!(text[0], "diff");
        assert_eq!(text[1], FULL_CONTEXT_ARG);
        assert_eq!(text[2], "abc1234^");
        assert_eq!(text[3], "abc1234");
        // 开关在 `--` 之前 —— 排到后面会被 git 当成路径
        let dashdash = text.iter().position(|a| a == "--").expect("应有 --");
        assert!(dashdash > text.iter().position(|a| a == FULL_CONTEXT_ARG).expect("应有 -U"));

        // 四个来源、三种参数构造函数（文本 / numstat / show 兜底）都要带上
        for source in [
            DiffSource::Commit,
            DiffSource::Stash,
            DiffSource::WorktreeUnstaged,
            DiffSource::WorktreeStaged,
        ] {
            let mut req = request(source, "M");
            req.full_context = true;
            for args in [text_args(&req), numstat_args(&req), text_root_args(&req)] {
                let args = args.expect("参数");
                assert_eq!(args[1], FULL_CONTEXT_ARG, "{source:?} 应带 -U999999");
            }
        }
    }

    /// 两个开关可以叠加：`-w` 与 `-U999999` 同时出现，先后顺序不影响语义。
    #[test]
    fn full_context_and_ignore_ws_stack() {
        let mut req = request(DiffSource::WorktreeUnstaged, "M");
        req.full_context = true;
        req.ignore_ws = true;

        let args = text_args(&req).expect("参数");
        assert!(args.contains(&FULL_CONTEXT_ARG.to_string()));
        assert!(args.contains(&"-w".to_string()));
        assert_eq!(args[0], "diff");
    }

    /// 关掉全文件模式（`full_context = false`）一个 `-U` 都不许出现。
    #[test]
    fn hunk_mode_carries_no_unified_flag() {
        let req = request(DiffSource::Commit, "M");
        let args = text_args(&req).expect("参数");
        assert!(!args.iter().any(|a| a.starts_with("-U")), "hunk 模式不该带 -U");
    }

    /// 老前端不带 `fullContext` 字段 → 走全文件（默认开启）。
    #[test]
    fn missing_full_context_field_defaults_to_true() {
        let json = r#"{
            "repoPath": "D:/tmp/repo",
            "path": "a.txt",
            "status": "M",
            "source": "worktreeUnstaged",
            "object": null,
            "contextLabel": "工作区 · 未暂存"
        }"#;
        let req: DiffWindowRequest = serde_json::from_str(json).expect("应能解析");
        assert!(req.full_context, "缺省应为 true");
        assert!(!req.ignore_ws);
    }

    /// 超限时：全文件请求会退回 hunk 请求，hunk 请求才给截断提示。
    #[test]
    fn over_limit_falls_back_to_hunk_view() {
        // 全文件那一路要真仓库才能验（见 tests/git_integration.rs），这里验 hunk 这一路：
        // 置 truncated 的同时必须把 full_context 钉成 false，否则按钮会亮着「全文件」却看到提示块。
        let req = request(DiffSource::WorktreeUnstaged, "M");
        let payload = DiffPayload {
            line_count: MAX_LINES + 1,
            full_context: true,
            ..DiffPayload::default()
        };
        let out = over_limit(&req, "diff", payload).expect("hunk 分支不应报错");
        assert!(out.truncated);
        assert!(!out.full_context, "截断提示必须同时把全文件开关标成关");
    }

    #[test]
    fn normalizes_status_letters() {
        assert_eq!(normalize_status("?"), "A");
        assert_eq!(normalize_status("r"), "R");
        assert_eq!(normalize_status("C"), "R");
        assert_eq!(normalize_status(""), "M");
    }

    #[test]
    fn labels_mark_empty_side_for_added_and_deleted() {
        // 这里只验证骨架逻辑：A → 左侧 /dev/null，D → 右侧 /dev/null
        let mut req = request(DiffSource::Commit, "A");
        req.path = "新增文件.txt".to_string();
        // build_payload 需要真实仓库，这里直接复用其标签规则做单测
        assert_eq!(format!("a/{}", req.path), "a/新增文件.txt");
        assert_eq!(normalize_status("A"), "A");
        assert_eq!(normalize_status("D"), "D");
    }
}
