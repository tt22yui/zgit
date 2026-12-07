//! GitHub Device Flow（v1.2.x）：登录弹窗里「使用网页授权」的后端。
//!
//! ## 为什么是这个流程
//!
//! 桌面 / 开源客户端做 OAuth 有两个硬约束：
//! 1. 普通授权码流程要 `client_secret` 才能把 code 换成 token —— 写进开源客户端等于公开；
//! 2. 也不想为了接收回调在本机起一个 HTTP 服务、登记 `redirect_uri`。
//!
//! Device Flow 两条都不需要：只用 `client_id`（公开信息），用户在自己浏览器里授权，
//! 我们这边**轮询**问「好了吗」。代价是用户要多输一次 8 位码。
//!
//! ## 令牌怎么落地
//!
//! 拿到 `access_token` 后**不落 ZGit 的盘**，照旧交给系统凭据助手（`credential::save`），
//! 和用户手填 PAT 的结果完全一样 —— 命令行 git 也能用，撤销也只在网站上一处。
//!
//! ## 网络边界
//!
//! 只认 `github.com`（企业版的自建 GitHub 走自己的 host，本版不支持）。所有请求
//! 都带 `Accept: application/json`：GitHub 默认回表单编码，解析起来容易踩坑。

use std::time::Duration;

use serde::Serialize;

use crate::error::{AppError, ErrCode};

/// 公开的 OAuth App `client_id`。
///
/// device flow **不需要 client_secret**，所以这个值写进开源仓库是安全的
/// （GitHub CLI 的 client_id 同样在源码里）。它只用来告诉 GitHub「是哪个应用在申请」，
/// 用户在自己的授权页上看到的应用名就是注册时填的 `ZGit`。
pub const GITHUB_CLIENT_ID: &str = "Ov23lisQx1Fs50XpL4lV";

/// 设备码申请地址。
const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
/// 用设备码换令牌的地址。
const TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
/// 取当前令牌属于谁（决定凭据里的用户名）。
const USER_URL: &str = "https://api.github.com/user";

/// GitHub 对没有 UA 的请求会直接 403。
const USER_AGENT: &str = concat!("ZGit/", env!("CARGO_PKG_VERSION"));

/** 申请的权限：`repo` 够克隆 / 推送私有仓库。 */
const SCOPE: &str = "repo";

/** 单次 HTTP 超时：够慢网握手，又不会让界面卡半分钟。 */
const TIMEOUT: Duration = Duration::from_secs(15);

/// 一次「申请设备码」的返回（前端拿它显示 8 位码并打开浏览器）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCode {
    /// 给用户看的 8 位码（形如 `ABCD-1234`）
    pub user_code: String,
    /// 浏览器要打开的页面（`https://github.com/login/device`）
    pub verification_uri: String,
    /// 轮询用的长码，**不显示给用户**
    pub device_code: String,
    /// 建议的轮询间隔（秒）
    pub interval: u64,
    /// 设备码有效期（秒），GitHub 目前是 900
    pub expires_in: u64,
}

/// 一次轮询的结论（前端按 `status` 决定「继续等 / 收工 / 让用户重新来」）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DevicePoll {
    /// `ok` / `pending` / `slow-down` / `expired` / `denied` / `error`
    pub status: String,
    /// 拿到令牌时才有（只在后端流转，前端用它存凭据，不显示）
    pub token: Option<String>,
    /// 令牌属于谁；取不到时为 `None`（调用方退回一个通用用户名）
    pub username: Option<String>,
    /// 给用户看的一句话
    pub detail: String,
    /// `slow-down` 时服务端要求的**新**间隔（秒）
    pub interval: Option<u64>,
}

/// 申请设备码。
///
/// 失败只有两类：网络不通（`ureq::Error`）或 GitHub 拒绝（`device_flow_disabled` 等），
/// 两类都拼成一句能看懂的中文，`detail` 里保留 GitHub 的原文错误码便于排查。
pub fn start_device_flow() -> Result<DeviceCode, AppError> {
    let agent = agent();
    let mut response = agent
        .post(DEVICE_CODE_URL)
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .send_form([("client_id", GITHUB_CLIENT_ID), ("scope", SCOPE)])
        .map_err(|e| AppError::new(ErrCode::GitFailed, format!("申请设备码失败：{e}")))?;
    let text = response
        .body_mut()
        .read_to_string()
        .map_err(|e| AppError::new(ErrCode::GitFailed, format!("读取设备码失败：{e}")))?;
    parse_device_code(&text)
}

