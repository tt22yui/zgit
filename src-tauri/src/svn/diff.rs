//! `svn diff` → 既有 `DiffPayload`（docs/13 §11.5 / S-P0-6）。
//!
//! 这一层的全部难点是「把 svn 的文本输出洗成前端 `parseDiffRows` 认得的形状」，
//! 而不是跑命令本身。实测（docs/13 §11.1）：
//!
//! | 实测 | 结论 |
//! |---|---|
//! | 每块以 `Index: <path>` + 一整行 67 个 `=` 开头 | 这两行 `diff.ts` 的 `META_PREFIXES` **不认**，会渲染成两条假正文 → 必须剥掉 |
//! | 二进制（工作副本侧）**输出为空、退出码 0** | 拿不到 `Cannot display` 那句 → 需要「空输出 + 文件存在 + size>0」这条兜底判据 |
//! | 二进制（`-c N`）给 `Cannot display…` + `svn:mime-type = …` | 先判这句话 |
//! | `svn diff -c HEAD` 失败（`-c` 只吃数字） | `object` 非数字时按「工作副本 diff」处理，绝不把 `HEAD` 传给 `-c` |
//!
//! 二进制判定顺序（docs/13 §11.5 四步，逐条实现）：
//! ① diff 文本含 `Cannot display: file marked as a binary type`；
//! ② `svn propget svn:mime-type` 返回非 `text/*`；
//! ③ 本地嗅探前 8192 字节含 `NUL`；
//! ④ 以上都假，但「diff 为空 + 文件存在 + size>0」→ 二进制。
//!
//! v0.4.12 起**接入真正的对比窗口**：本文件只负责「把 svn 的文本洗成 `DiffPayload`」，
//! 开窗 / 去重 / 事件通知复用 `diff_window::open_resolved`（与 git 同一条路）。
//! 建窗失败时它会返回 `window_opened: false`，前端照旧渲染应用内浮层。

use std::path::Path;

use crate::error::{AppError, ErrCode};
use crate::model::models::{DiffPayload, DiffWindowRequest};

use super::runner::SvnRunner;

/// 单次 diff 的文本上限（与 git 侧同量级：超过就截断并置 `truncated`）。
const MAX_BYTES: usize = 5 * 1024 * 1024;
/// 行数上限（`DiffPayload.line_count` 超过它就算截断）。
const MAX_LINES: u32 = 20_000;

/// 算一条 diff 的 payload。`req.repo_path` 是 WC 根（调用方已由 `open_svn_wc` 拿到）。
///
/// **只算数、不开窗**：开窗归 `diff_window::open_resolved`（git 也走那一条）。
pub fn payload(req: &DiffWindowRequest) -> Result<DiffPayload, AppError> {
    let cwd = Path::new(&req.repo_path);
    if !cwd.is_dir() {
        return Err(AppError::path_missing(&req.repo_path));
    }

    /*
     * `-c N` 只在 object 是**纯数字**时使用。
     * 实测 `svn diff -c HEAD` 直接失败（`E205000: Non-numeric change argument`），
     * 所以这里必须自己判，不能把 `HEAD` / `r123` 直接传下去。
     */
    let args = args_for(req);
    // 有 `-c N` 说明是「某次提交的改动」，否则是「工作副本 vs BASE」
    let by_revision = args.iter().any(|arg| arg == "-c");
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();

    let out = SvnRunner::run(cwd, &arg_refs, super::NETWORK_TIMEOUT)?;
    if !out.ok() {
        return Err(SvnRunner::failure("diff", &out));
    }

    let cleaned = strip_index_header(&out.stdout);
    let line_count = cleaned.lines().count() as u32;

    // ---- 二进制判定（§11.5 四步）----
    let size = std::fs::metadata(cwd.join(&req.path)).map(|m| m.len()).unwrap_or(0);
    let binary = is_binary_output(&cleaned)
        || mime_is_binary(cwd, &req.path)
        || sniff_nul(cwd, &req.path)
        || (cleaned.trim().is_empty() && size > 0);

    /*
     * 超过展示上限时的收尾（v0.4.12，与 git 侧 `over_limit` 同口径）。
     *
     * 关键契约：**`truncated = true` 时 `diff_text` 必须是 `None`**
     * （`DiffColumns` 的分支顺序是 `binary > truncated > 空 > 正常`）——
     * 之前这里一边标 truncated 一边塞半截文本，前端只会显示「已省略展示」，
     * 用户反而看不到内容。所以：
     * 1. 还在「整份文件」模式 → 退回 hunk 视图重算一次（递归只有一层）；
     * 2. 已经是最省的视图还超限 → 才是真正的截断（文本置 None）。
     */
    let over_limit = cleaned.len() > MAX_BYTES || line_count > MAX_LINES;
    if over_limit && req.full_context {
        let mut hunk_req = req.clone();
        hunk_req.full_context = false;
        return payload(&hunk_req);
    }
    let truncated = over_limit;
    let full_context = if truncated { false } else { req.full_context };
    let diff_text = if binary || truncated { None } else { Some(cleaned.clone()) };

    let payload = DiffPayload {
        label: "diff".to_string(),
        tab_id: "tab-1".to_string(),
        path: req.path.clone(),
        status: req.status.clone(),
        source: req.source.clone(),
        context_label: req.context_label.clone(),
        diff_text,
        binary,
        byte_size: out.stdout.len() as u64,
        line_count,
        truncated,
        old_label: "BASE".to_string(),
        new_label: if by_revision { "revision".to_string() } else { "工作副本".to_string() },
        ignore_ws: req.ignore_ws,
        full_context,
        // 窗口里的开关说明行据此写 `svn diff -x …`（不再拿 git 的命令糊一份）
        vcs: crate::models::Vcs::Svn,
    };

    Ok(payload)
}

