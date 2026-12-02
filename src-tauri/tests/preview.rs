//! T1 文件内容预览的集成测试（v0.3.1）。
//!
//! 全部在 `tempfile` 临时仓库里跑，**不碰**本仓库、不打网络。
//!
//! 覆盖（六种结果 + 路径安全）：
//! 1. 暂存版与工作区版内容可区分（暂存后再改工作区，两边必须不一样）；
//! 2. 图片 → base64 + mime；
//! 3. 二进制 → `Blocked{binary}`；
//! 4. 超限图片 → `Blocked{tooLarge}`；
//! 5. 已删除 / 索引里没有 → `Blocked{deleted}`；
//! 6. 文本超 1MB → `truncated=true` 且按 UTF-8 边界截断；
//! 7. 越界路径（`../x`、绝对路径）→ `Blocked{unknown}`，绝不读到仓库外的内容；
//! 8. 链接（最终组件 / **中间目录**）→ `Blocked{unknown}`，一个字节都不漏出仓库
//!    （Windows 上退到 junction，不允许「报 ok 但没跑」）。

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

use zgit_lib::models::{FilePreview, PreviewBlock};
use zgit_lib::preview;

/* ============================== 夹具 ============================== */

/// 跑一条 git 命令，断言成功并返回 stdout。
fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?} 失败（exit={:?}）：{}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).to_string()
}

/// 一个临时仓库（`root` 在 `_holder` 下的子目录里）。
struct Repo {
    _holder: TempDir,
    root: PathBuf,
}

impl Repo {
    fn new() -> Self {
        let holder = tempfile::tempdir().expect("tempdir");
        let root = holder.path().join("repo");
        std::fs::create_dir_all(&root).expect("mkdir repo");
        git(&root, &["init", "-q", "-b", "main"]);
        git(&root, &["config", "user.name", "t"]);
        git(&root, &["config", "user.email", "t@e.com"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        git(&root, &["config", "core.autocrlf", "false"]);
        Self { _holder: holder, root }
    }

    /// 路径（正斜杠，与真实调用一致）。
    fn path(&self) -> String {
        self.root.to_string_lossy().replace('\\', "/")
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.root, args)
    }

    fn write(&self, name: &str, content: &str) {
        let full = self.root.join(name);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("mkdir parent");
        }
        std::fs::write(full, content).expect("write file");
    }

    fn write_bytes(&self, name: &str, content: &[u8]) {
        let full = self.root.join(name);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("mkdir parent");
        }
        std::fs::write(full, content).expect("write bytes");
    }

    fn commit_all(&self, message: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", message]);
    }
}

/// 取文本内容（断言用；不是文本就直接炸）。
fn text_of(preview: FilePreview) -> String {
    match preview {
        FilePreview::Text(text) => text.text,
        other => panic!("期望文本预览，实际 {other:?}"),
    }
}

/// 取「不能预览」的原因。
fn reason_of(preview: &FilePreview) -> PreviewBlock {
    match preview {
        FilePreview::Blocked(info) => info.reason,
        other => panic!("期望 Blocked，实际 {other:?}"),
    }
}

/* ============================== 用例 ============================== */

/// 暂存版读的是 **index**，工作区版读的是磁盘 —— 暂存后再改文件，两边必须不同。
#[test]
fn staged_and_worktree_previews_are_distinguishable() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "第一版\n");
    repo.commit_all("c1");

    // 改成第二版并暂存，然后再改成第三版（只改工作区）
    repo.write("a.txt", "第二版\n");
    repo.git(&["add", "a.txt"]);
    repo.write("a.txt", "第三版\n");

    let staged = text_of(preview::read(&repo.path(), "a.txt", true).expect("读暂存版"));
    let worktree = text_of(preview::read(&repo.path(), "a.txt", false).expect("读工作区版"));
    println!("[preview] staged={staged:?} worktree={worktree:?}");

    assert_eq!(staged, "第二版\n", "暂存版必须是 index 里的那份");
    assert_eq!(worktree, "第三版\n", "工作区版必须是磁盘上的那份");
    assert_ne!(staged, worktree, "两份内容必须能区分开");
}

