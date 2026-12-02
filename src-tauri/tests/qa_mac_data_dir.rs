//! QA 复核 · macOS 数据目录决策（M01 / M02）。
//!
//! 为什么能在这里测 mac：`paths::pick_data_dir_mac` 是**平台无关纯函数**
//! （`home` / `temp` / `writable` 全部注入），mac 的 `cfg` 只包在
//! `native_plan()` 那一层「读哪个环境变量」上。所以在 Windows 开发机上可以直接把
//! mac 的决策规则跑到死，不需要 mac 真机。
//!
//! 本文件是**独立于源码内联单测**的第二道防线，重点钉死三件内联单测没有覆盖的事：
//! 1. `HOME` 是**空串**时不能拼出 `/Library/Application Support/zgit` 这种绝对路径误判；
//! 2. `writable` 探针对 `exe/data` 单独返回 true 时，mac 决策**根本不看它**（不是「看了但排在后面」）；
//! 3. 正常路径（选到 Application Support）下 `fallback_reason` 也必须非空且不含 `%APPDATA%`,
//!    否则设置页在 mac 上会显示一段提到 Windows 路径的文案。

use std::path::{Path, PathBuf};

use zgit_lib::paths::{pick_data_dir_mac, DirSource, DATA_DIR_NAME};

/// 只把这些路径判为可写（其余一律 false）—— 与源码内联单测同款，便于对照。
fn writable_only(allowed: &[PathBuf]) -> impl Fn(&Path) -> bool + '_ {
    move |dir: &Path| allowed.iter().any(|item| item == dir)
}

/// 谁都不许写。
fn writable_none() -> impl Fn(&Path) -> bool {
    |_: &Path| false
}

fn app_support_of(home: &Path) -> PathBuf {
    home.join("Library").join("Application Support").join("zgit")
}

const EXE_PARENT: &str = "/Applications/ZGit.app/Contents/MacOS";
const TEMP: &str = "/var/folders/xx/T";

/* ------------------------------ 主路径 ------------------------------ */

#[test]
fn writable_home_lands_in_application_support_and_is_not_portable() {
    let exe_parent = PathBuf::from(EXE_PARENT);
    let home = PathBuf::from("/Users/alice");
    let temp = PathBuf::from(TEMP);
    let expected = app_support_of(&home);

    let plan = pick_data_dir_mac(&exe_parent, Some(&home), &temp, &writable_only(&[expected.clone()]));

    assert_eq!(plan.dir, expected, "必须落在 ~/Library/Application Support/zgit");
    assert_eq!(plan.source, DirSource::AppData);
    assert!(!plan.portable(), "mac 上永远不是便携模式");
    // 内联单测断言了 reason 存在；这里补上「路径本身不能是 .app 内部」
    assert!(
        !plan.dir.starts_with(&exe_parent),
        "数据目录绝不能落在 .app 包内：{}",
        plan.dir.display()
    );
}

#[test]
fn probe_that_accepts_everything_still_refuses_the_exe_dir() {
    // 最狠的一种探针：对任何路径都说 true（≈ 权限完全放开）。
    // 换成 Windows 的 `pick_data_dir` 必然命中 `<exe>/data`；mac 决策必须无视它。
    let exe_parent = PathBuf::from(EXE_PARENT);
    let home = PathBuf::from("/Users/alice");
    let plan = pick_data_dir_mac(&exe_parent, Some(&home), Path::new(TEMP), &|_: &Path| true);

    assert_eq!(plan.dir, app_support_of(&home), "任何情况下都不许选 .app 内的 data/");
    assert_ne!(plan.dir, exe_parent.join(DATA_DIR_NAME));
    assert!(!plan.portable());
}

#[test]
fn writable_exe_dir_alone_does_not_make_mac_portable() {
    // 只有 `<exe>/data` 可写、Application Support 不可写 → 必须落 temp，
    // 而不是「退而求其次用便携目录」。这条证明 mac 分支**从未把 exe 目录当候选**。
    let exe_parent = PathBuf::from(EXE_PARENT);
    let home = PathBuf::from("/Users/alice");
    let portable = exe_parent.join(DATA_DIR_NAME);
    let temp = PathBuf::from(TEMP);

    let plan = pick_data_dir_mac(&exe_parent, Some(&home), &temp, &writable_only(&[portable.clone()]));

    assert_ne!(plan.dir, portable, "绝不能因为 exe 目录可写就写进 .app 内部");
    assert_eq!(plan.dir, temp.join("zgit"));
    assert_eq!(plan.source, DirSource::Temp);
    assert!(!plan.portable());
}

/* ------------------------------ HOME 缺失 / 空串 ------------------------------ */

