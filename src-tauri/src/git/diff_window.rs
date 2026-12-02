//! 对比窗口（架构文档 §A3.2 #14/#15、§A5④、P0-6/R-10）。
//!
//! 行为（改动后：**只有一个窗口，多个文件用标签页**）：
//! 1. 构造 `DiffPayload`（`diff::build_payload`）；
//! 2. **去重**：同一 `(path, source, object)` 已经开过 → 不新增标签，直接激活已有标签；
//! 3. 未命中 → 在注册表里 `insert` 拿到新的 `tab-N`；
//! 4. 窗口已存在（label 固定 `"diff"`）→ `emit_to("diff", "diff:open", { tabId })`
//!    通知已开窗口并 `set_focus()` 提到前台，**绝不新建第二个窗口**；
//! 5. 窗口不存在 → 建窗，URL 只有 `?win=diff`（**不再带 label**）；
//! 6. 建窗失败**不报错**：返回 `window_opened=false` + payload，前端渲染应用内浮层
//!    （降级浮层只显示单份 diff、**没有标签条**——这是刻意的，见 `FloatDiff.tsx`）。

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::diff;
use crate::error::{AppError, ErrCode};
use crate::models::{DiffPayload, DiffWindowRequest, DiffWindowResult};
use crate::state::{AppState, DIFF_WINDOW_LABEL};

/// 通知已开窗口「多了一个标签」的事件名。
pub const DIFF_OPEN_EVENT: &str = "diff:open";

/// `diff:open` 的事件载荷（前端 `listen('diff:open')` 里读 `payload.tabId`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffOpenEvent {
    /// 需要激活的标签 id（`tab-N`）
    pub tab_id: String,
}

/// 取路径的文件名（`a/b/c.txt` → `c.txt`，兼容 `\`）。
///
/// 只用于窗口标题：`<文件名> — 泽吉`（任务栏 / Alt-Tab 里能分辨是哪个文件）。
pub fn short_name(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or(path)
        .to_string()
}

/// 打开（或降级）对比窗口。
pub fn open(
    app: &AppHandle,
    state: &AppState,
    req: &DiffWindowRequest,
) -> Result<DiffWindowResult, AppError> {
    // 1) 先构造数据：数据失败（如路径不存在）直接报错，不占标签位
    let payload = diff::build_payload(req, DIFF_WINDOW_LABEL)?;
    Ok(open_resolved(app, state, req, payload, crate::models::Vcs::Git))
}