/// 文本预览的行数 / 字节数要对得上（前端用它画行号列与底部信息）。
#[test]
fn text_preview_reports_line_count_and_size() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("multi.txt", "一\n二\n三\n");
    let preview = preview::read(&repo.path(), "multi.txt", false).expect("读工作区版");
    let FilePreview::Text(text) = preview else {
        panic!("应是文本预览");
    };
    println!(
        "[preview-text] bytes={} lines={} truncated={}",
        text.byte_size, text.line_count, text.truncated
    );
    assert_eq!(text.line_count, 3, "三行（末尾换行不额外算一行）");
    assert_eq!(text.byte_size, "一\n二\n三\n".len() as u64);
    assert!(!text.truncated);
}

/// 超过 1MB 的文本：只读前 1MB，标 `truncated`，且不切出半个汉字。
#[test]
fn oversized_text_is_truncated_on_utf8_boundary() {
    common::setup_data_dir();
    let repo = Repo::new();
    // 每个「中」占 3 字节 → 40 万个字符 = 1.2MB，正好越过 1MB 上限
    let content = "中".repeat(400_000);
    repo.write("big.txt", &content);

    let preview = preview::read(&repo.path(), "big.txt", false).expect("读工作区版");
    let FilePreview::Text(text) = preview else {
        panic!("应是文本预览");
    };
    println!(
        "[preview-big] textLen={} byteSize={} truncated={}",
        text.text.len(),
        text.byte_size,
        text.truncated
    );
    assert!(text.truncated, "超过 1MB 必须标 truncated");
    assert!(text.text.len() as u64 <= preview::TEXT_LIMIT, "最多读 1MB");
    assert!(
        text.text.chars().all(|ch| ch == '中'),
        "不能切出半个汉字（按 UTF-8 边界截断）"
    );
    assert_eq!(text.byte_size, content.len() as u64, "byteSize 是真实大小");
}

/// 位图 → `Image`：mime 按扩展名给，data 是标准 base64（与 b64::encode 逐字节一致）。
#[test]
fn image_preview_returns_mime_and_base64() {
    common::setup_data_dir();
    let repo = Repo::new();
    // 1×1 PNG（真实字节，够短又够真）
    let png: Vec<u8> = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    repo.write_bytes("logo.png", &png);

    let preview = preview::read(&repo.path(), "logo.png", false).expect("读工作区版");
    let FilePreview::Image(image) = preview else {
        panic!("应是图片预览");
    };
    println!("[preview-image] mime={} b64Len={} bytes={}", image.mime, image.data_base64.len(), image.byte_size);
    assert_eq!(image.mime, "image/png");
    assert_eq!(image.data_base64, zgit_lib::b64::encode(&png));
    assert!(!image.data_base64.contains('\n'), "base64 里不能有换行");
    assert_eq!(image.byte_size, png.len() as u64);
}

/// 图片超过 4MB → `Blocked{tooLarge}`（半个图片没法看，不截断）。
#[test]
fn oversize_image_is_blocked_as_too_large() {
    common::setup_data_dir();
    let repo = Repo::new();
    let bytes = vec![0x41u8; (preview::IMAGE_LIMIT + 1) as usize];
    repo.write_bytes("huge.png", &bytes);

    let preview = preview::read(&repo.path(), "huge.png", false).expect("读工作区版");
    println!("[preview-oversize] {:?}", reason_of(&preview));
    assert_eq!(reason_of(&preview), PreviewBlock::TooLarge);
}

/// 二进制（含 NUL）→ `Blocked{binary}`，文本后缀也挡。
#[test]
fn binary_file_is_blocked() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write_bytes("blob.txt", &[0x41, 0x00, 0x42, 0x43]);

    let preview = preview::read(&repo.path(), "blob.txt", false).expect("读工作区版");
    println!("[preview-binary] {:?}", reason_of(&preview));
    assert_eq!(reason_of(&preview), PreviewBlock::Binary);
}

