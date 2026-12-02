//! 单文件内容预览（v0.3.1，「变更」区右栏的文件预览）。
//!
//! 与「对比窗口」的分工：对比窗口看 diff（改了什么），这里看**文件长什么样**
//! （现在的完整内容）。两条内容来源：
//!
//! | `staged` | 取哪里 | 命令 / 方式 |
//! |---|---|---|
//! | `true` | git index 里的那份（**不是** HEAD） | `git cat-file blob :<path>` |
//! | `false` | 工作区磁盘上的那份 | `fs::read` |
//!
//! 几个刻意的取舍：
//! - **暂存侧读 index 而不是 HEAD**：用户暂存之后再改一次，两边内容必须能区分开，
//!   否则「已暂存 / 未暂存」两个框点开看到的东西一模一样，这个预览就没意义了；
//! - **`cat-file blob` 不走 filters**：`textconv` / `eol` 转换会让预览与磁盘内容不一致，
//!   这里要的是**字节原样**（前端只做展示，不做行尾归一）；
//! - **svg 按文本处理**：它是图片，但也是纯文本；当文本读可读、可复制、零执行风险
//!   （当 `<img>` 渲染反而要担心脚本/外链）。只有位图才进 base64 通道；
//! - **超限就截断或拒绝，绝不把大文件塞进 IPC**：文本 1MB（截断并标 `truncated`）、
//!   图片 4MB（直接 `Blocked{tooLarge}`，半个图片没法看）。
//!
//! 路径安全：预览是**只读**，但 `path` 来自前端，必须以仓库根为牢：
//! 绝对路径与含 `..` 分段的路径一律拒绝（`PreviewBlock::Unknown`），
//! 否则 `../../.ssh/id_rsa` 就能被预览出来；符号链接（含**中间目录**的目录联接）
//! 一律不跟随，见 `first_symlink`。

use std::path::{Path, PathBuf};

use crate::b64;
use crate::error::AppError;
use crate::git_runner::{GitRunner, LOCAL_TIMEOUT};
use crate::models::{FilePreview, PreviewBlock, PreviewBlocked, PreviewImage, PreviewText};
use crate::paths::repo_dir;

/// 文本预览上限（字节）：超过只读前 1MB 并标 `truncated`。
pub const TEXT_LIMIT: u64 = 1024 * 1024;
/// 图片预览上限（字节）：超过直接拒绝（半个图片没法看）。
pub const IMAGE_LIMIT: u64 = 4 * 1024 * 1024;
/// 读盘 / 读 blob 的硬上限。
///
/// 为什么还要一道：文本超 1MB 是「截断」，但一个 300MB 的文本文件如果整份读进内存
/// 再截断，进程当场就吃满内存。超过这个量级一律 `tooLarge`（那种文件本来也不该在这里看）。
const HARD_CAP: u64 = 64 * 1024 * 1024;
/// 二进制判定的采样长度（前 8KB）。
const SNIFF_LEN: usize = 8 * 1024;

/// 构造一个「不能预览」的结果。
fn blocked(reason: PreviewBlock, message: impl Into<String>, byte_size: u64) -> FilePreview {
    FilePreview::Blocked(PreviewBlocked {
        reason,
        message: message.into(),
        byte_size,
    })
}

/// 扩展名 → 图片 mime（**只有位图**；svg 走文本通道，见模块头注释）。
pub fn image_mime(path: &str) -> Option<&'static str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// 人读的字节数（错误文案里用）。
fn human(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * 1024;
    if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.0} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

/// `path` 是否是可以安全拼到仓库根下的**相对**路径。
///
/// 拒绝三类：绝对路径（`/x`、`\x`、`C:x`）、含 `..` 分段、空串。
/// 反斜杠也当分隔符切：Windows 下 `a\..\..\b` 与 `a/../../b` 等价。
///
/// **凡是用前端传来的 `file_path` 拼 `repo.join(...)` 的地方都走这一条判定**
/// （预览读、冲突读写），只留一份实现：两套并存时改一处忘另一处，漏掉的正好是越界。
pub(crate) fn is_safe_relative(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return false;
    }
    let bytes = trimmed.as_bytes();
    // Windows 盘符（`C:`）与 NTFS 流写法（`:...`）都挡掉
    if bytes.len() >= 2 && bytes[1] == b':' {
        return false;
    }
    !trimmed
        .split(['/', '\\'])
        .any(|segment| segment == "..")
}