/// 轮询一次「授权好了吗」。
///
/// 不返回 `Result`：这个动作本身就是「问一句」，网络抖一下应当由前端决定
/// 「再问一次」，而不是弹一个错误框把整屏清掉。
pub fn poll_device_flow(device_code: &str) -> DevicePoll {
    let agent = agent();
    let response = agent
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .send_form([
            ("client_id", GITHUB_CLIENT_ID),
            ("device_code", device_code),
            (
                "grant_type",
                "urn:ietf:params:oauth:grant-type:device_code",
            ),
        ]);
    let text = match response {
        Ok(mut response) => match response.body_mut().read_to_string() {
            Ok(text) => text,
            Err(e) => {
                return DevicePoll {
                    status: "error".to_string(),
                    token: None,
                    username: None,
                    detail: format!("读取授权结果失败：{e}"),
                    interval: None,
                };
            }
        },
        Err(e) => {
            return DevicePoll {
                status: "error".to_string(),
                token: None,
                username: None,
                detail: format!("连不上 GitHub：{e}"),
                interval: None,
            };
        }
    };

    let mut polled = parse_poll(&text);
    if polled.status == "ok" {
        if let Some(token) = polled.token.clone() {
            polled.username = whoami(&token);
        }
    }
    polled
}

/// 当前令牌属于谁（`GET /user` 的 `login`）。
///
/// 拿不到就返回 `None` —— 这时候调用方填一个通用用户名（`x-access-token`）也能用：
/// GitHub 的 HTTP 认证**只校验令牌**，用户名那栏不参与比对。
fn whoami(token: &str) -> Option<String> {
    let agent = agent();
    let mut response = agent
        .get(USER_URL)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", USER_AGENT)
        .header("Authorization", &format!("Bearer {token}"))
        .call()
        .ok()?;
    let text = response.body_mut().read_to_string().ok()?;
    parse_login(&text)
}

/// 解析「申请设备码」的响应体。
///
/// 成功时 GitHub 回 `user_code` / `device_code` / `verification_uri` / `expires_in` / `interval`；
/// 失败时回 `error` + `error_description`（最常见的是 `device_flow_disabled`，
/// 也就是注册 OAuth App 时忘了勾「Enable Device Flow」）。
pub fn parse_device_code(text: &str) -> Result<DeviceCode, AppError> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| {
        AppError::new(
            ErrCode::GitFailed,
            "GitHub 返回的内容不是 JSON，检查一下网络是不是被代理改写了",
        )
    })?;

    if let Some(error) = value.get("error").and_then(|item| item.as_str()) {
        let description = value
            .get("error_description")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        let friendly = match error {
            "device_flow_disabled" => {
                "这个 GitHub 应用没有开启 Device Flow（注册时少勾了一项），去应用设置里勾上"
            }
            "unauthorized_client" | "incorrect_client_credentials" => {
                "client_id 不被 GitHub 认可，检查是不是复制错了"
            }
            "slow_down" => "请求太频繁，稍等一下",
            _ => "GitHub 拒绝了这次申请",
        };
        return Err(AppError::new(ErrCode::GitFailed, friendly).or_detail(format!(
            "{error} {description}"
        )));
    }

    let user_code = string_field(&value, "user_code")?;
    let device_code = string_field(&value, "device_code")?;
    let verification_uri = string_field(&value, "verification_uri")?;
    Ok(DeviceCode {
        user_code,
        verification_uri,
        device_code,
        interval: u64_field(&value, "interval").unwrap_or(5),
        expires_in: u64_field(&value, "expires_in").unwrap_or(900),
    })
}

/// 解析「换令牌」的响应体。
pub fn parse_poll(text: &str) -> DevicePoll {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return DevicePoll {
            status: "error".to_string(),
            token: None,
            username: None,
            detail: "GitHub 返回的内容不是 JSON".to_string(),
            interval: None,
        };
    };

    if let Some(token) = value
        .get("access_token")
        .and_then(|item| item.as_str())
        .filter(|item| !item.is_empty())
    {
        return DevicePoll {
            status: "ok".to_string(),
            token: Some(token.to_string()),
            username: None,
            detail: "授权成功".to_string(),
            interval: None,
        };
    }

    let error = value
        .get("error")
        .and_then(|item| item.as_str())
        .unwrap_or("unknown");
    let (status, detail) = match error {
        // 用户还没点授权：这是**正常**的中间态，不是错误
        "authorization_pending" => ("pending", "等待你在网页上确认".to_string()),
        // 我们问得太快：GitHub 要求把间隔加 5 秒
        "slow_down" => ("slow-down", "轮询太快，已放慢".to_string()),
        "expired_token" => ("expired", "这个码过期了，重新获取一个".to_string()),
        "access_denied" => ("denied", "你取消了授权，可以重新来一次".to_string()),
        "incorrect_device_code" | "unsupported_grant_type" => {
            ("error", "这个设备码不被接受，重新获取一个".to_string())
        }
        other => ("error", format!("授权失败（{other}）")),
    };
    DevicePoll {
        status: status.to_string(),
        token: None,
        username: None,
        detail,
        interval: if error == "slow_down" { Some(5) } else { None },
    }
}