/// 文件不存在 / 索引里没有 → `Blocked{deleted}`。
#[test]
fn missing_file_is_reported_as_deleted() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "a\n");
    repo.commit_all("c1");

    // 工作区里删掉它
    std::fs::remove_file(repo.root.join("a.txt")).expect("remove");
    let worktree = preview::read(&repo.path(), "a.txt", false).expect("读工作区版");
    assert_eq!(reason_of(&worktree), PreviewBlock::Deleted);

    // 索引里也没有这条路径（从未 add 过）
    let staged = preview::read(&repo.path(), "根本没有.txt", true).expect("读暂存版");
    println!("[preview-deleted] worktree/staged 都是 deleted");
    assert_eq!(reason_of(&staged), PreviewBlock::Deleted);
}

/// 越界路径一律拦下（只读命令也不能变成任意文件读取器）。
#[test]
fn path_traversal_is_blocked() {
    common::setup_data_dir();
    let repo = Repo::new();
    // 仓库**外面**放一个不该被读到的文件
    let outside = repo.root.parent().expect("parent").join("secret.txt");
    std::fs::write(&outside, "top secret\n").expect("write outside");

    for candidate in ["../secret.txt", "a/../../secret.txt"] {
        let preview = preview::read(&repo.path(), candidate, false).expect("不应报错");
        assert_eq!(reason_of(&preview), PreviewBlock::Unknown, "{candidate} 必须被拦");
    }
    // 绝对路径同样拦
    let absolute = outside.to_string_lossy().replace('\\', "/");
    let preview = preview::read(&repo.path(), &absolute, false).expect("不应报错");
    assert_eq!(reason_of(&preview), PreviewBlock::Unknown);
}

/// svg 走文本通道（可读、可复制、零执行风险）。
#[test]
fn svg_is_previewed_as_text() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n");
    let text = text_of(preview::read(&repo.path(), "icon.svg", false).expect("读工作区版"));
    assert!(text.starts_with("<svg"), "{text}");
}

/* ------------------ v0.3.1：MM（add 后又改）的 worktree_differs ------------------ */

/// 「add 之后又改」：暂存版必须标 `worktree_differs = true`（前端据此给「看工作区版本」）。
#[test]
fn staged_preview_flags_worktree_changes_after_add() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "第一版\n");
    repo.commit_all("c1");

    // add 之后再改（就是 git status 的 MM）
    repo.write("a.txt", "第二版\n");
    repo.git(&["add", "a.txt"]);
    repo.write("a.txt", "第三版\n");

    let staged = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    let FilePreview::Text(text) = staged else {
        panic!("应是文本预览");
    };
    println!("[mm] staged={:?} differs={}", text.text, text.worktree_differs);
    assert_eq!(text.text, "第二版\n", "暂存版读的是 index");
    assert!(text.worktree_differs, "工作区还有更新的改动，必须标出来");

    // 工作区版：内容就是磁盘上的，且**不该**标 differs（它本身就是工作区）
    let worktree = preview::read(&repo.path(), "a.txt", false).expect("读工作区版");
    let FilePreview::Text(disk) = worktree else {
        panic!("应是文本预览");
    };
    assert_eq!(disk.text, "第三版\n");
    assert!(!disk.worktree_differs, "读工作区那份时没有「另一份更新」这回事");
}

/// add 之后**没**再改：`worktree_differs = false`（不吓人）。
#[test]
fn staged_preview_does_not_flag_when_worktree_matches_index() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "一版\n");
    repo.git(&["add", "a.txt"]);

    let staged = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    let FilePreview::Text(text) = staged else {
        panic!("应是文本预览");
    };
    println!("[clean-add] differs={}", text.worktree_differs);
    assert!(!text.worktree_differs, "index 与工作区一致时不该标 differs");
}

/* ---------------------- v0.3.1：符号链接 / 目录一律不预览 ---------------------- */

