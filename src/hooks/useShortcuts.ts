/**
 * 全局快捷键（S-27 / AC-13 / v0.3 Q-5）。
 *
 * `Esc` 的顺序严格是：**浮层菜单 → 弹窗 → 输入框失焦**（v0.3 在第一档新增了 `menu`）。
 * 注意 `FloatingMenu` 自己在 capture 阶段就吃掉 Esc，这里的 `menu` 档是兜底
 * （例如菜单由 store 驱动但组件已卸载的情况）。
 *
 * 快捷键恰好 5 条（设置里也是 5 行）：`/` `Ctrl+Enter`（提交框内）`Ctrl+L` `Shift+R` `Esc`；
 * `F5` / `Ctrl+R` / `↑↓` / `Ctrl+A` 是额外便利，不算进「快捷键」清单。
 * mac 上这些 `Ctrl` 一律按 ⌘（`metaKey`）判，见 {@link isToggleThemeKey}。
 * 例外：⌘A 在 macOS 会先被自建菜单截获（NSMenu 的键等效早于 webview keydown），
 * 实际经 `menu:select-all` 事件走 {@link handleMenuSelectAll}，与 keydown 共用同一套闸门。
 */
import { useEffect } from 'react';

import { onMenuSelectAll } from '../lib/ipc';
import { selectAllTextNatively } from '../lib/selectAllText';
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

/**
 * 是否触发「全选变更文件」（`Ctrl+A` / mac 的 `⌘A`）—— 纯函数，可单测（v1.2.12）。
 *
 * 为什么要显式接管：在变更视图里按 Ctrl+A，之前没有任何处理器认领，事件落进 WebView2
 * 的原生「全选」——被选上的是**提交信息框 / 日志里的文字**，而不是列表里的文件。
 * 用户想的是「把这一批改动都选上，然后右键批量暂存 / 放弃」，拿到的却是一片蓝色文本高亮。
 *
 * 只管按键形状，「什么时候不该拦截」（输入态 / 弹窗浮层 / 历史视图）留给调用方判断 ——
 * 那几项要看 store 状态，塞进来这个纯函数就没法单测了。
 *
 * 为什么是 `ctrlKey || metaKey`：同 {@link isToggleThemeKey} 的理由，mac 上落在
 * `metaKey`。排除 `Alt`（`AltGr+A` 在欧洲键盘上是字符输入）。
 *
 * 排除 `Shift`（与 {@link isRefreshKey} 同一口径）：`Ctrl+Shift+A` 留给原生 /
 * 系统快捷键（例如某些输入法 / 工具的组合键），不抢；用户按 Ctrl+A 也不会带 Shift。
 */
export function isSelectAllKey(event: KeyLike): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.shiftKey !== true &&
    event.key.toLowerCase() === 'a'
  );
}

/**
 * 「Ctrl+A / ⌘A 归不归变更列表管」的三道闸门（v1.2.13 抽出，keydown 与 macOS 菜单事件共用）。
 *
 * 只有「变更视图 + 没有弹窗 + 没有开着右键菜单」才由变更列表接管全选文件；
 * 其余现场（历史视图 / 弹窗文字 / 菜单开着）一律放行给原生「全选文字」。
 */
export function shouldSelectAllChanges(state: {
  view: string;
  overlay: unknown;
  menu: unknown;
}): boolean {
  return state.view === 'changes' && state.overlay === null && state.menu === null;
}

/**
 * macOS 原生菜单 Select All（⌘A）经 `menu:select-all` 转发后的落点（v1.2.13）。
 *
 * 为什么要单独一条路径：macOS 的 NSMenu 会在按键进 webview 前吃掉 ⌘A
 * （详见 `src-tauri/src/init/app.rs` 的 `macos_menu`），keydown 根本收不到。
 * 判定复用 {@link shouldSelectAllChanges}，差别在两处：
 * - 没有 `KeyboardEvent` 可 `preventDefault`（按键早在菜单层被消化），
 *   所以「放行」时必须**手动补一次原生全选文字**，否则输入框里按 ⌘A 会没反应；
 * - 没有事件目标可看，焦点情况读 `document.activeElement`。
 */
export function handleMenuSelectAll(): void {
  const state = useAppStore.getState();
  if (shouldSelectAllChanges(state) && !isTypingTarget(document.activeElement)) {
    state.selectAllChanges();
    return;
  }
  selectAllTextNatively();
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

      /*
       * Ctrl+A / ⌘A：变更视图下「全选文件」（v1.2.12）。
       *
       * 放在 `isTypingTarget` 之后，是为了让提交信息框 / 搜索框里的 Ctrl+A 保持
       * **原生行为**（全选那一段文字）—— 在输入框里按全选，用户要的一定是文本。
       *
       * 三道闸门，缺一条都会出问题：
       * - `view !== 'changes'` → 直接放行。历史视图里的 Ctrl+A 本来就没有「全选文件」
       *   这回事（那里的多选走单击 / Ctrl+单击 / Shift，没有「全选」入口），
       *   保持原生行为最不容易出意外；
       * - `overlay !== null` → 放行。弹窗里的文本（错误详情、提交信息预览、补丁内容）
       *   也需要能 Ctrl+A 复制；
       * - `menu !== null` → 放行。右键菜单开着时全选会把底下的列表换一批，
       *   而菜单描述的正是旧的这一批（与 Esc 那条「菜单优先」同一套优先级）。
       *
       * `preventDefault` 必须调：不拦就还是原生文本全选，屏幕上一片蓝。
       */
      if (isSelectAllKey(event)) {
        if (!shouldSelectAllChanges(state)) {
          return;
        }
        event.preventDefault();
        state.selectAllChanges();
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
    // macOS：⌘A 走自建菜单 → `menu:select-all` 事件 → 这里；Windows 收不到该事件，订阅无害
    const offMenuSelectAll = onMenuSelectAll(handleMenuSelectAll);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      offMenuSelectAll();
    };
  }, []);
}
