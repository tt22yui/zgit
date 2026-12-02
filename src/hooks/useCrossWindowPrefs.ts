/**
 * 跨窗口偏好同步（主窗口侧，v0.7）。
 *
 * 触发源只有「别的 WebView 写了 localStorage」——目前就是 `?win=diff` 对比窗口
 * （它没有偏好入口，但将来若有「在对比窗口里切主题」之类的操作，这里也能跟上）。
 * 本窗口自己 `setPref` 时不会收到 `storage` 事件，所以不会自己覆盖自己。
 *
 * 只同步「落 DOM 需要的那一份」：`prefs` / `resolvedTheme` / `theme`(兼容别名) / `cols`。
 * `systemDark` 不动 —— 那是本窗口对系统设置的观察，和别的窗口无关。
 */
import { useEffect } from 'react';

import { applyPrefsToDom, subscribeCrossWindowPrefs } from '../lib/prefs';
import { useAppStore } from '../store';

export function useCrossWindowPrefs(): void {
  useEffect(
    () =>
      subscribeCrossWindowPrefs((prefs, resolved) => {
        const state = useAppStore.getState();
        if (state.resolvedTheme === resolved && state.prefs.theme === prefs.theme) {
          // 外观没变（可能只是别的窗口改了列宽 / 工具路径 / 排序）：不动 store，避免无意义重渲染
          return;
        }
        useAppStore.setState({
          prefs,
          resolvedTheme: resolved,
          theme: resolved,
          cols: { ...prefs.cols },
        });
        applyPrefsToDom(prefs, resolved);
      }),
    [],
  );
}
