//! QA 独立复核（v0.34）—— 认证失败的**分流判定**：SSH（换钥匙）vs HTTP(S)（填令牌）。
//!
//! 为什么单开一个测试二进制：`error.rs` 的内联用例只覆盖了 SSH 的两句，
//! 「HTTP Basic: Access denied」和「could not read Username … terminal prompts disabled」
//! 这两句**没有**任何用例守着。而这条分流是 v0.34 的核心契约：
//! 判错方向的代价是「SSH 用户被引导去填一个永远没用的令牌」。
//!
//! 断言只看**错误码**（前端唯一契约），不看中文文案 —— 文案会改，码不能乱。
//!
//! 覆盖：
//! 1. `Permission denied (publickey)`（scp 风格 / 不带前缀）→ `SSH_AUTH_REQUIRED`；
//! 2. `Permission denied (publickey,keyboard-interactive)`（ssh 会列出全部可用方式）→ `SSH_AUTH_REQUIRED`；
//! 3. `could not read Username … terminal prompts disabled` → `AUTH_REQUIRED`；
//! 4. `remote: HTTP Basic: Access denied` / `The requested URL returned error: 401` → `AUTH_REQUIRED`
//!    （v0.34 已补：原来这两句不命中任何关键字，会落进 `GIT_FAILED` 的死胡同）；
//! 5. 真实 git 的**多行** stderr（GitLab / GitHub 的样子）仍落在正确的码上；
//! 6. 串行化后的字符串就是前端 `ERR_CODES` 里的那个字面量。

use zgit_lib::error::{classify_stderr, failed_command, ErrCode};

/// 单行 stderr 的分流判定。
#[test]
fn single_line_stderr_maps_to_the_right_code() {
    // ---- SSH：私钥不被接受 ----
    assert_eq!(
        classify_stderr("git@github.com: Permission denied (publickey)."),
        Some(ErrCode::SshAuthRequired),
        "scp 风格的 SSH 拒绝必须走 SSH_AUTH_REQUIRED"
    );
    assert_eq!(
        classify_stderr("Permission denied (publickey,keyboard-interactive)."),
        Some(ErrCode::SshAuthRequired),
        "ssh 列出多种可用方式时仍然是 publickey 拒绝"
    );
    assert_eq!(
        classify_stderr("git@github.com: Permission denied (publickey,password)."),
        Some(ErrCode::SshAuthRequired)
    );

    // ---- HTTP(S)：要令牌 ----
    assert_eq!(
        classify_stderr("fatal: could not read Username for 'https://x': terminal prompts disabled"),
        Some(ErrCode::AuthRequired),
        "GIT_TERMINAL_PROMPT=0 下的 HTTP 远端仍是 AUTH_REQUIRED"
    );
    assert_eq!(
        classify_stderr("fatal: Authentication failed for 'https://example.com/a/b.git/'"),
        Some(ErrCode::AuthRequired)
    );
}

/// GitLab / GitHub 的 HTTP Basic 401 必须落 `AUTH_REQUIRED`（v0.34 修复，原为已知缺口）。
///
/// 这两句里既没有 `authentication failed` 也没有 `could not read username`，
/// 修复前整条 stderr 会落进兜底的 `GIT_FAILED` —— 用户看到「git 命令执行失败」，
/// 弹窗上**没有登录入口**，正是这次要消灭的那条死胡同的另一种版本。
#[test]
fn http_basic_access_denied_is_classified_as_auth_required() {
    assert_eq!(
        classify_stderr("remote: HTTP Basic: Access denied"),
        Some(ErrCode::AuthRequired),
        "单行 GitLab 401 也必须给登录入口"
    );

    // 更贴近真实输出的那一版（仍然没有 `authentication failed`）：同样要认出来。
    let gitlab_401_without_authentication_failed =
        "remote: HTTP Basic: Access denied\n\
         fatal: unable to access 'https://gitlab.com/a/b.git/': The requested URL returned error: 401";
    assert_eq!(
        classify_stderr(gitlab_401_without_authentication_failed),
        Some(ErrCode::AuthRequired),
        "`fatal: unable to access … returned error: 401` 也要落 AUTH_REQUIRED"
    );
}

