//! 「工具」页的安装探测（v1.3）：按前端给的候选表判断本机装了哪些预设程序。
//!
//! ## 为什么候选表在前端
//!
//! 「有哪些预设、各自可能装在哪」是**产品数据**（`src/lib/tools.ts`），改它不该动 Rust；
//! 而「这个路径在不在」必须碰盘，WebView 里做不到。所以分工是：前端给表，后端逐条问。
//! 好处是不存在「前后端各存一份候选表、慢慢漂移」这种事故。
//!
//! ## 三条判据（按顺序）
//!
//! 1. 候选路径（`%USER%` / `%HOME%` 替换后）存在 → 命中，回**原样的候选字符串**
//!    （不是展开后的）：前端要把它存进偏好，存模板比存展开值耐用；
//! 2. 候选全落空 → 按 exe 文件名在 `PATH` 里找（`where` / `which` 的等价物），回绝对路径；
//! 3. 都没有 → `path: ""`（= 本机没装，这是正常结论，不是错误）。
//!
//! ## `wt.exe` 这个坑（踩过）
//!
//! Windows Terminal 的 `wt.exe` 是**应用执行别名**：一个 0 字节的 reparse point，
//! 真实目标在 `WindowsApps` 的版本化目录里。实测 `is_file()` 与 `exists()` 对它
//! 都返回 **false**，只有 `symlink_metadata()`（只看链接本身）返回 Ok。
//! 不用它兜底的话，装了 Windows Terminal 的机器上反而会从下拉里消失 —— 这正是
//! 「只列本机装了的」最容易翻车的一档。

use std::path::{Path, PathBuf};

use crate::infra::platform::Platform;
use crate::model::models::{ToolProbeRequest, ToolProbeResult};
use crate::system::shell;

/// 批量探测：保持入参顺序，回包与入参一一对应（前端按 `<kind>:<key>` 配对，顺序其实无所谓）。
pub fn probe(items: &[ToolProbeRequest]) -> Vec<ToolProbeResult> {
    let platform = Platform::current();
    items.iter().map(|item| probe_one(item, platform)).collect()
}

fn probe_one(item: &ToolProbeRequest, platform: Platform) -> ToolProbeResult {
    ToolProbeResult {
        kind: item.kind.clone(),
        key: item.key.clone(),
        path: find(item, platform).unwrap_or_default(),
    }
}

/// 一个预设最后落在哪个路径（`None` = 没找到）。
fn find(item: &ToolProbeRequest, platform: Platform) -> Option<String> {
    for candidate in &item.candidates {
        let expanded = expand(candidate, platform);
        if present(&expanded, platform) {
            // 回**原样**候选串：里面可能带 `%USER%`，展开后的值换台机器就废了
            return Some(candidate.clone());
        }
    }
    // PATH 兜底：绿色版 / 装在别处但加进 PATH 的人靠这一条被认出来。
    // 只按候选表第一项的**文件名**找，不猜别的位置 —— 猜错了会认出一个用户没装的程序。
    let name = item.candidates.first().and_then(|raw| file_name_of(raw))?;
    lookup_in_path(&name, platform)
}

/// 替换 `%USER%` / `%HOME%`（与启动外部程序时**同一套**实现，见 `shell::expand_placeholders`）。
fn expand(raw: &str, platform: Platform) -> String {
    let user = shell::current_username(platform);
    let home = std::env::var("HOME").ok().filter(|value| !value.is_empty());
    shell::expand_placeholders(raw, user.as_deref(), home.as_deref())
}

/// 这个路径算「装着」吗（纯函数，只碰文件系统，不碰环境变量）。
///
/// - 普通文件 → 是（`code.cmd` 这类启动器也算，后端拉起时认它）；
/// - mac 的 `.app` → **是目录**，单独认；
/// - Windows 的 App Execution Alias → 见模块注释，用「链接在、目标解析不到」认它。
fn present(raw: &str, platform: Platform) -> bool {
    let path = Path::new(raw);
    if path.is_file() {
        return true;
    }
    if platform.is_mac() {
        let is_app = raw.trim_end_matches('/').to_lowercase().ends_with(".app");
        return is_app && path.is_dir();
    }
    // 只认「解析不到目标的链接」：正常目录的 `metadata()` 是 Ok，不会走到这里
    path.symlink_metadata().is_ok() && path.metadata().is_err()
}

/// 从候选路径里取文件名（两种分隔符都认；`%USER%` 之类不影响结果）。
fn file_name_of(raw: &str) -> Option<String> {
    let name = raw.replace('\\', "/");
    let last = name.rsplit('/').next()?.trim();
    if last.is_empty() {
        None
    } else {
        Some(last.to_string())
    }
}

/// 在 `PATH` 的每个目录里找这个文件名，命中回**绝对路径**。
///
/// 不做 `PATHEXT` 展开：三张表里给的都是**完整可执行名**（`code.cmd` / `bash.exe` /
/// `wt.exe`），按原名找就够；凭空补后缀反而可能认出一个同名的别的东西。
fn lookup_in_path(name: &str, platform: Platform) -> Option<String> {
    let raw = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&raw) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate: PathBuf = dir.join(name);
        let text = candidate.to_string_lossy().to_string();
        if present(&text, platform) {
            return Some(text);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(candidates: &[&str]) -> ToolProbeRequest {
        ToolProbeRequest {
            kind: "editor".to_string(),
            key: "vscode".to_string(),
            candidates: candidates.iter().map(|item| item.to_string()).collect(),
        }
    }

    #[test]
    fn file_name_of_accepts_both_separators() {
        assert_eq!(file_name_of("C:\\Program Files\\X\\code.cmd").as_deref(), Some("code.cmd"));
        assert_eq!(file_name_of("/Applications/Cursor.app").as_deref(), Some("Cursor.app"));
        assert_eq!(file_name_of("%HOME%/Applications/A.app").as_deref(), Some("A.app"));
        assert_eq!(file_name_of(""), None);
    }

    #[test]
    fn present_sees_a_real_file_and_ignores_a_missing_one() {
        let dir = std::env::temp_dir().join("zgit-tools-probe-test");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let file = dir.join("fake-editor.exe");
        std::fs::write(&file, b"x").expect("写临时文件");
        let text = file.to_string_lossy().to_string();
        assert!(present(&text, Platform::current()));

        let missing = dir.join("definitely-not-here.exe");
        assert!(!present(&missing.to_string_lossy(), Platform::current()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn probe_returns_empty_path_for_unknown_program() {
        // 名字取得足够怪，PATH 里不可能有它
        let item = request(&["C:\\NoSuchDir-zgit\\zz-no-such-tool-9f3a.exe"]);
        let out = probe(&[item]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].path, "");
        assert_eq!(out[0].key, "vscode");
    }

    #[test]
    fn probe_returns_the_candidate_string_verbatim() {
        let dir = std::env::temp_dir().join("zgit-tools-probe-verbatim");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let file = dir.join("probe-hit.exe");
        std::fs::write(&file, b"x").expect("写临时文件");
        let text = file.to_string_lossy().to_string();
        let out = probe(&[request(&[&text])]);
        // 原样返回（这里候选里没有占位符，所以「原样」与展开值相同）
        assert_eq!(out[0].path, text);
        std::fs::remove_dir_all(&dir).ok();
    }
}
