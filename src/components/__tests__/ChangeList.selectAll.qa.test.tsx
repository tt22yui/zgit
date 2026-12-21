// @vitest-environment jsdom
/**
 * 变更视图 `Ctrl+A` / `⌘A` 的**集成回归**（ChangeList + DetailPanel + useShortcuts 真跑一遍）。
 *
 * 与另外两个文件的分工：
 * - `src/hooks/__tests__/useShortcuts.selectAll.test.tsx`：按键形状 `isSelectAllKey` + 接线 / 闸门
 *   （store 被 mock 掉，只看「调没调」「拦没拦」）；
 * - `src/store.selectAllChanges.qa.test.ts`：`selectAllChanges()` 写进 store 的字段契约；
 * - **本文件**：把三块拼起来看真实结果 —— 行真的高亮了、右栏真的出「已选中 N 个文件」、
 *   选中的顺序与列表从上到下一致（`Shift` 连选依赖这个顺序）。
 *
 * 另外锁住两条「不该拦截」的现场：历史视图、输入框（提交信息框 `#msgBox`）里按 Ctrl+A
 * 既不 `preventDefault` 也不动选中集合 —— 在输入框里全选文字是原生行为，抢了就回不去了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { DetailPanel } from '../DetailPanel';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { CHG_ROOT_PATH } from '../../lib/chgTree';
import { cloneDefaults } from '../../lib/prefs';
import { useShortcuts } from '../../hooks/useShortcuts';
import { useAppStore } from '../../store';
import type { FileChange } from '../../lib/types';

/** 挂 `useShortcuts` 的极小宿主（监听器挂在 `window` 上，必须真挂一次才生效）。 */
function ShortcutHost(): null {
  useShortcuts();
  return null;
}

/**
 * 混合工作区（`changes` 故意写成**非可见顺序**）：
 * 已暂存的两条排在前面、冲突夹在中间，用来验证「全选顺序 = 列表从上到下」而不是「快照原样」。
 *
 * `src/mm.ts` 是 `MM`（add 之后又改）：后端只有一条 `staged=true`（见 `porcelain_v2.rs` 的
 * `map_xy`），所以它是 1 个文件，不是 2 个。
 */
function mixedFiles(): FileChange[] {
  return [
    change('src/s1.ts', true, 'M'),
    change('src/b.ts', false, 'M'),
    change('conflict.ts', false, 'U'),
    change('src/new.ts', false, 'A'),
    change('src/mm.ts', true, 'M'),
    change('src/s2.ts', true, 'A'),
  ];
}

/** 期望的选中顺序 = 未暂存框（冲突置顶 → 其余）→ 已暂存框。 */
const MIXED_ORDER = [
  'conflict.ts',
  'src/b.ts',
  'src/new.ts',
  'src/s1.ts',
  'src/mm.ts',
  'src/s2.ts',
];

/** 重置 store 的数据片（保留 actions）。 */
function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    overlay: null,
    sel: [],
    anchor: null,
    activeFile: null,
    stash: null,
    previewTarget: null,
    chgCollapsed: { unstaged: [], staged: [] },
    sideQ: '',
    fold: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commit: null,
    commitDetail: null,
    stashDetail: null,
    view: 'changes',
    filter: null,
    q: '',
    msg: '',
    busy: null,
    toasts: [],
    pendingStage: null,
    statusLoading: false,
  });
}

/** 打开假仓库、切到变更页、把三块组件一起挂上。 */
async function openChanges(files: FileChange[]): Promise<{ container: HTMLElement; mock: MockGit }> {
  const mock = installMockGit({ files });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
  const { container } = render(
    <>
      <ShortcutHost />
      <ChangeList />
      <DetailPanel />
    </>,
  );
  return { container, mock };
}

/**
 * 列表里所有**文件行**，按 DOM 从上到下。
 *
 * 要排掉目录行：`DirRow` 也挂 `data-path`（根行是空串、目录行是目录路径），但它不是文件、
 * 不会进 `sel` —— 树视图里不排掉就会把目录算成「一行没高亮」。
 */
function fileRows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.chg-row[data-path]:not(.chg-dir)')];
}

