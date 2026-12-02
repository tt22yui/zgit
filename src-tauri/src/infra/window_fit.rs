//! DPI 适配：把「设计稿里的逻辑像素尺寸」收进当前显示器的工作区。
//!
//! 为什么需要这一层：`tauri.conf.json` 里的 `width/height/minWidth/minHeight` 都是**逻辑像素**。
//! 在 125% / 150% 缩放下，逻辑分辨率会显著变小（例如 1920×1080@125% → 1536×832 逻辑），
//! 写死 1440×900 的窗口就会超出屏幕高度、底部被系统裁掉；`minWidth: 1100` 在
//! 1366×768@150%（910×485 逻辑）上更是**永远装不下**。
//!
//! 这里只做两件事：
//! 1. `fit()` —— 纯函数，给定「期望尺寸 / 期望最小尺寸 / 兜底下限 / 可用工作区」，算出最终尺寸；
//! 2. `apply()` / `clamp()` —— 把结果写给窗口（创建时一次性设置；缩放变化时只收缩，不动用户手动调过的尺寸）。

use tauri::{LogicalSize, Manager, Monitor, WebviewWindow};

/// 可用工作区里只用到 94%：给任务栏、窗口阴影、贴边吸附留余量。
pub const USABLE_RATIO: f64 = 0.94;

/// 主窗口：设计稿尺寸 / 期望最小尺寸 / 极端情况下允许压到的下限。
pub const MAIN_DESIRED: (f64, f64) = (1440.0, 900.0);
pub const MAIN_MIN: (f64, f64) = (1000.0, 620.0);
pub const MAIN_FLOOR: (f64, f64) = (760.0, 480.0);

/// 对比窗口：同理，但可以更窄。
pub const DIFF_DESIRED: (f64, f64) = (1180.0, 820.0);
pub const DIFF_MIN: (f64, f64) = (720.0, 480.0);
pub const DIFF_FLOOR: (f64, f64) = (560.0, 360.0);

/// `fit()` 的结果（单位：逻辑像素）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fit {
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
}

impl Fit {
    pub fn size(self) -> LogicalSize<f64> {
        LogicalSize::new(self.width, self.height)
    }

    pub fn min_size(self) -> LogicalSize<f64> {
        LogicalSize::new(self.min_width, self.min_height)
    }
}

/// 单个维度的收口：先压到 `usable` 以内，再保证不低于 `floor`（`floor` 比 `usable` 还大时以 `usable` 为准）。
fn clamp_dim(desired: f64, floor: f64, usable: f64) -> f64 {
    let upper = usable.max(1.0);
    let lower = floor.min(upper);
    desired.max(lower).min(upper).round()
}

/// 最小尺寸的取法：
/// - 工作区装得下设计最小尺寸 → 用设计值（例如 1000×620），别让用户缩到布局会崩；
/// - 装不下 → 退到兜底下限（例如 760），让用户还能继续缩小（此时靠 CSS 紧凑断点兜住三栏）。
/// 无论哪种，都不能超过工作区本身。
fn pick_min(min_design: f64, floor: f64, usable: f64) -> f64 {
    let want = if usable >= min_design { min_design } else { floor };
    want.min(usable).round()
}

/// 纯函数：算出窗口尺寸与最小尺寸。
pub fn fit(desired: (f64, f64), min: (f64, f64), floor: (f64, f64), avail: (f64, f64)) -> Fit {
    let usable_w = (avail.0 * USABLE_RATIO).max(1.0);
    let usable_h = (avail.1 * USABLE_RATIO).max(1.0);

    let width = clamp_dim(desired.0, floor.0, usable_w);
    let height = clamp_dim(desired.1, floor.1, usable_h);

    let min_width = pick_min(min.0, floor.0, usable_w);
    let min_height = pick_min(min.1, floor.1, usable_h);

    Fit { width, height, min_width, min_height }
}

/// 显示器工作区（已排除任务栏）换算成逻辑像素。
pub fn avail_logical(monitor: &Monitor) -> (f64, f64) {
    let scale = monitor.scale_factor();
    let size = monitor.work_area().size;
    (f64::from(size.width) / scale, f64::from(size.height) / scale)
}

fn monitor_of(window: &WebviewWindow) -> Option<Monitor> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
}

/// 纯函数：在给定工作区里居中摆放一个指定外框尺寸的窗口。
///
/// `work` = (x, y, 宽, 高)（物理像素）；`want` = (外框宽, 外框高)。
/// 窗口比工作区还大时，贴着工作区左上角（不出现负坐标把标题栏推到屏幕外）。
fn center_position(work: (i32, i32, i32, i32), want: (i32, i32)) -> (i32, i32) {
    let (wx, wy, ww, wh) = work;
    let (want_w, want_h) = want;
    let max_x = wx + (ww - want_w).max(0);
    let max_y = wy + (wh - want_h).max(0);
    let x = (wx + (ww - want_w) / 2).clamp(wx, max_x);
    let y = (wy + (wh - want_h) / 2).clamp(wy, max_y);
    (x, y)
}