/// 「数据已经算好」之后的开窗流程（v0.4.12 从 `open` 里拆出来）。
///
/// 拆的理由：svn 的 diff 文本必须由 `svn::diff` 产出（`Index:` 头、二进制判定都不一样），
/// 但**开窗、去重、事件通知、建窗失败降级**这四件事两边一字不差 —— 复制一份必然漂移。
/// 于是 git 侧保持 `open`（先算再开），svn 侧自己算完调这里。
///
/// 返回 `window_opened=false` 表示建窗失败（前端走应用内浮层），**不是**错误。
pub fn open_resolved(
    app: &AppHandle,
    state: &AppState,
    req: &DiffWindowRequest,
    payload: DiffPayload,
    vcs: crate::models::Vcs,
) -> DiffWindowResult {
    /*
     * 2) 去重 + 登记，**一次锁里做完**。
     *
     * v0.4.12：这里原来是「find_duplicate → 再 insert」两次拿锁。双击文件会连发两条
     * `svn_diff` / `open_diff_window`，两条都可能在空档里 miss 去重、各插一个标签 ——
     * 同一个文件两个 tab，关掉一个后端仍认为「还有标签」不关窗，用户看到的是
     * 「点了 × 没反应」。改成原子的 `insert_unique`。
     */
    let (tab_id, payload, created) = {
        let mut registry = state.diff_registry();
        registry.insert_unique(payload, req.clone(), vcs)
    };

    // 3) 窗口已存在 → 只发事件 + 提到前台（**不新建窗口**）
    if let Some(window) = app.get_webview_window(DIFF_WINDOW_LABEL) {
        // 新标签和「去重后重新激活」走同一条事件：前端收到后重拉列表并切到该 tab
        if let Err(e) = app.emit_to(
            DIFF_WINDOW_LABEL,
            DIFF_OPEN_EVENT,
            DiffOpenEvent { tab_id: tab_id.clone() },
        ) {
            // 事件发不出去说明窗口句柄异常；此时不能降级成浮层（会看到两份内容），
            // 只记录日志并照常把窗口提到前台，标签数据仍在注册表里等下次首帧拉取。
            eprintln!("[zgit] 通知对比窗口新增标签失败：{e}");
        }
        let _ = window.set_focus();
        return DiffWindowResult {
            window_opened: true,
            label: DIFF_WINDOW_LABEL.to_string(),
            tab_id,
            payload,
        };
    }

    // 4) 窗口不存在 → 创建唯一的对比窗口（与主窗口同一套平台外观）
    let url = WebviewUrl::App("index.html?win=diff".into());
    let mut builder = WebviewWindowBuilder::new(app, DIFF_WINDOW_LABEL, url)
        .title(format!("{} — 泽吉", short_name(&payload.path)))
        .inner_size(1180.0, 820.0)
        .min_inner_size(720.0, 480.0)
        // 与主窗口同理：先隐藏，等前端首帧画完由 `revealWindow()` 显示，避免白底闪一帧
        .visible(false)
        .center();

    // 平台外观：两套形态，靠 `cfg` 隔离，**不能**写成运行时判断 ——
    // `title_bar_style` / `hidden_title` 在 tauri 2.12 上是 `#[cfg(target_os = "macos")]`
    // 的方法，非 mac 构建里根本不存在。
    //
    // - Windows：无边框 + 透明 + 关 DWM 阴影，由前端 `.diff-win-bar` + 自绘三键接管。
    //   保留阴影时，WebView2 的透明渲染表面比客户区多 1px，最外一圈会被 fringe 成绿色
    //   （实测 RGB(38,134,38)，左/右/下三边各 1px）；`tauri.conf.json` 的主窗口已按同样
    //   理由设 `shadow: false`，这里必须同步，否则子窗口还是绿边。
    // - macOS：交给系统原生装饰（Overlay = 保留红绿灯、标题栏透明覆盖在内容上），
    //   与 `tauri.macos.conf.json` 的主窗口配置保持一致（那边同样不透明、不关阴影）。
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).transparent(true).shadow(false);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .decorations(true)
            .transparent(false)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    let built = builder.build();

    match built {
        Ok(window) => {
            // DPI：1180×820 是逻辑像素，在高缩放下可能比工作区还高 —— 按当前显示器收口。
            // 锚点取主窗口所在显示器，避免对比窗口跑到另一块屏上。
            let anchor = app
                .get_webview_window("main")
                .and_then(|main| main.current_monitor().ok().flatten());
            crate::window_fit::apply(
                &window,
                crate::window_fit::DIFF_DESIRED,
                crate::window_fit::DIFF_MIN,
                crate::window_fit::DIFF_FLOOR,
                anchor,
            );
            // 兜底：前端若因异常没有调用 show()，600ms 后强制显示 ——
            // 否则用户点了文件，窗口"打开"了却永远看不见。
            let guard = window.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(600));
                if matches!(guard.is_visible(), Ok(false)) {
                    let _ = guard.show();
                }
            });
            DiffWindowResult {
                window_opened: true,
                label: DIFF_WINDOW_LABEL.to_string(),
                tab_id,
                payload,
            }
        }
        Err(e) => {
            /*
             * 建窗失败有两种：真的建不起来（WebView2 异常），以及**并发的另一条请求
             * 刚把同一个 label 的窗口建好**（双击文件会连发两条）。后者不是失败：
             * 复查一次窗口，在就按成功处理 —— 否则前端会把同一份 diff 再画一遍浮层。
             */
            // 并发的那条可能正在建窗：给它一点时间（我们在线程池上，不占主线程）
            let mut arrived = app.get_webview_window(DIFF_WINDOW_LABEL);
            for _ in 0..12 {
                if arrived.is_some() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
                arrived = app.get_webview_window(DIFF_WINDOW_LABEL);
            }
            if let Some(window) = arrived {
                let _ = app.emit_to(
                    DIFF_WINDOW_LABEL,
                    DIFF_OPEN_EVENT,
                    DiffOpenEvent { tab_id: tab_id.clone() },
                );
                let _ = window.set_focus();
                return DiffWindowResult {
                    window_opened: true,
                    label: DIFF_WINDOW_LABEL.to_string(),
                    tab_id,
                    payload,
                };
            }
            eprintln!("[zgit] 创建对比窗口失败，降级为应用内浮层：{e}");
            // 建窗失败就把刚登记的标签撤掉：否则注册表里留一条「永远没有窗口」的孤儿标签，
            // 下次点同一文件会被误判为「已有标签 → 复用」，结果什么都不显示。
            if created {
                state.diff_registry().remove(&tab_id);
            }
            DiffWindowResult {
                window_opened: false,
                label: DIFF_WINDOW_LABEL.to_string(),
                tab_id,
                payload,
            }
        }
    }
}


/// 切换某个标签的「忽略空白」并重算 diff（v0.3.2）。
///
/// 为什么要在 Rust 侧重算，而不是前端把空白行藏掉：
/// - hunk 头里的 `-o,n +n,m` 是 git 算的，藏行之后行号全错；
/// - `-w` 会让「只差空白」的整块**消失**，块数也跟着变（前端要重排高亮）。
///
/// 重算用的是注册表里存着的原始请求（`request_of`），只把 `ignore_ws` 换掉 ——
/// 前端不需要回传 repo_path / source / object 这些它本来就没有的东西。
///
/// 锁的顺序：**先取请求（clone）→ 放锁 → 跑 git → 再拿锁写回**。
/// 中间那段 git 可能几百毫秒，绝不能持有 `diff_registry` 的 Mutex。
pub fn set_ignore_ws(
    state: &AppState,
    tab_id: &str,
    ignore_ws: bool,
) -> Result<DiffPayload, AppError> {
    reselect(state, tab_id, |req| req.ignore_ws = ignore_ws)
}