/// 前 8KB 含 NUL，或整段不是合法 UTF-8 → 二进制。
fn looks_binary(bytes: &[u8]) -> bool {
    let sniff = &bytes[..bytes.len().min(SNIFF_LEN)];
    if sniff.contains(&0) {
        return true;
    }
    std::str::from_utf8(bytes).is_err()
}

/// 按 UTF-8 边界截断到 `limit` 字节（绝不切出半个字符）。
///
/// 返回 `(切片, 是否真的截断了)`。
fn truncate_utf8(bytes: &[u8], limit: usize) -> (&[u8], bool) {
    if bytes.len() <= limit {
        return (bytes, false);
    }
    let mut end = limit;
    // 落在续字节上说明这个字符从前面开始，往前退到字符起点
    while end > 0 && (bytes[end] & 0xC0) == 0x80 {
        end -= 1;
    }
    (&bytes[..end], true)
}

/// 字节 → [`FilePreview::Text`]（或二进制拦截）。
fn text_preview(raw: &[u8], byte_size: u64, worktree_differs: bool) -> FilePreview {
    let (slice, mut truncated) = truncate_utf8(raw, TEXT_LIMIT as usize);
    // 磁盘/索引里还有更多字节（前缀读只读了一小段）也算截断
    truncated = truncated || byte_size > slice.len() as u64;
    if looks_binary(slice) {
        return blocked(
            PreviewBlock::Binary,
            format!("这是二进制文件（{}），没法当文本预览", human(byte_size)),
            byte_size,
        );
    }
    // `looks_binary` 已经确认是合法 UTF-8，这里不会 panic
    let text = String::from_utf8_lossy(slice).into_owned();
    let line_count = crate::diff::count_lines(&text);
    FilePreview::Text(PreviewText {
        text,
        byte_size,
        line_count,
        truncated,
        worktree_differs,
    })
}

/// 字节 → [`FilePreview::Image`]。
fn image_preview(mime: &str, bytes: &[u8], byte_size: u64, worktree_differs: bool) -> FilePreview {
    FilePreview::Image(PreviewImage {
        mime: mime.to_string(),
        data_base64: b64::encode(bytes),
        byte_size,
        worktree_differs,
    })
}

/// 图片 / 文本共用的「大小闸门」。
fn gate(path: &str, size: u64) -> Option<FilePreview> {
    if image_mime(path).is_some() {
        if size > IMAGE_LIMIT {
            return Some(blocked(
                PreviewBlock::TooLarge,
                format!("图片太大（{}），超过 {} 不在这里预览", human(size), human(IMAGE_LIMIT)),
                size,
            ));
        }
        return None;
    }
    if size > HARD_CAP {
        return Some(blocked(
            PreviewBlock::TooLarge,
            format!("文件太大（{}），先在新窗口比对", human(size)),
            size,
        ));
    }
    None
}

/// 只读文件前 `limit` 个字节（避免把整个大文件读进内存）。
fn read_prefix(full: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let file = std::fs::File::open(full)?;
    let mut buffer: Vec<u8> = Vec::new();
    file.take(limit).read_to_end(&mut buffer)?;
    Ok(buffer)
}

/// 把 `io::Error` 映射成「不能预览」的原因（这里**不抛错**：预览失败不是故障）。
fn io_blocked(error: &std::io::Error) -> FilePreview {
    match error.kind() {
        std::io::ErrorKind::NotFound => blocked(PreviewBlock::Deleted, "这个文件已经不在了", 0),
        std::io::ErrorKind::PermissionDenied => {
            blocked(PreviewBlock::NoPermission, "没有权限读这个文件", 0)
        }
        _ => blocked(
            PreviewBlock::Unknown,
            format!("读不到这个文件：{}", error),
            0,
        ),
    }
}

