/**
 * 把「窗口是否最大化」写到 `document.documentElement.dataset.windowMax`（`'1' | '0'`）。
 *
 * 为什么需要：窗口是 `decorations: false` + `transparent: true`，圆角由 CSS 画在
 * 外壳（`.app` / `.diff-win`）上。最大化后外壳铺满屏幕，四角之外没有桌面可透，
 * 圆角反而会露出四个直角空隙 —— 用这个属性让 CSS 把圆角收掉。
 *
 * 同步时机：
 * 1. 启动读一次（`isWindowMaximized()`）；
 * 2. 原生 `onResized`（最大化 / 还原 / 拖边 / 双击标题栏都会触发）；
 * 3. DOM `resize` 兜底（跨显示器 / DPI 缩放变化时 WebView 的窗口事件不一定到，
 *    但布局视口一定会变）—— 两通道共用同一个 `sync`，不会互相打架。
 *
 * 卸载时退订并清掉属性：主窗口与 diff 子窗口各自挂一次，卸载后不能让残留的
 * `data-window-max` 影响下一次挂载。
 */
import { useEffect } from 'react';

import { isWindowMaximized, onWindowResized, type Unlisten } from '../lib/window';

/**
 * 同步读「窗口是否最大化」（唯一真源是 `useWindowMaxAttr` 维护的 `data-window-max`）。
 *
 * 为什么不直接 `await isWindowMaximized()`：窗口拖动的判定发生在 `mousedown` 里，
 * 必须是同步的；而属性在启动 / 原生 `onResized` / DOM `resize` 时已经同步过。
 * 属性缺失（组件测试、未挂 `useWindowMaxAttr` 的页面）一律当「未最大化」，
 * 这是保守方向：多拖一次不会坏事，误判成最大化会让整块内容拖不动。
 */
export function isDomWindowMax(): boolean {
  return document.documentElement.dataset['windowMax'] === '1';
}

export function useWindowMaxAttr(): void {
  useEffect(() => {
    let alive = true;
    let unlisten: Unlisten | null = null;

    const sync = (): void => {
      void isWindowMaximized().then((maximized) => {
        if (!alive) {
          return;
        }
        const next = maximized ? '1' : '0';
        /*
         * 值没变就不写：`onResized` 在拖边 / 拖拽时高频触发，重复赋同值也会产生
         * MutationRecord → `useDomWindowMax()` 白重渲染一次标题栏（它可能正在拖动）。
         */
        if (document.documentElement.dataset['windowMax'] !== next) {
          document.documentElement.dataset['windowMax'] = next;
        }
      });
    };

    // 初始化一次
    sync();

    // 原生通道（Tauri 窗口事件）
    void onWindowResized(sync).then((off) => {
      if (alive) {
        unlisten = off;
      } else {
        // 组件在 Promise 兑现前就卸载了（StrictMode 下必然发生一次）：立刻退订
        off();
      }
    });

    // DOM 兜底通道：跨显示器 / 系统缩放变化
    window.addEventListener('resize', sync);

    return () => {
      alive = false;
      window.removeEventListener('resize', sync);
      if (unlisten !== null) {
        unlisten();
      }
      delete document.documentElement.dataset['windowMax'];
    };
  }, []);
}
