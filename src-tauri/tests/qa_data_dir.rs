//! QA 复核（便携模式）：数据目录解析 + 偏好落盘。
//!
//! 为什么单独一个测试二进制：`paths::plan()` 是进程内 `OnceLock`，环境变量只在**首次**
//! 解析时生效。本文件第一条用例就用 `ZGIT_DATA_DIR` 把进程锁到临时目录，既验证了
//! 「环境变量逃生口」的语义（`portable=false` + 原因文案），也保证这些用例
//! **不会**往 `%APPDATA%` 或 `target/debug/deps/data` 里写东西。
//!
//! 覆盖：
//! 1. `ZGIT_DATA_DIR` 覆盖 → `describe()` 返回 `portable=false`、原因里点名该变量、路径一致；
//! 2. `prefs::save` 落在该目录（`<data>/prefs.json`），且能原样读回；
//! 3. `probe_writable` 对**建不出来的路径**真的返回 `false`（回退分支的前提条件）。
//!
//! 第 4 条（旧位置迁移）已随 373c292「删掉旧位置迁移，删 data 目录就是重置」整条删掉：
//! `prefs` 不再有 `migrate_from`，旧位置一个字节都不读。

use std::path::Path;
use std::sync::OnceLock;

use tempfile::TempDir;

/// 进程级数据目录护栏：第一次调用时把 `ZGIT_DATA_DIR` 指到临时目录并返回它。
fn data_dir_guard() -> &'static Path {
    static GUARD: OnceLock<TempDir> = OnceLock::new();
    GUARD
        .get_or_init(|| {
            let dir = tempfile::tempdir().expect("tempdir");
            std::env::set_var("ZGIT_DATA_DIR", dir.path());
            dir
        })
        .path()
}

#[test]
fn override_is_reported_as_not_portable() {
    let dir = data_dir_guard();
    let info = zgit_lib::paths::describe();

    let expected = zgit_lib::repo::to_forward_slashes(&dir.to_string_lossy());
    assert_eq!(info.path, expected, "get_data_dir 的 path 应就是 ZGIT_DATA_DIR");
    /*
     * `webviewPath` 的契约**按平台不同**（见 `paths::webview_path_for_ui`）：
     * - Windows：`<data>/webview`（我们把 WebView2 的用户数据目录指到这里）；
     * - mac：**空串**（WKWebView 的数据由系统托管在 `~/Library/WebKit/<bundle-id>`，
     *   我们既没设置也无从得知，设置页据此整行不渲染）。
     *
     * 所以不能无条件断言 `<path>/webview` —— 那是 Windows 契约，mac runner 上必红。
     * 这里只钉「要么空、要么正好是这个路径」，防止拼错或漏 `webview` 后缀；
     * 平台各自的正反契约由 `paths.rs` 里参数化 `Platform` 的单测兜住
     * （`mac_webview_path_is_always_empty` / `windows_webview_path_is_a_forward_slashed_webview_dir`）。
     */
    assert!(
        info.webview_path.is_empty() || info.webview_path == format!("{expected}/webview"),
        "webviewPath 只能是空串（mac）或 <path>/webview（Windows），实际={:?}",
        info.webview_path
    );
    assert!(!info.portable, "环境变量指定不算便携模式");
    let reason = info.fallback_reason.expect("非便携时必须有原因");
    assert!(
        reason.contains("ZGIT_DATA_DIR"),
        "原因要点名是环境变量指定的，实际：{reason}"
    );
}

#[test]
fn prefs_are_written_under_the_data_dir() {
    let dir = data_dir_guard();
    assert_eq!(zgit_lib::prefs::prefs_dir(), dir, "prefs_dir 必须跟着 data_dir");
    assert_eq!(
        zgit_lib::prefs::prefs_path(),
        dir.join("prefs.json"),
        "prefs.json 必须落在数据目录根下"
    );

    let mut prefs = zgit_lib::models::Prefs::default();
    prefs.theme = "light".to_string();
    prefs.log_page_size = 777;
    zgit_lib::prefs::save(&prefs).expect("保存偏好应成功");

    let path = dir.join("prefs.json");
    assert!(path.exists(), "应生成 {}", path.display());
    let loaded = zgit_lib::prefs::load_from(&path);
    assert_eq!(loaded.theme, "light");
    assert_eq!(loaded.log_page_size, 777);
}

#[test]
fn probe_writable_reports_false_for_uncreatable_path() {
    // 在「一个已存在的文件」下面建子目录必然失败 → 探针必须返回 false，
    // 否则 `pick_data_dir` 的「不可写就回退」永远进不去。
    let holder = tempfile::tempdir().expect("tempdir");
    let file = holder.path().join("not-a-dir");
    std::fs::write(&file, b"x").expect("write file");
    let impossible = file.join("data");

    assert!(
        !zgit_lib::paths::probe_writable(&impossible),
        "在文件下面建目录必须失败：{}",
        impossible.display()
    );

    // 正例：正常可写目录返回 true（避免探针恒 false 的另一种造假）
    let ok_dir = holder.path().join("writable");
    assert!(zgit_lib::paths::probe_writable(&ok_dir), "正常目录应判为可写");
    assert!(ok_dir.is_dir(), "探针会顺手把目录建出来");
}