/// 切换某个标签的「全文件」并重算 diff（v0.3.10）。
///
/// 与 `set_ignore_ws` 同一套机制：全文件靠 `git diff -U999999` 让**整份文件**落进一个 hunk，
/// 前端做不到（前端手里只有 hunk，没有文件内容）。关掉就回到 git 默认的 ±3 行上下文。
///
/// 注意：全文件的文本量随文件长度增长，越过 `diff::MAX_LINES` 时
/// `build_payload` 会自动退回 hunk 视图，回读的 `full_context` 因此可能是 `false` ——
/// 前端按钮接住即可，不要假设它一定等于传进来的值。
pub fn set_full_context(
    state: &AppState,
    tab_id: &str,
    full_context: bool,
) -> Result<DiffPayload, AppError> {
    reselect(state, tab_id, |req| req.full_context = full_context)
}

/// 按「改一个开关 → 重算 → 写回注册表」的公共流程重选 diff 视图。
///
/// 锁的顺序：**先取请求（clone）→ 放锁 → 跑 git → 再拿锁写回**。
/// 中间那段 git 可能几百毫秒，绝不能持有 `diff_registry` 的 Mutex。
fn reselect<F>(state: &AppState, tab_id: &str, mutate: F) -> Result<DiffPayload, AppError>
where
    F: FnOnce(&mut DiffWindowRequest),
{
    let mut req = {
        state
            .diff_registry()
            .request_of(tab_id)
            .ok_or_else(|| AppError::new(ErrCode::PathMissing, "这条比对标签已经不存在"))?
    };
    mutate(&mut req);

    /*
     * 按标签自己的取数方式重算（v0.4.12）：svn 工作副本上跑 `git diff -w` 必然失败，
     * 以前窗口里只有 git 标签时这条分支不存在，接了 svn 就必须分派。
     */
    let vcs = state.diff_registry().vcs_of(tab_id).unwrap_or(crate::models::Vcs::Git);
    let payload = match vcs {
        crate::models::Vcs::Svn => crate::svn::diff::payload(&req)?,
        crate::models::Vcs::Git => diff::build_payload(&req, DIFF_WINDOW_LABEL)?,
    };
    let mut registry = state.diff_registry();
    registry
        .replace_payload(tab_id, &payload)
        .ok_or_else(|| AppError::new(ErrCode::PathMissing, "这条比对标签已经不存在"))?;
    // 回读注册表里的权威值（`tab_id` / `label` 由它填）
    registry
        .get(tab_id)
        .cloned()
        .ok_or_else(|| AppError::new(ErrCode::PathMissing, "这条比对标签已经不存在"))
}

/// 关闭一个标签；返回 `true` 表示「注册表空了，窗口已一并关闭」。
pub fn close_tab(app: &AppHandle, state: &AppState, tab_id: &str) -> bool {
    let empty = {
        let mut registry = state.diff_registry();
        // 未知 id 也当作「没有标签了」的判定依据交给注册表真实状态，不做乐观假设
        let _ = registry.remove(tab_id);
        registry.is_empty()
    };
    if !empty {
        return false;
    }
    // 关掉最后一个标签 → 关窗（窗口 Destroyed 事件里还会再 `clear()` 一次，幂等）
    if let Some(window) = app.get_webview_window(DIFF_WINDOW_LABEL) {
        if let Err(e) = window.close() {
            eprintln!("[zgit] 关闭对比窗口失败：{e}");
        }
    }
    true
}

/// 窗口关闭后清空全部标签（由 `zgit/app.rs` 的 `on_window_event` 调用）。
pub fn forget_all(state: &AppState) {
    state.diff_registry().clear();
}

/// 该 label 是否是对比窗口（精确匹配 `"diff"`，不再有 `diff-1..6`）。
pub fn is_diff_label(label: &str) -> bool {
    label == DIFF_WINDOW_LABEL
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_only_the_single_diff_label() {
        assert!(is_diff_label("diff"));
        // 旧的多窗口 label 一律不再算 diff 窗口
        assert!(!is_diff_label("diff-1"));
        assert!(!is_diff_label("diff-42"));
        assert!(!is_diff_label("main"));
        assert!(!is_diff_label("diffx"));
        assert!(!is_diff_label(""));
    }

    #[test]
    fn short_name_takes_last_segment() {
        assert_eq!(short_name("src/graph.js"), "graph.js");
        assert_eq!(short_name("src\\lib\\ipc.ts"), "ipc.ts");
        assert_eq!(short_name("README.md"), "README.md");
        // 尾部分隔符不会给出空名字
        assert_eq!(short_name("src/win/"), "win");
        // 极端情况：全是分隔符 → 退回原文，不 panic
        assert_eq!(short_name("/"), "/");
    }

    #[test]
    fn diff_open_event_serializes_camel_case() {
        let event = DiffOpenEvent { tab_id: "tab-7".to_string() };
        let json = serde_json::to_string(&event).expect("序列化应成功");
        assert_eq!(json, r#"{"tabId":"tab-7"}"#);
    }
}