function rowPaths(container: HTMLElement): string[] {
  return fileRows(container).map((row) => row.dataset['path'] ?? '');
}

/** 派发一次可取消的 `keydown`（默认落在 `window`，模拟焦点在列表 / 空白处）。 */
function press(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  reset();
});

describe('变更列表 · Ctrl+A 集成（全选文件）', () => {
  it('Ctrl+A：全部行高亮、选中顺序与列表一致、右栏出「已选中 6 个文件」', async () => {
    const { container } = await openChanges(mixedFiles());

    // 前置：列表真实渲染了 6 行，顺序就是可见顺序
    expect(rowPaths(container)).toEqual(MIXED_ORDER);
    expect(fileRows(container).every((row) => !row.className.includes('is-sel'))).toBe(true);

    const event = press({ key: 'a', ctrlKey: true });

    // 拦掉原生文本全选（不拦的话屏幕上是一片蓝）
    expect(event.defaultPrevented).toBe(true);
    // 选中集合 = 列表从上到下的 6 条路径（不是快照原始顺序、也没有重复）
    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER);
    // 每一行都进选中态
    for (const row of fileRows(container)) {
      expect(row.className).toContain('is-sel');
    }
    // 右栏回到多选摘要（6 个文件 × add 12 / del 3 = +72 -18）
    expect(screen.getByText('已选中 6 个文件 · 合计 +72 -18')).toBeInTheDocument();
  });

  it('先单击某一行再 Ctrl+A：从单选预览切成整批（previewTarget 被清掉）', async () => {
    const { container } = await openChanges(mixedFiles());
    const target = fileRows(container).find((row) => row.dataset['path'] === 'src/b.ts');
    if (target === undefined) {
      throw new Error('没找到 src/b.ts 这一行');
    }

    fireEvent.click(target);
    expect(useAppStore.getState().sel).toEqual(['src/b.ts']);
    expect(useAppStore.getState().previewTarget).toEqual({ path: 'src/b.ts', staged: false });

    press({ key: 'a', ctrlKey: true });

    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER);
    expect(useAppStore.getState().previewTarget).toBeNull();
    expect(screen.getByText('已选中 6 个文件 · 合计 +72 -18')).toBeInTheDocument();
    expect(screen.queryByText('已选中 1 个文件')).toBeNull();
  });

  it('⌘A（mac）：同样全选并 preventDefault', async () => {
    const { container } = await openChanges(mixedFiles());

    const event = press({ key: 'a', metaKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER);
    expect(entityAllSel(container)).toBe(true);
  });

  it('大写 A（CapsLock）同样按 Ctrl+A 处理', async () => {
    const { container } = await openChanges(mixedFiles());

    const event = press({ key: 'A', ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(entityAllSel(container)).toBe(true);
  });

  it('Ctrl+Alt+A 不接管（AltGr 的字符输入）', async () => {
    const { container } = await openChanges(mixedFiles());

    const event = press({ key: 'a', ctrlKey: true, altKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().sel).toEqual([]);
    expect(entityAllSel(container)).toBe(false);
  });
});

/** 所有文件行是否都处于选中态。 */
function entityAllSel(container: HTMLElement): boolean {
  const rows = fileRows(container);
  return rows.length > 0 && rows.every((row) => row.className.includes('is-sel'));
}

describe('变更列表 · Ctrl+A 的放行现场（保留原生行为）', () => {
  it('历史视图里不接管：选中集合不动，也不 preventDefault', async () => {
    const { container } = await openChanges(mixedFiles());
    act(() => {
      useAppStore.getState().setView('history');
    });
    expect(useAppStore.getState().view).toBe('history');

    const event = press({ key: 'a', ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().sel).toEqual([]);
    expect(entityAllSel(container)).toBe(false);
  });

  it('焦点在提交信息框（#msgBox）里：全选文字是原生行为，不接管', async () => {
    const { container } = await openChanges(mixedFiles());
    const box = container.querySelector<HTMLTextAreaElement>('#msgBox');
    if (box === null) {
      throw new Error('没找到 #msgBox 提交信息框');
    }
    box.focus();

    const event = press({ key: 'a', ctrlKey: true }, box);

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().sel).toEqual([]);
    expect(entityAllSel(container)).toBe(false);
  });

  it('弹窗（overlay）打开时不接管：弹窗里的文本要能全选复制', async () => {
    const { container } = await openChanges(mixedFiles());
    act(() => {
      useAppStore.setState({ overlay: { kind: 'settings' } });
    });

    const event = press({ key: 'a', ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().sel).toEqual([]);
    expect(entityAllSel(container)).toBe(false);
  });

  it('右键菜单开着时不接管：菜单描述的正是旧的这一批', async () => {
    const { container } = await openChanges(mixedFiles());
    act(() => {
      useAppStore.setState({
        menu: { kind: 'changeCtx', x: 20, y: 20, path: 'src/b.ts', isDir: false, pane: 'unstaged' },
      });
    });

    const event = press({ key: 'a', ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().sel).toEqual([]);
    expect(entityAllSel(container)).toBe(false);
  });
});

describe('变更列表 · 树视图下的 Ctrl+A', () => {
  it('树视图（目录全展开）：6 个文件全部进选中态（树内按目录排序，不影响「选哪些」）', async () => {
    const { container } = await openChanges(mixedFiles());
    act(() => {
      useAppStore.setState({
        prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true, changeTreeStaged: true },
      });
    });
    /*
     * 树里的文件 = 平铺时同一批路径，但**行序不同**：树按目录名 / 路径字典序排
     * （`chgTree.ts` 的 `walk`），`sel` 的顺序仍走 `visibleOrder`（框内原始顺序）。
     * 高亮只判 `selSet.has(path)`，与顺序无关，所以这里只比路径集合。
     */
    expect([...rowPaths(container)].sort()).toEqual([...MIXED_ORDER].sort());

    press({ key: 'a', ctrlKey: true });

    const sel = useAppStore.getState().sel;
    expect(sel).toHaveLength(MIXED_ORDER.length);
    expect([...sel].sort()).toEqual([...MIXED_ORDER].sort());
    expect(entityAllSel(container)).toBe(true);
  });

  it('目录折叠着也照样全选（折叠只管显示，不管选哪些）：展开后行是选中态', async () => {
    const { container } = await openChanges(mixedFiles());
    act(() => {
      const state = useAppStore.getState();
      useAppStore.setState({
        prefs: { ...state.prefs, changeTreeUnstaged: true, changeTreeStaged: true },
      });
      // 根行折叠 == 整棵树收起
      state.setChgCollapsed('unstaged', [CHG_ROOT_PATH]);
      state.setChgCollapsed('staged', [CHG_ROOT_PATH]);
    });
    // 收起后只剩冲突那条（冲突行置顶平铺、不进树，折叠它不影响）
    expect(rowPaths(container)).toEqual(['conflict.ts']);

    press({ key: 'a', ctrlKey: true });
    // 路径是全的（折叠只是「怎么显示」，不是「选哪些」）
    expect(useAppStore.getState().sel).toEqual(MIXED_ORDER);

    // 全部展开后，这 6 行都已经是选中态（不用再按一次 Ctrl+A）
    act(() => {
      const state = useAppStore.getState();
      state.setChgCollapsed('unstaged', []);
      state.setChgCollapsed('staged', []);
    });
    expect([...rowPaths(container)].sort()).toEqual([...MIXED_ORDER].sort());
    expect(entityAllSel(container)).toBe(true);
  });
});

describe('变更列表 · 空列表下的 Ctrl+A', () => {
  it('工作区干净时按 Ctrl+A：不报错、选中保持为空、没有行被高亮', async () => {
    const { container } = await openChanges([]);
    expect(fileRows(container)).toHaveLength(0);

    let event: KeyboardEvent | undefined;
    expect(() => {
      event = press({ key: 'a', ctrlKey: true });
    }).not.toThrow();

    expect(event).toBeDefined();
    expect(useAppStore.getState().sel).toEqual([]);
    expect(useAppStore.getState().anchor).toBeNull();
    expect(useAppStore.getState().previewTarget).toBeNull();
    expect(entityAllSel(container)).toBe(false);
  });
});