/// 符号链接**不跟随**：预览不能变成「读仓库外文件」的口子。
///
/// v0.3.1 收口：此前 `create_symlink` 失败时用例打印一句「跳过」就 `return`，
/// **报 ok 但一行断言都没跑**（本机非管理员 / 未开开发者模式就是这种情况）。
/// 现在改为用 junction 兜底：junction 指向的是**目录**，但它同样是 reparse 点、
/// 同样会被 `symlink_metadata` 报成「链接」，验的还是这条分支，不是另一条。
/// 连 junction 都建不了才 panic —— 宁可红，也不要一张假的绿灯。
#[test]
fn symlink_is_blocked_instead_of_followed() {
    common::setup_data_dir();
    let repo = Repo::new();
    let holder = repo.root.parent().expect("parent").to_path_buf();
    // 仓库外放一个不该被读到的文件
    std::fs::write(holder.join("secret-target.txt"), "top secret\n").expect("write outside");

    let relative = if create_symlink(&holder.join("secret-target.txt"), &repo.root.join("link.txt")) {
        println!("[symlink] 用文件符号链接验证");
        "link.txt".to_string()
    } else {
        // junction 只能指向目录 → 目标换成目录；「最终组件是链接」这一点不变
        let dir = holder.join("secret-dir");
        std::fs::create_dir_all(&dir).expect("mkdir secret-dir");
        std::fs::write(dir.join("secret.txt"), "top secret\n").expect("write secret");
        assert!(
            link_dir(&dir, &repo.root.join("linkdir")),
            "本机既建不了符号链接也建不了 junction，这条用例无法验证（不允许静默通过）"
        );
        println!("[symlink] 文件符号链接不可用 → 退到 junction（最终组件仍是链接）");
        "linkdir".to_string()
    };

    let preview = preview::read(&repo.path(), &relative, false).expect("不应报错");
    println!("[symlink] path={relative} reason={:?}", reason_of(&preview));
    assert_eq!(reason_of(&preview), PreviewBlock::Unknown);
    // 关键：内容一个字节都不能漏出来
    assert!(!format!("{preview:?}").contains("top secret"));
}

/// 链接在**路径中间**（`linkdir/secret.txt`）同样要拦下。
///
/// 只对最终组件做 `symlink_metadata` 时，这条路是完全敞开的：最终组件是个普通文件，
/// 而父目录是仓库外的目录联接 → 内容就是仓库外那份。修法见 `preview::first_symlink`
/// （逐前缀检查）。这里从 `preview::read` 走完整链路，钉住「真的没读到」。
#[test]
fn intermediate_directory_link_is_blocked() {
    common::setup_data_dir();
    let repo = Repo::new();
    // 仓库外：holder/outside/secret.txt
    let outside = repo.root.parent().expect("parent").join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    std::fs::write(outside.join("secret.txt"), "top secret\n").expect("write outside");

    // 仓库内：linkdir -> ../outside（Windows 用 junction，免权限）
    assert!(
        link_dir(&outside, &repo.root.join("linkdir")),
        "本机建不了目录链接（junction / symlink），这条用例无法验证"
    );

    let preview = preview::read(&repo.path(), "linkdir/secret.txt", false).expect("不应报错");
    println!("[link-mid] reason={:?} preview={preview:?}", reason_of(&preview));
    assert_eq!(
        reason_of(&preview),
        PreviewBlock::Unknown,
        "中间目录是链接时也必须拦住（只挡最后一段等于只挡一半）"
    );
    assert!(
        !format!("{preview:?}").contains("top secret"),
        "中间目录链接把仓库外的内容漏进了预览结果"
    );

    // 反向对照：同一份内容放在仓库**内**的普通目录里必须读得到
    // （证明上面的拦截不是因为「带 '/' 的路径一律读不了」）
    repo.write("plain/secret.txt", "inside\n");
    assert_eq!(
        text_of(preview::read(&repo.path(), "plain/secret.txt", false).expect("仓库内文件")),
        "inside\n"
    );
}

