/**
 * 全局快捷键（S-27 / AC-13 / v0.3 Q-5）。
 *
 * `Esc` 的顺序严格是：**浮层菜单 → 弹窗 → 输入框失焦**（v0.3 在第一档新增了 `menu`）。
 * 注意 `FloatingMenu` 自己在 capture 阶段就吃掉 Esc，这里的 `menu` 档是兜底
 * （例如菜单由 store 驱动但组件已卸载的情况）。
 *
 * 快捷键恰好 5 条（设置里也是 5 行）：`/` `Ctrl+Enter`（提交框内）`Ctrl+L` `Shift+R` `Esc`；
 * `F5` / `Ctrl+R` / `↑↓` 是额外便利，不算进「快捷键」清单。
 * mac 上这些 `Ctrl` 一律按 ⌘（`metaKey`）判，见 {@link isToggleThemeKey}。
 */
import { useEffect } from 'react';

import { useAppStore } from '../store';

/**
 * 列表行高（`.hist-row`），与虚拟滚动 estimateSize、`styles.css` 的 `--row-h-hist`、
 * `HistoryList` 的 `ROW_HEIGHT` 必须是同一个数。
 *
 * v0.3.17：「列表密度」设置删掉后只剩这一档（原来是 30 / 紧凑 24 两档，靠
 * `rowHeightOf(density)` 分流，函数已删）。留着常量而不是在调用点写 30，是因为
 * 「JS 估算」和「CSS 实际」一旦漂移，连按 ↓ 的落点就会越滚越偏 —— 那正是当初
 * 加 `rowHeightOf` 要修的那个 bug（见 `useShortcuts.rowHeight.test.ts` 里的回归）。 */
export const ROW_HEIGHT = 34;

/** 判断事件目标是否是输入态（输入时不响应 `/`、`↑↓`）。 */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

/**
 * 把第 index 行滚入视口（虚拟滚动下元素可能还没渲染，退化为按行高估算）。
 *
 * @param index 该提交在 `log` 里的下标
 * @param rowHeight 行高（调用方传 {@link ROW_HEIGHT}；留着参数是为了单测能注入别的值）
 */
export function scrollRowIntoView(index: number, rowHeight: number): void {
  const row = document.querySelector<HTMLElement>(`[data-hist-index="${index}"]`);
  if (row !== null) {
    row.scrollIntoView({ block: 'nearest' });
    return;
  }
  const scroll = document.querySelector<HTMLElement>('.hist-scroll');
  if (scroll !== null) {
    scroll.scrollTop = index * rowHeight;
  }
}

/** 判断用的最小按键形状（`KeyboardEvent` 天然满足，便于单测构造）。 */
export interface KeyLike {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
  key: string;
}

/**
 * 是否触发「切换主题」（`Ctrl+L` / mac 的 `⌘L`）—— 纯函数，可单测。
 *
 * 为什么是 `ctrlKey || metaKey`：mac 上用户按的「Ctrl 位置的那个键」是 ⌘（`metaKey`），
 * 只判 `ctrlKey` 会让这条快捷键在 mac 上**完全没反应**。仓库里 `ChangeList` 的多选、
 * `CommitBox` 的 `Ctrl+Enter` 早就是 `ctrlKey || metaKey`，这里对齐同一口径。
 * Windows 上 `metaKey` 恒为 false，行为与改造前逐字节一致。
 */
export function isToggleThemeKey(event: KeyLike): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'l';
}

/**
 * 是否触发「刷新激活标签」（`Ctrl+R` / mac 的 `⌘R`）—— 纯函数，可单测。
 *
 * 为什么要显式接管：之前没有任何处理器，按下去落进 WebView2 的浏览器快捷键，
 * 触发的是**整页重载**（整个 store 重建、滚动位置丢失），语义和「刷新数据」不是一回事。
 *
 * 排除 `Shift`：`Ctrl+Shift+R` 是 WebView2 的「强制重载」，留作开发期逃生口。
 */
export function isRefreshKey(event: KeyLike): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.shiftKey !== true &&
    event.key.toLowerCase() === 'r'
  );
}

export function useShortcuts(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const state = useAppStore.getState();

      // Ctrl+L（mac: ⌘L）：切主题（AC-11）—— v0.3 走 `prefs.theme`，`auto` 时落成具体色
      if (isToggleThemeKey(event)) {
        event.preventDefault();
        state.toggleTheme();
        return;
      }

      // Ctrl+R（mac: ⌘R）：刷新**当前激活标签**。
      // `preventDefault` 是必需的：不拦就会被 WebView2 当成「整页重载」。
      if (isRefreshKey(event)) {
        event.preventDefault();
        void state.refreshActiveTab();
        return;
      }

      // F5：刷新**当前激活标签**（不是全部标签）
      if (event.key === 'F5') {
        event.preventDefault();
        void state.refreshActiveTab();
        return;
      }

      // Esc：浮层菜单 → 弹窗 → 输入框失焦
      if (event.key === 'Escape') {
        if (state.menu !== null) {
          event.preventDefault();
          state.setMenu(null);
          return;
        }
        if (state.overlay !== null) {
          event.preventDefault();
          state.setOverlay(null);
          return;
        }
        if (event.target instanceof HTMLElement && isTypingTarget(event.target)) {
          event.target.blur();
        }
        return;
      }

      if (isTypingTarget(event.target)) {
        return;
      }

      // `/`：聚焦搜索（AC-13）
      if (event.key === '/') {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('#searchInput')?.focus();
        return;
      }

      // ↑ / ↓：上一条 / 下一条提交，并滚入视口
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (state.view !== 'history' || state.log.length === 0) {
          return;
        }
        event.preventDefault();
        const currentIndex =
          state.commit === null ? -1 : state.log.findIndex((commit) => commit.hash === state.commit);
        const nextIndex =
          event.key === 'ArrowDown'
            ? Math.min(state.log.length - 1, currentIndex + 1)
            : Math.max(0, currentIndex - 1);
        const target = state.log[nextIndex];
        if (target === undefined) {
          return;
        }
        void state.selectCommit(target.hash);
        scrollRowIntoView(nextIndex, ROW_HEIGHT);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
}