/// 把窗口摆到指定显示器工作区的正中，并保证整窗落在工作区内。
///
/// 为什么不用 `window.center()`：它按「窗口当前所在显示器」居中。多屏环境下窗口刚创建时
/// 位置不确定，实测会被摆到**第二块屏**（本机虚拟桌面 3840×1080，窗口跑到了 x=1971）。
/// 这里自己按工作区物理坐标算，顺带把 DWM 阴影外扩（outer - inner）也算进去。
fn center_on(window: &WebviewWindow, monitor: &Monitor, fitted: Fit) {
    let scale = monitor.scale_factor();
    let work = monitor.work_area();

    // 外框 = 内容尺寸 + 装饰外扩（无边框窗口仍有 9px 阴影带，不能直接用内容尺寸居中）
    let (mut dx, mut dy) = (0i32, 0i32);
    if let (Ok(inner), Ok(outer)) = (window.inner_size(), window.outer_size()) {
        dx = outer.width.saturating_sub(inner.width) as i32;
        dy = outer.height.saturating_sub(inner.height) as i32;
    }
    let want_w = (fitted.width * scale).round() as i32 + dx;
    let want_h = (fitted.height * scale).round() as i32 + dy;

    let (x, y) = center_position(
        (
            work.position.x,
            work.position.y,
            work.size.width as i32,
            work.size.height as i32,
        ),
        (want_w, want_h),
    );

    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

/// 创建窗口后调用：一次性设定尺寸、最小尺寸并居中。
///
/// `anchor`：主窗口传 `None`（用主显示器）；对比窗口传主窗口所在显示器，避免一个在主屏
/// 一个跑到副屏。
pub fn apply(
    window: &WebviewWindow,
    desired: (f64, f64),
    min: (f64, f64),
    floor: (f64, f64),
    anchor: Option<Monitor>,
) {
    let monitor = anchor
        .or_else(|| window.primary_monitor().ok().flatten())
        .or_else(|| monitor_of(window));
    let Some(monitor) = monitor else {
        return;
    };
    let avail = avail_logical(&monitor);
    let fitted = fit(desired, min, floor, avail);

    let _ = window.set_min_size(Some(fitted.min_size()));
    let _ = window.set_size(fitted.size());
    center_on(window, &monitor, fitted);

    eprintln!(
        "[zgit] dpi · scale={:.2} · work_area={:.0}x{:.0}(逻辑) · window={:.0}x{:.0} · min={:.0}x{:.0}",
        monitor.scale_factor(),
        avail.0,
        avail.1,
        fitted.width,
        fitted.height,
        fitted.min_width,
        fitted.min_height
    );
}

/// 缩放变化（跨显示器拖动、系统改缩放）时调用：**只收缩，不覆盖用户手动调整的大小**。
pub fn clamp(window: &WebviewWindow, desired: (f64, f64), min: (f64, f64), floor: (f64, f64)) {
    let Some(monitor) = monitor_of(window) else {
        return;
    };
    let scale = monitor.scale_factor();
    let avail = avail_logical(&monitor);
    let fitted = fit(desired, min, floor, avail);

    let _ = window.set_min_size(Some(fitted.min_size()));

    if let Ok(size) = window.inner_size() {
        let width = f64::from(size.width) / scale;
        let height = f64::from(size.height) / scale;
        if width > fitted.width + 1.0 || height > fitted.height + 1.0 {
            let new_w = width.min(fitted.width);
            let new_h = height.min(fitted.height);
            let _ = window.set_size(LogicalSize::new(new_w, new_h));
            eprintln!(
                "[zgit] dpi · scale={:.2} · 窗口超出工作区，收缩为 {:.0}x{:.0}(逻辑)",
                scale, new_w, new_h
            );
        }
    }
}

/// 主窗口缩放变化时重新收口（供 `on_window_event` 调用，label 由调用方判断）。
pub fn clamp_main(app: &tauri::AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        clamp(&window, MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 常规 1080p、100% 缩放：设计稿尺寸原样可用。
    #[test]
    fn fits_designed_size_on_1080p_at_100_percent() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (1920.0, 1040.0));
        assert_eq!((f.width, f.height), (1440.0, 900.0));
        assert_eq!((f.min_width, f.min_height), (1000.0, 620.0));
    }

    /// 本机实况：1920×1080 @125% → 工作区 1536×832 逻辑。
    /// 1440×900 的**高度**装不下，必须收口到 832×0.94≈782，宽度仍可保留 1440。
    #[test]
    fn shrinks_height_on_1080p_at_125_percent() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (1536.0, 832.0));
        assert_eq!(f.width, 1440.0);
        assert_eq!(f.height, 782.0); // 832 * 0.94 = 782.08
        assert_eq!(f.min_height, 620.0);
    }

    /// 1366×768 @125% → 1092×582 逻辑：宽高都要收；
    /// 宽度还有 1026 但仍装不下设计最小 1000？装得下（1026 ≥ 1000）→ 最小宽仍是 1000；
    /// 高度只有 547 < 620 → 最小高退到兜底 480。
    #[test]
    fn shrinks_both_axes_on_1366_at_125_percent() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (1092.0, 582.0));
        assert_eq!((f.width, f.height), (1026.0, 547.0));
        assert_eq!((f.min_width, f.min_height), (1000.0, 480.0));
    }

    /// 1366×768 @150% → 910×485 逻辑：连 1000 的逻辑最小宽度都放不下，
    /// 最小尺寸必须退到兜底下限（760），让用户还能继续缩，而不是钉死在 855。
    #[test]
    fn falls_back_to_floor_when_screen_cannot_host_design_min() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (910.0, 485.0));
        assert_eq!((f.width, f.height), (855.0, 456.0));
        assert_eq!((f.min_width, f.min_height), (760.0, 456.0));
        assert!(f.width <= 910.0 && f.height <= 485.0);
    }

    /// 4K @200%：逻辑工作区回到 1920×1040，等于 1080p@100%，应按设计稿给到 1440×900。
    #[test]
    fn hi_dpi_4k_at_200_percent_behaves_like_1080p() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (1920.0, 1040.0));
        assert_eq!((f.width, f.height), (1440.0, 900.0));
    }

    /// 极端小屏（1024×768@100%）：仍要收在屏幕内，且最小尺寸不超过实际尺寸。
    #[test]
    fn handles_tiny_screens_without_exceeding_available() {
        let f = fit(MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR, (1024.0, 728.0));
        // 1024 * 0.94 = 962.56 → 963；728 * 0.94 = 684.32 → 684
        assert_eq!((f.width, f.height), (963.0, 684.0));
        assert!(f.min_width <= f.width && f.min_height <= f.height);
    }

    /// 对比窗口在 1080p@125% 下高度也要收（1180×820 → 820 装不下）。
    #[test]
    fn diff_window_fits_on_1080p_at_125_percent() {
        let f = fit(DIFF_DESIRED, DIFF_MIN, DIFF_FLOOR, (1536.0, 832.0));
        assert_eq!(f.width, 1180.0);
        assert_eq!(f.height, 782.0);
        assert_eq!(f.min_height, 480.0);
    }

    /// 最小尺寸永远不能大于实际尺寸——否则 `set_min_size` 会让窗口无法缩小甚至被撑大。
    #[test]
    fn min_size_never_exceeds_actual_size() {
        for avail in [(910.0, 485.0), (1024.0, 728.0), (1536.0, 832.0), (2560.0, 1400.0)] {
            for (desired, min, floor) in [
                (MAIN_DESIRED, MAIN_MIN, MAIN_FLOOR),
                (DIFF_DESIRED, DIFF_MIN, DIFF_FLOOR),
            ] {
                let f = fit(desired, min, floor, avail);
                assert!(f.min_width <= f.width, "avail={avail:?} min_w > w");
                assert!(f.min_height <= f.height, "avail={avail:?} min_h > h");
                assert!(f.width <= avail.0, "avail={avail:?} w > avail");
                assert!(f.height <= avail.1, "avail={avail:?} h > avail");
            }
        }
    }

    /// 居中位置：主屏 1920×1030 工作区，外框 1836×978 → (42, 26)。
    #[test]
    fn centers_within_primary_work_area() {
        assert_eq!(center_position((0, 0, 1920, 1030), (1836, 978)), (42, 26));
    }

    /// 副屏（x 从 1920 起）必须加上显示器原点的偏移，不能被算回主屏。
    #[test]
    fn centers_within_secondary_monitor_offset() {
        assert_eq!(center_position((1920, 0, 1920, 1030), (1836, 978)), (1962, 26));
    }

    /// 窗口比工作区还大时贴左上角，不允许出现负坐标（否则标题栏被推出屏幕）。
    #[test]
    fn clamps_when_window_exceeds_work_area() {
        assert_eq!(center_position((0, 0, 800, 600), (1000, 700)), (0, 0));
        assert_eq!(center_position((1920, 0, 800, 600), (1000, 700)), (1920, 0));
    }
}
