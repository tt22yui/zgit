//! QA 独立复核（v0.3.1）：**Windows 上真的能跑**的链接用例。
//!
//! ## 为什么这个文件还存在
//!
//! 起因是 `tests/preview.rs::symlink_is_blocked_instead_of_followed` 原来用
//! `std::os::windows::fs::symlink_file` 建链接 —— 非管理员 / 未开开发者模式的机器上会失败，
//! 用例打印一句「跳过」后 `return`，**仍然报 ok**（本机实测：
//! `[symlink] 本机无法创建符号链接，跳过` + `test ... ok`）。也就是说「链接不跟随」这条
//! 在 Windows 上一度从没被真正验证过。
//!
//! 这个缺口现在两边都补上了：工程师的那条已改成「符号链接不可用就退到 junction」，
//! 而本文件是**独立重写**的一份 —— QA 复核的价值在于不共用同一套夹具与同一段建链逻辑，
//! 否则夹具写错时两边一起"绿"。所以它保留下来，只覆盖「**最终组件**是链接」这一种：
//! 指向仓库外的目录链接必须 `Blocked{unknown}`，且一个字节都不能漏出来。
//!
//! ## 已经搬走的用例
//!
//! 原来这里还有一条只打印不断言的 `intermediate_directory_link_is_followed`，记录
//! 「路径中间目录是链接会被穿过」这个已知缺陷。`preview.rs` 加上 `first_symlink()` 逐段
//! 校验之后该缺陷已不存在（`read_worktree` 先走逐段检查，再判最终组件），
//! 断言版在 `tests/preview.rs::intermediate_directory_link_is_blocked`（还带反向对照），
//! 因此那条记录性用例已删除 —— 留着只会描述一个不存在的缺陷。
//!
//! 建链一律用 **junction**（`mklink /J`，不需要任何权限）。建不出来就 panic，
//! 不允许静默通过。

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

use zgit_lib::models::{FilePreview, PreviewBlock};
use zgit_lib::preview;

/// 临时「仓库 + 仓库外机密目录」的布局：
///
/// ```text
/// holder/
///   secret/secret.txt     ← 仓库外，内容 "top secret"
///   repo/                 ← 仓库根
/// ```
struct Fixture {
    _holder: TempDir,
    root: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let holder = tempfile::tempdir().expect("tempdir");
        let root = holder.path().join("repo");
        std::fs::create_dir_all(&root).expect("mkdir repo");
        let secret = holder.path().join("secret");
        std::fs::create_dir_all(&secret).expect("mkdir secret");
        std::fs::write(secret.join("secret.txt"), "top secret\n").expect("write secret");
        Self {
            _holder: holder,
            root,
        }
    }

    fn path(&self) -> String {
        self.root.to_string_lossy().to_string()
    }
}

/// 在 `link` 处建一个指向 `target` 目录的链接（Windows 用 junction：免权限）。
///
/// 返回 `false` 表示本机连 junction 都建不了 —— 但我们**不**因此让用例静默通过，
/// 而是 panic：这条用例存在的意义就是「Windows 上也能跑」，静默跳过等于没写。
fn link_dir(target: &Path, link: &Path, is_windows: bool) -> bool {
    if is_windows {
        let status = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("spawn cmd mklink");
        return status.status.success();
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn reason_of(preview: &FilePreview) -> Option<PreviewBlock> {
    match preview {
        FilePreview::Blocked(info) => Some(info.reason.clone()),
        _ => None,
    }
}

#[test]
fn directory_link_outside_repo_is_blocked() {
    common::setup_data_dir();
    let fixture = Fixture::new();
    let secret = fixture.root.parent().expect("parent").join("secret");
    let link = fixture.root.join("linksecret");

    if !link_dir(&secret, &link, cfg!(windows)) {
        panic!("本机连 junction 都建不了，这条用例需要一条真实的目录链接");
    }

    let preview = preview::read(&fixture.path(), "linksecret", false).expect("不应报错");
    let reason = reason_of(&preview);
    println!("[qa-link-dir] reason={reason:?} preview={preview:?}");

    assert_eq!(
        reason,
        Some(PreviewBlock::Unknown),
        "指向仓库外的目录链接必须 Blocked{{unknown}}，绝不能顺着读"
    );
    // 文案要落在「链接」这条判据上：`read_worktree` 里还有一道 `!meta.is_file()`
    // 会给「这不是一个普通文件」。两者reason相同，但只有前者能证明
    // 「reparse 点被识别成链接」这条逻辑真的生效了，不是碰巧被目录分支兜住。
    let message = match &preview {
        FilePreview::Blocked(info) => info.message.clone(),
        other => panic!("应是 Blocked，实际：{other:?}"),
    };
    assert!(
        message.contains("符号链接"),
        "应命中链接判据（消息含「符号链接」），实际是：{message}"
    );
    // 关键：内容一个字节都不能漏出来
    assert!(
        !format!("{preview:?}").contains("top secret"),
        "链接目标的文件内容漏进了预览结果"
    );
}
