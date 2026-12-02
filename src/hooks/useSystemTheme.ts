/**
 * 系统主题订阅（v0.3 T07）。
 *
 * 只在 `prefs.theme === 'auto'` 时有实际效果：`matchMedia('(prefers-color-scheme: dark)')`
 * 变化 → 写 `store.systemDark` → store 重算 `resolvedTheme` 并重放 `data-theme`。
 * 手动选深 / 浅色时订阅仍在，但不会影响界面（`resolveTheme` 直接返回具体色）。
 */
import { useEffect } from 'react';

import { subscribeSystemTheme } from '../lib/prefs';
import { useAppStore } from '../store';

export function useSystemTheme(): void {
  useEffect(() => {
    const unsubscribe = subscribeSystemTheme((dark) => {
      const state = useAppStore.getState();
      if (state.systemDark === dark) {
        return;
      }
      useAppStore.setState({ systemDark: dark });
      // 只有「自动」才需要立刻重算主题；手动模式下 DOM 不变
      if (state.prefs.theme === 'auto') {
        state.setPref('theme', 'auto');
      }
    });
    return unsubscribe;
  }, []);
}