/// 单独一句 `returned error: 401`（前面没有 `remote:` 前缀）同样要命中。
///
/// 有的 git 版本只把 `fatal:` 那一行交给 stderr，`remote:` 那行被吞掉；
/// 只认 `access denied` 的话，这些机器上仍然是死胡同。
#[test]
fn bare_401_line_alone_is_classified_as_auth_required() {
    assert_eq!(
        classify_stderr(
            "fatal: unable to access 'https://example.com/a/b.git/': The requested URL returned error: 401"
        ),
        Some(ErrCode::AuthRequired),
        "只含 `returned error: 401` 的单行 stderr 也必须给登录入口"
    );
    // 401 的判定不能把 404 也吞进来（那不是认证问题，重填令牌也没用）
    assert_eq!(
        classify_stderr(
            "fatal: unable to access 'https://example.com/a/b.git/': The requested URL returned error: 404"
        ),
        None,
        "404 不是认证失败：不能给用户一个填了也没用的登录入口"
    );
}

/// 真实 git 输出的样子：多行、带 `remote:` 前缀。分类不能因为多了几行就翻车。
#[test]
fn real_world_multiline_stderr_still_classifies() {
    // GitHub over HTTPS（令牌缺失 / 过期）
    let github_https = "remote: Invalid username or password.\n\
                        fatal: Authentication failed for 'https://github.com/a/b.git/'";
    assert_eq!(classify_stderr(github_https), Some(ErrCode::AuthRequired));

    // GitHub over SSH（公钥没登记）
    let github_ssh = "git@github.com: Permission denied (publickey).\n\
                      fatal: Could not read from remote repository.\n\n\
                      Please make sure you have the correct access rights\n\
                      and the repository exists.";
    assert_eq!(classify_stderr(github_ssh), Some(ErrCode::SshAuthRequired));

    // GitLab over HTTPS（两行 401）
    let gitlab_https = "remote: HTTP Basic: Access denied\n\
                        remote: You must use a personal access token with 'read_repository' or \
                        'write_repository' scope for Git over HTTP.\n\
                        fatal: Authentication failed for 'https://gitlab.com/a/b.git/'";
    assert_eq!(classify_stderr(gitlab_https), Some(ErrCode::AuthRequired));
}

/// 分流必须落到**不同的**码上：这是 v0.34 的全部意义所在。
#[test]
fn ssh_and_https_never_share_a_code() {
    let ssh = classify_stderr("git@github.com: Permission denied (publickey).");
    let https = classify_stderr("fatal: Authentication failed for 'https://github.com/a/b.git/'");
    assert_eq!(ssh, Some(ErrCode::SshAuthRequired));
    assert_eq!(https, Some(ErrCode::AuthRequired));
    assert_ne!(ssh, https, "两者共用错误码 = SSH 用户被引导去填令牌");
}