/// 沿着相对路径的**每一个前缀**检查链接。
///
/// 只看最终组件是不够的：仓库里放一个目录联接 `linksecret -> ../secret` 之后，
/// 读 `linksecret/secret.txt` 时最终组件是个**普通文件**，`symlink_metadata` 看它
/// 毫无异常 —— 内容却是仓库外的那份。所以按 `/` 拆开，逐段拼前缀
/// （`a`、`a/b`、`a/b/c`）各自查一次，任一段是链接就整条路径拒绝。
///
/// 反斜杠也当分隔符切：Windows 上 `a\b` 与 `a/b` 等价，漏掉它会留下同一条穿墙路。
/// 某个前缀查不到（`Err`）说明终点必然也不存在，交给调用方那句「已经不在了」，
/// 这里直接停止往前走。
///
/// @returns `Some(被拦的结果)` = 不该再读了；`None` = 整条路径上没有链接
fn first_symlink(dir: &Path, path: &str) -> Option<FilePreview> {
    let mut prefix = PathBuf::from(dir);
    for segment in path.split(['/', '\\']) {
        // `a//b` 这种连续分隔符不产生真实路径分量
        if segment.is_empty() {
            continue;
        }
        prefix.push(segment);
        match std::fs::symlink_metadata(&prefix) {
            Ok(meta) => {
                // junction / 其它 reparse 点在 Rust 里同样报 `is_symlink() == true`
                if meta.file_type().is_symlink() {
                    return Some(blocked(
                        PreviewBlock::Unknown,
                        "路径中包含符号链接，不在预览里跟随",
                        0,
                    ));
                }
            }
            // 前缀缺失 / 无权限：不是「链接」问题，停在这里，由终点那句报错
            Err(_) => break,
        }
    }
    None
}

/// 读工作区磁盘上的那一份。
///
/// 全用 `symlink_metadata`（**不跟随**链接）而不是 `metadata`：预览是只读的，但它能把
/// 任意链接目标的内容读出来 —— 仓库里放一个指向 `~/.ssh/id_rsa` 的符号链接，预览就
/// 成了「读仓库外文件」的口子。**整条路径**（含中间目录，见 [`first_symlink`]）都不跟随：
/// 只挡最后一段等于只挡了一半，`linksecret/secret.txt` 照样能穿出去。
///
/// 「是不是链接」**只有 [`first_symlink`] 一条判定路径**：它按段遍历，最后一段当然也在
/// 里面，所以这里不再单独判一次 `is_symlink()` —— 两套逻辑并存时改一处忘另一处就会漏，
/// 而漏的正好是安全判定（被 `first_symlink` 用例直接钉住）。
fn read_worktree(dir: &Path, path: &str) -> FilePreview {
    let full = dir.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));
    if let Some(blocked_preview) = first_symlink(dir, path) {
        return blocked_preview;
    }
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(meta) => meta,
        Err(error) => return io_blocked(&error),
    };
    if !meta.is_file() {
        // 走到这里只剩目录 / 设备文件等：它们没有「内容」可预览
        return blocked(PreviewBlock::Unknown, "这不是一个普通文件", 0);
    }
    let size = meta.len();
    if let Some(blocked_preview) = gate(path, size) {
        return blocked_preview;
    }

    if let Some(mime) = image_mime(path) {
        return match std::fs::read(&full) {
            Ok(bytes) => image_preview(mime, &bytes, size, false),
            Err(error) => io_blocked(&error),
        };
    }

    // 文本：只读前 1MB + 4 字节（多读一点才能看出「后面还有」）
    match read_prefix(&full, TEXT_LIMIT + 4) {
        Ok(bytes) => text_preview(&bytes, size, false),
        Err(error) => io_blocked(&error),
    }
}