/// 目录没有「内容」可预览 → `Blocked{unknown}`（而不是报错或崩）。
#[test]
fn directory_is_blocked() {
    common::setup_data_dir();
    let repo = Repo::new();
    std::fs::create_dir_all(repo.root.join("src")).expect("mkdir");

    let preview = preview::read(&repo.path(), "src", false).expect("不应报错");
    println!("[dir] {:?}", reason_of(&preview));
    assert_eq!(reason_of(&preview), PreviewBlock::Unknown);
}

/// 在 `link` 处建一个指向 `target` 目录的链接（Windows 用 junction：免权限）。
///
/// 返回 `false` = 本机连 junction 都建不了（调用方必须因此失败，不能静默跳过）。
fn link_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        let output = Command::new("cmd")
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

/// 建符号链接（Windows 上可能因权限失败，返回 false 让用例优雅跳过）。
fn create_symlink(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        false
    }
}

/// v0.3.1 QA 二轮：`MM`（add 之后又改）的**工作区侧可达性**判据。
///
/// 起因（P1）：`porcelain_v2::map_xy` 把 `MM` 归成一条 `staged = true` 的记录，
/// 前端的预览目标因此永远指向 index —— 用户 add 之后又写进磁盘的内容在面板上
/// **够不着**。修法是后端在暂存版文本预览里带一个 `worktreeDiffers` 标记，
/// 前端据此给出「看工作区版本」的出口。
///
/// 这条用例从真实 git 仓库出发，把标记的**两种状态**都钉住（用 mock 证明不了：
/// mock 里 `worktreeDiffers` 是我们自己填的）：
/// 1. `add` 之后又改 → `staged=true` 的预览 `worktreeDiffers == true`，内容仍是 index 那份；
/// 2. 没有二次改动（`M ` 或 `MM` 之前）→ `worktreeDiffers == false`（不能没事就提示）；
/// 3. 工作区那份预览 `worktreeDiffers == false`（它自己就是最新的，无需出口）；
/// 4. `staged=false` 读到的正是用户最后写进去的那一版。
#[test]
fn staged_preview_marks_worktree_differs_only_after_a_second_edit() {
    common::setup_data_dir();
    let repo = Repo::new();
    repo.write("a.txt", "第一版\n");
    repo.commit_all("c1");

    // ① 只改一次并暂存：index 与工作区一致 → 不该提示
    repo.write("a.txt", "第二版\n");
    repo.git(&["add", "a.txt"]);
    let staged_only = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    let FilePreview::Text(text) = staged_only else {
        panic!("应是文本预览");
    };
    println!(
        "[qa-mm-1] text={:?} differs={}",
        text.text, text.worktree_differs
    );
    assert_eq!(text.text, "第二版\n", "暂存版读的是 index 那份");
    assert!(
        !text.worktree_differs,
        "index 与工作区一致时不该提示「工作区还有更新的改动」"
    );

    // ② 再改一次（不 add）→ MM，暂存版必须带上标记
    repo.write("a.txt", "第三版\n");
    let staged_mm = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    let FilePreview::Text(text) = staged_mm else {
        panic!("应是文本预览");
    };
    println!(
        "[qa-mm-2] text={:?} differs={}",
        text.text, text.worktree_differs
    );
    assert_eq!(text.text, "第二版\n", "暂存版仍是 index 那份（不是磁盘上的新版）");
    assert!(text.worktree_differs, "MM 的暂存版必须标 worktreeDiffers");

    // ③ 工作区那份：内容是第三版，标记为 false（它就是最新的，不需要出口）
    let worktree = preview::read(&repo.path(), "a.txt", false).expect("读工作区版");
    let FilePreview::Text(text) = worktree else {
        panic!("应是文本预览");
    };
    println!("[qa-mm-3] text={:?} differs={}", text.text, text.worktree_differs);
    assert_eq!(text.text, "第三版\n", "工作区版必须是用户最后写进去的那版");
    assert!(!text.worktree_differs, "工作区版没有「更新的改动」可言");

    // ④ 反向对照：把工作区的改动也 add 掉 → MM 消失，标记必须回到 false
    repo.git(&["add", "a.txt"]);
    let staged_after = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    let FilePreview::Text(text) = staged_after else {
        panic!("应是文本预览");
    };
    assert_eq!(text.text, "第三版\n", "再次 add 后 index 就是第三版");
    assert!(!text.worktree_differs, "没有二次改动后不该再提示");

    // ⑤ 成本：`worktree_differs` 给每个暂存版文本预览多起一个 `git diff --quiet` 进程。
    //    单次预览一共 3 个进程（`cat-file -s` + `cat-file blob` + `diff --quiet`），
    //    所以这里拿「只起 1 个 git 进程」的基线做**相对**比较，而不是写死毫秒数
    //    （debug 构建 + Windows 上进程启动本身就几十毫秒，绝对阈值必然是 flaky 的）。
    let mut baseline = std::time::Duration::ZERO;
    for _ in 0..5 {
        let started = std::time::Instant::now();
        let status = std::process::Command::new("git")
            .args(["diff", "--quiet", "--no-ext-diff", "--", "a.txt"])
            .current_dir(&repo.root)
            .status()
            .expect("spawn git");
        assert!(status.code().is_some(), "基线命令应正常结束");
        baseline += started.elapsed();
    }
    let baseline = baseline / 5;

    let started = std::time::Instant::now();
    for _ in 0..10 {
        let _ = preview::read(&repo.path(), "a.txt", true).expect("读暂存版");
    }
    let per_call = started.elapsed() / 10;
    println!(
        "[qa-mm-cost] 1 个 git 进程基线 {baseline:?}、暂存版预览 {per_call:?}/次（debug，共 3 个进程）"
    );
    assert!(
        per_call < baseline * 8,
        "暂存版预览（3 个进程）相对单进程基线不该超过 8 倍：基线 {baseline:?}、实测 {per_call:?}"
    );
}