/// **顺序副作用**（v0.34 第二轮 QA）：SSH 判定前移 + HTTP 组新增 `access denied` / `401`
/// 之后，别的失败**不能被吞**。
///
/// 判错的代价是不对称的：把网络故障判成「要凭据」，用户会拿到一张填了也没用的登录表单。
#[test]
fn wider_auth_keywords_do_not_swallow_other_failures() {
    // ① 非快进仍是 NON_FAST_FORWARD（它排在最前面，不该被 401/access denied 影响）
    assert_eq!(
        classify_stderr(
            "! [rejected]        main -> main (non-fast-forward)\n\
             error: failed to push some refs to 'https://github.com/a/b.git'"
        ),
        Some(ErrCode::NonFastForward)
    );
    /*
     * 只有 `hint:` 行、没有 `! [rejected]` 的 stderr 分类不出来 —— 这不是真问题：
     * git 在拒绝推送时**总会**先打印 `! [rejected]`，hint 只是补充说明。
     * 这条把现状钉住，避免以后有人以为 hint 行才是判据。
     */
    assert_eq!(
        classify_stderr(
            "hint: Updates were rejected because the tip of your current branch is behind"
        ),
        None
    );

    // ② 仓库不存在 / 404 / 500 都不是认证问题
    assert_eq!(
        classify_stderr("remote: Repository not found.\nfatal: repository 'https://x/a/b.git/' not found"),
        None,
        "仓库不存在 ≠ 要凭据（GitHub 私有仓库也这么回，但重填令牌解决不了拼错的地址）"
    );
    assert_eq!(
        classify_stderr(
            "fatal: unable to access 'https://x/a.git/': The requested URL returned error: 404"
        ),
        None
    );
    assert_eq!(
        classify_stderr(
            "fatal: unable to access 'https://x/a.git/': The requested URL returned error: 500"
        ),
        None
    );

    // ③ 网络层故障不能被当成认证失败（否则用户被引导去填一个用不上的令牌）
    assert_eq!(
        classify_stderr("fatal: unable to access 'https://x/a.git/': Could not resolve host: x"),
        None,
        "DNS 失败不是认证失败"
    );
    assert_eq!(
        classify_stderr(
            "fatal: unable to access 'https://x/a.git/': SSL certificate problem: unable to get local issuer certificate"
        ),
        None,
        "证书问题不是认证失败"
    );

    // ④ SSH 的 publickey 拒绝不能被更宽的 `access denied` 抢走（顺序：先 SSH 后 HTTP）
    assert_eq!(
        classify_stderr(
            "remote: Access denied\n\
             git@github.com: Permission denied (publickey).\n\
             fatal: Could not read from remote repository."
        ),
        Some(ErrCode::SshAuthRequired),
        "同一段 stderr 里两句话都在时，SSH 判定优先"
    );
}

/// 记录（不修）：真实 push 被拒的几句「授权不足」，当前落在兜底的 `GIT_FAILED`。
///
/// 它们**不是**凭据过期：填一次令牌改变不了「你没有这个仓库的写权限」。
/// 落 `GIT_FAILED` 的表现是 toast「git 命令执行失败」+ stderr 原文，用户能看懂但不够友好。
/// 这一组用例锁的是现状 —— 哪天给它们单独的错误码，这里要跟着改。
#[test]
fn push_permission_denied_without_auth_semantics_stays_generic() {
    // GitLab：无写权限（HTTP 与 SSH 都这么回）
    assert_eq!(
        classify_stderr("remote: You are not allowed to push code to this project."),
        None,
        "现状：无写权限落 GIT_FAILED"
    );
    // 分支保护 / pre-receive 钩子拒绝（`[remote rejected]` 不含 `[rejected]` 这个子串）
    assert_eq!(
        classify_stderr(
            "! [remote rejected] main -> main (pre-receive hook declined)\n\
             error: failed to push some refs to 'https://gitlab.com/a/b.git'"
        ),
        None,
        "现状：钩子拒绝落 GIT_FAILED"
    );
}


/// 端到端：`failed_command` 的码 + 串行化后的字面量（前端 `ERR_CODES` 靠它匹配）。
#[test]
fn failed_command_serializes_the_new_code() {
    let err = failed_command("push", "git@github.com: Permission denied (publickey).");
    assert_eq!(err.code, ErrCode::SshAuthRequired);
    assert_eq!(
        serde_json::to_value(&err).expect("serialize")["code"],
        "SSH_AUTH_REQUIRED"
    );

    let err = failed_command(
        "push",
        "fatal: could not read Username for 'https://x': terminal prompts disabled",
    );
    assert_eq!(err.code, ErrCode::AuthRequired);
    assert_eq!(
        serde_json::to_value(&err).expect("serialize")["code"],
        "AUTH_REQUIRED"
    );
}