#[test]
fn missing_home_degrades_to_temp_with_an_explicit_reason() {
    let temp = PathBuf::from(TEMP);
    let plan = pick_data_dir_mac(Path::new(EXE_PARENT), None, &temp, &|_: &Path| true);

    assert_eq!(plan.dir, temp.join("zgit"));
    assert_eq!(plan.source, DirSource::Temp);
    assert!(!plan.portable(), "降级到 temp 不是便携");

    let reason = plan.fallback_reason.expect("异常降级必须给出原因");
    assert!(reason.contains("HOME"), "要点名 HOME 读不到：{reason}");
    assert!(reason.contains("临时目录"), "要说明落到临时目录：{reason}");
    assert!(reason.contains("ZGIT_DATA_DIR"), "要给逃生口：{reason}");
    assert!(!reason.contains("%APPDATA%"), "mac 文案不能提 %APPDATA%：{reason}");
}

#[test]
fn empty_home_string_is_treated_as_missing_and_never_builds_an_absolute_path() {
    // 空 `HOME` 是真实会发生的（`HOME=` 启动）：`Path::new("").join("Library")` 会得到
    // **相对路径** `Library/Application Support/zgit`，一旦被 `absolute()` 或直接当绝对
    // 路径用，就会相对**当前工作目录**建目录（在 .app 里就是包内部）。
    // 所以空串必须当成「定位不到 home」，直接降级。
    let temp = PathBuf::from(TEMP);
    let plan = pick_data_dir_mac(Path::new(EXE_PARENT), Some(Path::new("")), &temp, &|_: &Path| true);

    assert_eq!(plan.dir, temp.join("zgit"), "空 HOME 必须降级到 temp");
    assert_eq!(plan.source, DirSource::Temp);

    // 绝不能拼出 `/Library/Application Support/zgit`（root 级别）或相对路径版本
    assert_ne!(plan.dir, PathBuf::from("/Library/Application Support/zgit"));
    assert_ne!(plan.dir, PathBuf::from("Library/Application Support/zgit"));
    // 更本质的一条：结果里根本不该出现 `Library` —— 空 HOME 参与的 `join` 一律不许落地。
    // （不用 `is_absolute()`：本用例跑在 Windows 上，`/var/...` 没有盘符不算绝对路径，
    //   那是宿主平台的路径语义差异，与被测逻辑无关。）
    assert!(
        !plan.dir.to_string_lossy().contains("Library"),
        "空 HOME 不许参与路径拼装：{}",
        plan.dir.display()
    );

    let reason = plan.fallback_reason.expect("空 HOME 也必须有原因");
    assert!(!reason.contains("%APPDATA%"), "reason={reason}");
}

/* ------------------------------ 可写性组合 ------------------------------ */

#[test]
fn read_only_application_support_degrades_to_temp() {
    let temp = PathBuf::from(TEMP);
    let home = PathBuf::from("/Users/alice");
    let plan = pick_data_dir_mac(Path::new(EXE_PARENT), Some(&home), &temp, &writable_none());

    assert_eq!(plan.dir, temp.join("zgit"));
    assert_eq!(plan.source, DirSource::Temp);
    let reason = plan.fallback_reason.expect("必须给出回退原因");
    assert!(reason.contains("不可写"), "reason={reason}");
    assert!(!reason.contains("%APPDATA%"), "reason={reason}");
}

#[test]
fn only_temp_writable_still_picks_temp() {
    let temp = PathBuf::from(TEMP);
    let home = PathBuf::from("/Users/alice");
    let plan = pick_data_dir_mac(
        Path::new(EXE_PARENT),
        Some(&home),
        &temp,
        &writable_only(&[temp.join("zgit")]),
    );

    assert_eq!(plan.dir, temp.join("zgit"));
}

/* ------------------------------ 文案 ------------------------------ */

#[test]
fn normal_mac_path_reason_explains_why_not_portable_without_windows_vocabulary() {
    // 正常路径下 `fallback_reason` 也是 `Some` —— 这是**故意**的（设置页要能解释
    // 「为什么我的数据不在程序目录里」）。但文案必须完全用 mac 语汇。
    let home = PathBuf::from("/Users/alice");
    let plan = pick_data_dir_mac(Path::new(EXE_PARENT), Some(&home), Path::new(TEMP), &|_: &Path| true);

    let reason = plan.fallback_reason.expect("正常路径也要有解释文案");
    assert!(reason.contains("Application Support"), "reason={reason}");
    assert!(reason.contains("ZGIT_DATA_DIR"), "要告诉用户便携怎么开：{reason}");
    assert!(!reason.contains("%APPDATA%"), "不能出现 Windows 变量名：{reason}");
    assert!(!reason.contains("程序目录不可写"), "不该说「程序目录不可写」（mac 是不允许，不是写不了）：{reason}");
}

/* 迁移来源（`mac_legacy_prefs_dirs`）整组已随 373c292「删掉旧位置迁移」删除：
   mac 侧不再从 .app 内 data/ 或 <temp>/zgit 捞任何东西。 */