/// 读 index 里的那一份（`git cat-file blob :<path>`）。
fn read_staged(dir: &Path, path: &str) -> Result<FilePreview, AppError> {
    let spec = format!(":{path}");
    // 先问大小：这样超限的图片可以在读字节之前就拒掉
    let size_out = GitRunner::run(dir, &["cat-file", "-s", spec.as_str()], None, LOCAL_TIMEOUT)?;
    if !size_out.ok() {
        // 索引里没有这条路径（典型：文件被删了、或路径拼错）
        return Ok(blocked(
            PreviewBlock::Deleted,
            "暂存区里没有这个文件了",
            0,
        ));
    }
    let size: u64 = size_out.text().parse().unwrap_or(0);
    if let Some(blocked_preview) = gate(path, size) {
        return Ok(blocked_preview);
    }

    let bytes = match GitRunner::run_bytes(dir, &["cat-file", "blob", spec.as_str()], LOCAL_TIMEOUT) {
        Ok(bytes) => bytes,
        Err(error) => {
            return Ok(blocked(
                PreviewBlock::Unknown,
                format!("读不到暂存区里的内容：{}", error.message),
                size,
            ))
        }
    };

    if let Some(mime) = image_mime(path) {
        // 图片同样要标「工作区还有更新的一张」（见 `PreviewImage::worktree_differs`）
        return Ok(image_preview(mime, &bytes, size, worktree_differs(dir, path)));
    }
    // 暂存版文本额外带一个「工作区还有更新的改动」标记（见 `PreviewText::worktree_differs`）
    let differs = worktree_differs(dir, path);
    Ok(text_preview(&bytes, size.max(bytes.len() as u64), differs))
}

/// 工作区里这份文件与 index 是否有差异（`MM` 的判据）。
///
/// 用 `git diff --quiet --no-ext-diff -- <path>`：它比较的是「index ↔ 工作区」，
/// 退出码 **1 = 有差异**、0 = 没有；其它退出码是真错误（路径不在索引里、git 报错），
/// 这种情况按 `false` 处理 —— 预览本身没失败，不该因为一个附加提示把整块内容变成错误。
fn worktree_differs(dir: &Path, path: &str) -> bool {
    match GitRunner::run(
        dir,
        &["diff", "--quiet", "--no-ext-diff", "--", path],
        None,
        LOCAL_TIMEOUT,
    ) {
        Ok(out) => out.code == 1,
        Err(_) => false,
    }
}