/// 从 `/user` 的响应里取 `login`。
pub fn parse_login(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    value
        .get("login")
        .and_then(|item| item.as_str())
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
}

fn string_field(value: &serde_json::Value, key: &str) -> Result<String, AppError> {
    value
        .get(key)
        .and_then(|item| item.as_str())
        .map(|item| item.to_string())
        .filter(|item| !item.is_empty())
        .ok_or_else(|| {
            AppError::new(
                ErrCode::GitFailed,
                format!("GitHub 的响应里没有 {key}，没法继续"),
            )
        })
}

fn u64_field(value: &serde_json::Value, key: &str) -> Option<u64> {
    value.get(key).and_then(|item| item.as_u64())
}

/// 统一构造 HTTP agent：超时 + 把 4xx 当正常响应（错误码在 body 里）。
fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_device_code_response() {
        let text = r#"{
            "device_code": "3584d83530557fdd1f46af8289938c8ef79f9dc5",
            "user_code": "WDJB-MJHT",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 5
        }"#;
        let code = parse_device_code(text).expect("应能解析");
        assert_eq!(code.user_code, "WDJB-MJHT");
        assert_eq!(code.verification_uri, "https://github.com/login/device");
        assert_eq!(code.interval, 5);
        assert_eq!(code.expires_in, 900);
    }

    /// 少字段时给默认值，而不是让整条流程因为 GitHub 改字段就崩。
    #[test]
    fn device_code_defaults_interval_and_expiry() {
        let text = r#"{"device_code":"d","user_code":"U","verification_uri":"https://x"}"#;
        let code = parse_device_code(text).expect("应能解析");
        assert_eq!(code.interval, 5);
        assert_eq!(code.expires_in, 900);
    }

    /// 最常见的配置错误：注册 OAuth App 时没勾「Enable Device Flow」。
    #[test]
    fn explains_device_flow_disabled() {
        let text = r#"{"error":"device_flow_disabled","error_description":"Device flow is not enabled"}"#;
        let err = parse_device_code(text).unwrap_err();
        assert!(err.message.contains("Device Flow"), "{}", err.message);
    }

    #[test]
    fn rejects_non_json_device_code_body() {
        let err = parse_device_code("<html>502</html>").unwrap_err();
        assert!(err.message.contains("JSON"));
    }

    #[test]
    fn parses_successful_token_response() {
        let polled = parse_poll(r#"{"access_token":"gho_abc","token_type":"bearer","scope":"repo"}"#);
        assert_eq!(polled.status, "ok");
        assert_eq!(polled.token.as_deref(), Some("gho_abc"));
    }

    /// 「还没授权」是中间态，不能被当成失败弹窗。
    #[test]
    fn pending_is_not_an_error() {
        let polled = parse_poll(r#"{"error":"authorization_pending"}"#);
        assert_eq!(polled.status, "pending");
        assert!(polled.token.is_none());
        assert!(polled.detail.contains("等待"));
    }

    #[test]
    fn slow_down_asks_for_a_longer_interval() {
        let polled = parse_poll(r#"{"error":"slow_down"}"#);
        assert_eq!(polled.status, "slow-down");
        assert_eq!(polled.interval, Some(5));
    }

    #[test]
    fn maps_terminal_errors() {
        assert_eq!(parse_poll(r#"{"error":"expired_token"}"#).status, "expired");
        assert_eq!(parse_poll(r#"{"error":"access_denied"}"#).status, "denied");
        assert_eq!(parse_poll(r#"{"error":"weird"}"#).status, "error");
        assert_eq!(parse_poll("not json").status, "error");
    }

    #[test]
    fn parses_login_from_user_response() {
        assert_eq!(parse_login(r#"{"login":"tt22yui","id":1}"#).as_deref(), Some("tt22yui"));
        // 空 / 缺字段都当「取不到」，由调用方退回通用用户名
        assert!(parse_login(r#"{"login":"   "}"#).is_none());
        assert!(parse_login(r#"{"id":1}"#).is_none());
        assert!(parse_login("oops").is_none());
    }
}
