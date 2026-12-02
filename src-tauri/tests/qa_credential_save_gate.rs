//! QA 独立复核（v0.34 第二轮）—— `credential::save` 的「没有助手就别写」闸。
//!
//! 为什么单开一个测试二进制：要验证「无 helper 时 `save` 必须报错」，就必须让
//! `git config --get-all credential.helper` 读不到本机的真实配置 —— 靠 `GIT_CONFIG_GLOBAL`
//! + `GIT_CONFIG_NOSYSTEM` 把**子进程**的配置隔离开。这两个环境变量是进程级的，
//! 和别的用例混在同一个二进制里会互相污染，所以单独一个文件（cargo 每个 `tests/*.rs`
//! 是独立进程）。
//!
//! 硬约束：
//! - 只写 `tempfile` 临时目录，**绝不**碰用户的 Windows 凭据管理器 / `~/.git-credentials`；
//! - 配置隔离后 `credential.helper` 指向 `store --file=<临时文件>`，写坏了也只是临时文件；
//! - 断言只看可观察结果（`Result`、临时凭据文件的内容），不看内部实现。

use std::fs;
use std::path::{Path, PathBuf};

use tempfile::TempDir;

use zgit_lib::credential::{probe, save};

/// git 配置里的路径要用 `/`，反斜杠在 config 文件里是转义符。
fn cfg_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 把全局配置指到 `path`，并禁掉系统级配置（`GIT_CONFIG_NOSYSTEM`）。
fn isolate_config(path: &Path) {
    std::env::set_var("GIT_CONFIG_GLOBAL", path);
    std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
}

/// 一个既不是仓库、也没有任何局部配置的工作目录。
fn work_dir(tmp: &TempDir) -> PathBuf {
    let dir = tmp.path().join("work");
    fs::create_dir_all(&dir).expect("create work dir");
    dir
}

/// ① 没有任何助手 → `save` 必须**明确拒绝**（不能空跑出 `Ok`）；
/// ② 配了 `store` 助手 → 真的写进该文件（正例，证明闸没有拦正常路径）；
/// ③ 传一个不存在的目录 → 退回临时目录，**不**报「路径不存在」，结论仍按有无助手走。
///
/// 三步必须串行（都改同一个进程的环境变量），所以是一个 `#[test]`。
#[test]
fn save_refuses_without_helper_and_writes_with_one() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let work = work_dir(&tmp);

    // ---------- ① 无助手：假成功必须被堵死 ----------
    let empty_cfg = tmp.path().join("empty.gitconfig");
    fs::write(&empty_cfg, "").expect("write empty config");
    isolate_config(&empty_cfg);

    let probe_no_helper = probe(Some(&work));
    assert!(
        !probe_no_helper.has_helper,
        "隔离配置后应当探测不到助手：{probe_no_helper:?}"
    );
    assert!(probe_no_helper.helper.trim().is_empty());

    let err = save(Some(&work), "example.com", "qa-user", "ghp_FAKE_TOKEN")
        .expect_err("没有助手时必须报错，不能返回 Ok（那就是假成功）");
    assert!(
        err.message.contains("没有配置凭据助手"),
        "错误文案应点明「没有助手」而不是别的：{}",
        err.message
    );

    // ---------- ② 有 store 助手：写进去（临时文件，不碰真实凭据库） ----------
    let creds = tmp.path().join("creds-from-save.txt");
    let cfg = tmp.path().join("store.gitconfig");
    fs::write(
        &cfg,
        format!("[credential]\n\thelper = store --file={}\n", cfg_path(&creds)),
    )
    .expect("write store config");
    isolate_config(&cfg);

    let probe_with_helper = probe(Some(&work));
    assert!(
        probe_with_helper.has_helper,
        "配了 store 之后 has_helper 必须为 true：{probe_with_helper:?}"
    );

    save(Some(&work), "https://GitHub.com/a/b.git", " qa-user ", "ghp_FAKE_TOKEN\n")
        .expect("有助手时保存应当成功");

    let written = fs::read_to_string(&creds).expect("store 助手应当写出凭据文件");
    assert!(
        written.contains("github.com"),
        "主机名应当被归一化后写进助手（不是整条 URL）：{written}"
    );
    assert!(written.contains("qa-user"), "用户名应原样写入：{written}");
    assert!(
        !written.contains('\n') || written.lines().count() == 1,
        "一条记录只有一行：{written}"
    );
    // 令牌被 trim 过（尾随换行不能进助手，否则下一条记录会错位）
    assert!(
        !written.contains("ghp_FAKE_TOKEN\n\n"),
        "尾部换行应当被去掉：{written}"
    );

    // ---------- ③ 目录不存在：退回临时目录，不误报「路径不存在」 ----------
    let missing = Path::new("D:/nope/zgit-not-a-dir");
    assert!(!missing.is_dir());

    // 3a：无助手 + 目录不存在 → 仍然报「没有助手」（不是 PathMissing，也不是 Ok）
    isolate_config(&empty_cfg);
    let err = save(Some(missing), "example.com", "qa-user", "ghp_FAKE_TOKEN")
        .expect_err("无助手时目录不存在也必须报「没有助手」");
    assert!(
        err.message.contains("没有配置凭据助手"),
        "cwd 不存在不该让结论变成别的错误：{}",
        err.message
    );

    // 3b：有助手 + 目录不存在 → 成功（`working_dir` 已经退回临时目录）
    isolate_config(&cfg);
    let creds_before = fs::read_to_string(&creds).expect("read creds");
    save(Some(missing), "gitee.com", "qa-user", "ghp_FAKE_TOKEN_2")
        .expect("目录不存在时应退回临时目录继续，而不是报错");
    let creds_after = fs::read_to_string(&creds).expect("read creds");
    assert!(creds_after.contains("gitee.com"), "第二次写入应当成功：{creds_after}");
    assert_ne!(creds_before, creds_after, "凭据文件应当真的被追加了一条");
}