/// v0.3.1 QA 补测：**Windows 形式的越界路径**也要被挡住。
///
/// `is_safe_relative` 的反斜杠分支只有单测覆盖（`rejects_absolute_and_parent_paths`），
/// 这里从 `preview::read` 走完整链路再验一遍 —— 单测证明「判定函数说不行」，
/// 这条证明「读文件那条路真的没读到仓库外的内容」。
///
/// 三条都要挡：`..\` 反斜杠上跳、反斜杠中段上跳、盘符绝对路径。
#[test]
fn windows_style_traversal_is_blocked() {
    common::setup_data_dir();
    let repo = Repo::new();
    let outside = repo.root.parent().expect("parent").join("secret.txt");
    std::fs::write(&outside, "top secret\n").expect("write outside");
    // 仓库里也放一份同名文件：万一拦漏了，读到的会是仓库内那份而不是外面那份，
    // 断言必须能区分「拦住了」和「读到了错的那份」
    repo.write("secret.txt", "inside\n");

    let candidates = [
        r"..\secret.txt",
        r"sub\..\..\secret.txt",
        r"C:\Windows\win.ini",
        r"C:secret.txt",
        r"\\server\share\secret.txt",
        "sub/..\\../secret.txt",
    ];
    for candidate in candidates {
        // 工作区侧
        let worktree = preview::read(&repo.path(), candidate, false).expect("不应报错");
        assert_eq!(
            reason_of(&worktree),
            PreviewBlock::Unknown,
            "工作区预览必须拦住 {candidate:?}"
        );
        // 索引侧（`cat-file blob :<path>` 同样要挡在拼接之前）
        let staged = preview::read(&repo.path(), candidate, true).expect("不应报错");
        assert_eq!(
            reason_of(&staged),
            PreviewBlock::Unknown,
            "暂存预览必须拦住 {candidate:?}"
        );
    }

    // 反向对照：仓库内的同名文件必须能正常读到（证明上面的拦截不是因为「一条都没读成」）
    assert_eq!(
        text_of(preview::read(&repo.path(), "secret.txt", false).expect("仓库内文件")),
        "inside\n"
    );
}