/// 拼 `svn diff` 的参数（纯函数，单测直接吃请求）。
///
/// 三件事都在这里定，别散回 `payload()`：
/// 1. `-c N` 只吃**数字**（`object` 可能是 `HEAD` / `r123`，先归一化）；
/// 2. `-x` 串：忽略空白 → `-w`，全文件上下文 → `-U999999`（两者可并列）；
/// 3. `--` 之后跟路径，避免以 `-` 开头的文件被当成选项。
fn args_for(req: &DiffWindowRequest) -> Vec<String> {
    let rev = req
        .object
        .as_deref()
        .map(|o| o.trim().trim_start_matches('r').to_string())
        .filter(|o| !o.is_empty() && o.chars().all(|c| c.is_ascii_digit()));

    let mut args: Vec<String> = vec!["diff".to_string()];
    if let Some(rev) = rev {
        args.push("-c".to_string());
        args.push(rev);
    }
    let mut ext = String::new();
    if req.ignore_ws {
        ext.push_str(" -w");
    }
    if req.full_context {
        ext.push_str(" -U999999");
    }
    if !ext.is_empty() {
        args.push("-x".to_string());
        args.push(ext.trim().to_string());
    }
    args.push("--".to_string());
    args.push(req.path.clone());
    args
}

/// 剥掉 svn 的 `Index: <path>` + 67 个 `=` 两行（docs/13 §11.1 第一条实测）。
///
/// 只剥**紧跟在 diff 头**（`Index:` 之后那一行全是 `=`）的组合，不误伤正文里
/// 恰好以 `Index:` 开头的行（比如文档里写了个例子）——判据是「下一行全是 `=` 且长度 ≥ 20」。
pub fn strip_index_header(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("Index: ")
            && i + 1 < lines.len()
            && lines[i + 1].len() >= 20
            && lines[i + 1].chars().all(|c| c == '=')
        {
            i += 2;
            continue;
        }
        out.push_str(line);
        out.push('\n');
        i += 1;
    }
    // 保留末尾换行（前端按行解析，丢掉不影响；这里统一成一个 \n）
    out
}

/// ① 文本里带 `Cannot display` 那句即二进制。
fn is_binary_output(text: &str) -> bool {
    text.contains("Cannot display: file marked as a binary type")
}

/// ② `svn propget svn:mime-type`：非 `text/*` 即二进制。
fn mime_is_binary(cwd: &Path, path: &str) -> bool {
    let out = match SvnRunner::run(cwd, &["propget", "svn:mime-type", "--", path], super::LOCAL_TIMEOUT) {
        Ok(out) if out.ok() => out,
        _ => return false,
    };
    let mime = out.text().trim();
    if mime.is_empty() {
        // 没有 svn:mime-type 属性 = 按文本处理（svn 自己的默认也这样）
        return false;
    }
    !mime.to_lowercase().starts_with("text/")
}

/// ③ 本地嗅探：前 8192 字节含 `NUL` 即二进制（与 git 侧 `is_binary_text` 同判据）。
fn sniff_nul(cwd: &Path, path: &str) -> bool {
    use std::io::Read;
    let full = cwd.join(path);
    let Ok(mut file) = std::fs::File::open(full) else {
        return false;
    };
    let mut buf = vec![0u8; 8192];
    let Ok(n) = file.read(&mut buf) else {
        return false;
    };
    buf[..n].contains(&0)
}

/// `svn diff` 是不是「这条命令本身不可用」（供命令层区分 `SvnFailed` 与其它）。
pub fn is_failed(out: &super::runner::SvnOutput) -> bool {
    !out.ok() && !out.stderr.trim().is_empty()
}