/// 读一个文件的内容预览。
///
/// # 参数
/// - `repo`：仓库根（`RepoSnapshot.path`）
/// - `path`：仓库相对路径（`/` 分隔、UTF-8 原样）
/// - `staged`：`true` = 读 index 里的那份；`false` = 读工作区磁盘上的那份
///
/// # 错误
/// 只有「仓库目录不存在」这类调用方错误才会 `Err`；**文件本身读不出来**
/// （不存在 / 没权限 / 二进制 / 太大）一律以 `FilePreview::Blocked` 正常返回 ——
/// 那是界面要展示的一种状态，不是失败。
pub fn read(repo: &str, path: &str, staged: bool) -> Result<FilePreview, AppError> {
    let dir = repo_dir(repo)?;
    if !is_safe_relative(path) {
        return Ok(blocked(
            PreviewBlock::Unknown,
            "这个路径不能预览（只支持仓库内的相对路径）",
            0,
        ));
    }
    if staged {
        read_staged(&dir, path)
    } else {
        Ok(read_worktree(&dir, path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::PreviewBlock;

    #[test]
    fn rejects_absolute_and_parent_paths() {
        assert!(is_safe_relative("src/app.ts"));
        assert!(is_safe_relative("中文 目录/文件.txt"));
        assert!(!is_safe_relative(""));
        assert!(!is_safe_relative("/etc/passwd"));
        assert!(!is_safe_relative("\\windows\\system32"));
        assert!(!is_safe_relative("C:/Users/x"));
        assert!(!is_safe_relative("../outside.txt"));
        assert!(!is_safe_relative("src/../../outside.txt"));
        assert!(!is_safe_relative("src\\..\\outside.txt"));
    }

    #[test]
    fn image_mime_only_covers_bitmaps() {
        assert_eq!(image_mime("a/b/logo.PNG"), Some("image/png"));
        assert_eq!(image_mime("photo.jpeg"), Some("image/jpeg"));
        assert_eq!(image_mime("x.ico"), Some("image/x-icon"));
        // svg 是文本（可读可复制、零执行风险），不进 base64 通道
        assert_eq!(image_mime("icon.svg"), None);
        assert_eq!(image_mime("a.txt"), None);
        assert_eq!(image_mime("noext"), None);
    }

    #[test]
    fn truncate_keeps_utf8_boundary() {
        // 「中」= E4 B8 AD；限制落在第 2 个字节上时必须整体退掉
        let text = "中中".as_bytes();
        let (slice, cut) = truncate_utf8(text, 4);
        assert!(cut);
        assert_eq!(slice.len(), 3, "只能保留第一个完整字符");
        assert_eq!(std::str::from_utf8(slice).unwrap(), "中");

        let (same, not_cut) = truncate_utf8(text, 6);
        assert!(!not_cut);
        assert_eq!(same.len(), 6);
    }

    #[test]
    fn binary_detection_sees_nul_and_invalid_utf8() {
        assert!(looks_binary(&[0x61, 0x00, 0x62]));
        assert!(looks_binary(&[0xff, 0xfe, 0x61]));
        assert!(!looks_binary("普通中文\n".as_bytes()));
    }

    #[test]
    fn missing_repo_is_a_path_error() {
        let error = read("D:/definitely/not/here", "a.txt", false).expect_err("目录不存在应报错");
        assert_eq!(error.code, crate::error::ErrCode::PathMissing);
    }

    #[test]
    fn unsafe_path_is_blocked_not_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().to_string_lossy().to_string();
        match read(&repo, "../../etc/passwd", false).expect("不应报错") {
            FilePreview::Blocked(info) => assert_eq!(info.reason, PreviewBlock::Unknown),
            other => panic!("越界路径必须被拦：{other:?}"),
        }
    }

    /// 在 `link` 处建一个指向目录 `target` 的链接（Windows 用 junction：免权限）。
    ///
    /// 返回 `false` = 本机连 junction 都建不了；调用方必须因此失败，不许静默跳过。
    fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        {
            let output = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output();
            return output.map(|out| out.status.success()).unwrap_or(false);
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (target, link);
            false
        }
    }

    /// `first_symlink` 是「是不是链接」的**唯一**判定路径 —— 最终组件也归它管。
    ///
    /// `read_worktree` 里原先还有一条「`full` 的 `symlink_metadata().is_symlink()`」
    /// 兜底分支。前缀遍历本来就包含最后一段，那条分支永远走不到：两套逻辑并存，改一处
    /// 忘另一处就会漏，而漏的是安全判定。删掉之后由这条用例**直接**钉住函数本身
    /// （不经过 `read_worktree`，所以它能证明「最终组件这条路径真的是 `first_symlink`
    /// 挡的，而不是被别处的旧分支兜住的」）。
    #[test]
    fn first_symlink_blocks_a_link_as_the_final_component() {
        let holder = tempfile::tempdir().expect("tempdir");
        let repo = holder.path().join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir repo");
        let outside = holder.path().join("outside");
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        std::fs::write(outside.join("secret.txt"), "top secret\n").expect("write secret");

        // 反向对照：普通文件不该被判成链接（证明下面那条不是「一律 Some」）
        std::fs::write(repo.join("plain.txt"), "ok\n").expect("write plain");
        assert!(
            first_symlink(&repo, "plain.txt").is_none(),
            "普通文件不能被当成链接拦掉"
        );

        // 最终组件本身就是链接
        assert!(
            link_dir(&outside, &repo.join("linkdir")),
            "本机建不了目录链接（junction / symlink），这条用例无法验证"
        );
        let verdict = first_symlink(&repo, "linkdir").expect("最终组件是链接必须被拦");
        match verdict {
            FilePreview::Blocked(info) => {
                assert_eq!(info.reason, PreviewBlock::Unknown);
                assert_eq!(
                    info.message, "路径中包含符号链接，不在预览里跟随",
                    "拦下链接时要给人话文案"
                );
                assert_eq!(info.byte_size, 0, "被拦时不该带任何字节数");
            }
            other => panic!("期望 Blocked{{unknown}}，实际 {other:?}"),
        }
    }
}