/// v0.3.1 QA 补测：4MB 图片走 base64 通道的体量与耗时。
///
/// IPC 本身没法在单测里跑（要真窗口），但**真正贵的两步**都在 Rust 侧：
/// 1. `fs::read` 4MB；
/// 2. `b64::encode` → 5.59MB 的 String（体积膨胀 4/3，一次分配 + 一次全量拷贝）。
///
/// 这里量出来给结论用：如果 encode 在几十毫秒量级，那 4MB 图片预览就是「可接受的一次性
/// 卡顿」；如果上百毫秒，前端那个 `previewRev` 重取（每存一次盘就重取一次）就会变得很难受。
#[test]
fn four_mb_image_base64_volume_and_cost() {
    common::setup_data_dir();
    let repo = Repo::new();
    let size = preview::IMAGE_LIMIT as usize; // 正好等于上限 → 不被 tooLarge 拦住
    // 非全零内容：base64 的实现遇到 0 也不该走特殊分支，但真数据更能代表真实场景
    let bytes: Vec<u8> = (0..size).map(|index| (index % 251) as u8).collect();
    repo.write_bytes("big.png", &bytes);

    let started = std::time::Instant::now();
    let preview = preview::read(&repo.path(), "big.png", false).expect("读工作区版");
    let elapsed = started.elapsed();

    let FilePreview::Image(image) = preview else {
        panic!("4MB 的 png 应该走图片通道");
    };
    // base64 膨胀系数 4/3，且带 `=` 填充：4,194,304 → 1,398,102 组 × 4 = 5,592,408
    let expected_len = size.div_ceil(3) * 4;
    println!(
        "[qa-preview-4mb] bytes={size} b64Len={} expected={expected_len} read+encode={:?}",
        image.data_base64.len(),
        elapsed
    );
    assert_eq!(image.data_base64.len(), expected_len, "base64 长度必须符合 4/3 膨胀");
    assert_eq!(image.byte_size, size as u64);
    assert!(elapsed.as_millis() < 500, "4MB 读盘 + base64 不该超过 500ms，实测 {elapsed:?}");
}

/* ------------------ v0.3.1：图片版的「add 后又改」也要带标记 ------------------ */

/// `MM` 的位图：暂存版读到的是 index 里的旧图，但必须带上 `worktree_differs`，
/// 否则前端连「还有一张新的」都不知道，用户看的就是旧图且毫无出口。
#[test]
fn staged_image_flags_worktree_changes_after_add() {
    common::setup_data_dir();
    let repo = Repo::new();
    // 1×1 PNG 的最小字节（内容不重要，扩展名决定走图片通道）
    let png: Vec<u8> = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    repo.write_bytes("logo.png", &png);
    repo.git(&["add", "logo.png"]);
    let staged_index = preview::read(&repo.path(), "logo.png", true).expect("读暂存版");
    let FilePreview::Image(image) = staged_index else {
        panic!("png 应走图片通道");
    };
    assert!(!image.worktree_differs, "add 之后没再改 → 不该标 differs");

    // 再改一次（不 add）：index 还是旧图，磁盘是新图
    let mut changed = png.clone();
    changed.push(0x00);
    repo.write_bytes("logo.png", &changed);

    let staged_mm = preview::read(&repo.path(), "logo.png", true).expect("读暂存版");
    let FilePreview::Image(image) = staged_mm else {
        panic!("png 应走图片通道");
    };
    println!(
        "[img-mm] mime={} differs={} b64={}",
        image.mime,
        image.worktree_differs,
        image.data_base64.len()
    );
    assert_eq!(image.mime, "image/png");
    assert!(image.worktree_differs, "MM 的图片必须标 worktree_differs");
    // 暂存版读的仍是 index 里的那份（旧图），不是磁盘上的新图
    assert_eq!(image.data_base64, zgit_lib::b64::encode(&png));

    // 工作区版：内容是新图，且不标 differs
    let worktree = preview::read(&repo.path(), "logo.png", false).expect("读工作区版");
    let FilePreview::Image(image) = worktree else {
        panic!("png 应走图片通道");
    };
    assert_eq!(image.data_base64, zgit_lib::b64::encode(&changed));
    assert!(!image.worktree_differs);
}