/// 占位：把错误码补齐（M0 只用到上面两条，这里留给 M1 的 diff 相关错误）。
pub fn not_supported() -> AppError {
    AppError::new(ErrCode::SvnFailed, "这个 diff 来源在 M0 还不支持")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// docs/13 §11.1：`Index:` + 67 个 `=` 这两行必须被剥掉，否则前端会渲染成两条假正文。
    #[test]
    fn strips_index_and_equals_separator() {
        let text = "Index: docs/readme.md\n\
                    ===================================================================\n\
                    --- docs/readme.md\t(revision 3)\n\
                    +++ docs/readme.md\t(working copy)\n\
                    @@ -1 +1 @@\n\
                    -old\n\
                    +new\n";
        let cleaned = strip_index_header(text);
        assert!(!cleaned.contains("Index: "), "Index 行必须消失：{cleaned}");
        assert!(!cleaned.contains("====="), "分隔行必须消失：{cleaned}");
        assert!(cleaned.starts_with("--- docs/readme.md"), "正文从 --- 开始：{cleaned}");
        assert!(cleaned.contains("@@ -1 +1 @@"));
    }

    /// 正文里恰好以 `Index:` 开头、但下一行不是 `=` 的行**不许**被吃掉。
    #[test]
    fn keeps_prose_lines_that_start_with_index() {
        let text = "Index: doc.txt\n==========\n+Index: 这不是头，是正文\n";
        let cleaned = strip_index_header(text);
        assert!(cleaned.contains("+Index: 这不是头"), "正文里的 Index 行要留着：{cleaned}");
    }

    #[test]
    fn detects_binary_by_cannot_display() {
        assert!(is_binary_output(
            "Index: pic.bin\n=====\nCannot display: file marked as a binary type.\nsvn:mime-type = application/octet-stream\n"
        ));
        assert!(!is_binary_output("@@ -1 +1 @@\n-a\n+b\n"));
    }

    fn req_with(object: Option<&str>, ignore_ws: bool, full_context: bool) -> DiffWindowRequest {
        DiffWindowRequest {
            repo_path: "D:/wc".to_string(),
            path: "a.txt".to_string(),
            status: "M".to_string(),
            source: crate::model::models::DiffSource::WorktreeUnstaged,
            object: object.map(str::to_string),
            context_label: String::new(),
            ignore_ws,
            full_context,
        }
    }

    /// v0.4.12：两个开关必须真的传给 `svn diff`（之前只是塞进 payload，点了没反应）。
    #[test]
    fn args_pass_ignore_ws_and_full_context_to_svn() {
        assert_eq!(
            args_for(&req_with(None, false, false)),
            vec!["diff", "--", "a.txt"],
            "两个开关都关时不写 -x"
        );
        assert_eq!(
            args_for(&req_with(None, true, false)),
            vec!["diff", "-x", "-w", "--", "a.txt"]
        );
        assert_eq!(
            args_for(&req_with(None, false, true)),
            vec!["diff", "-x", "-U999999", "--", "a.txt"]
        );
        assert_eq!(
            args_for(&req_with(None, true, true)),
            vec!["diff", "-x", "-w -U999999", "--", "a.txt"],
            "两个一起开要拼成同一串"
        );
    }

    /// `-c` 只吃数字：`r7` 归一化成 `7`，`HEAD` / 空串一律当成「工作副本 diff」。
    #[test]
    fn args_only_pass_numeric_revisions() {
        assert_eq!(args_for(&req_with(Some("r7"), false, false)), vec!["diff", "-c", "7", "--", "a.txt"]);
        assert_eq!(args_for(&req_with(Some(" 12 "), false, false)), vec!["diff", "-c", "12", "--", "a.txt"]);
        assert_eq!(args_for(&req_with(Some("HEAD"), false, false)), vec!["diff", "--", "a.txt"]);
        assert_eq!(args_for(&req_with(Some(""), false, false)), vec!["diff", "--", "a.txt"]);
    }

    /// 真实工作副本（存在才跑）：工作副本侧 diff 要能被洗成 `--- / +++` 开头。
    #[test]
    fn reads_real_wc_diff_when_present() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tmp/svn-probe/wc");
        if !root.is_dir() {
            return;
        }
        // a.txt 在这份夹具里是 modified
        let req = DiffWindowRequest {
            repo_path: root.to_string_lossy().to_string(),
            path: "a.txt".to_string(),
            status: "M".to_string(),
            source: crate::model::models::DiffSource::WorktreeUnstaged,
            object: None,
            context_label: "工作区".to_string(),
            ignore_ws: false,
            full_context: true,
        };
        match payload(&req) {
            Ok(result) => {
                assert_eq!(result.path, "a.txt");
                if let Some(text) = result.diff_text {
                    assert!(text.contains("@@"), "应有 hunk 头：{text}");
                    assert!(!text.contains("Index: "), "Index 头必须剥掉");
                }
            }
            // 也允许「这份夹具没有改动」：不把测试做脆
            Err(e) => assert!(e.code == ErrCode::SvnFailed, "unexpected: {:?}", e),
        }
    }
}
