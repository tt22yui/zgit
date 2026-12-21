// @vitest-environment jsdom
/**
 * v1.2.12 · 树视图 `Shift` 连选按**实际渲染顺序**切片。
 *
 * 既有问题：store 的 `selectChange(..., 'range')` 用平铺口径 `visibleOrder` 切片，而树视图
 * 渲染顺序是「目录在前、目录内按名字排、折叠目录的子行不渲染」—— 两者不一致时，Shift
 * 选出来的是一段视觉上断开的行。修复方式：`ChangeList` 把当前两框实际可见的文件行顺序
 * （与渲染同一个 `buildChgRows`）传给 store，`range` 优先按它切。
 *
 * 钉子：
 * 1. 树视图 DOM 行序确实是树序（不是平铺序）；
 * 2. Shift 连选 = 树里从锚点到目标行的闭区间（旧实现会多选/错选）；
 * 3. 折叠目录里的隐藏文件不进入区间；
 * 4. 跨两个框连选时顺序仍是「未暂存框 → 已暂存框」；
 * 5. 锚点被折叠隐藏后按单行选中兜底（不切出一段尴尬的范围）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { FileChange } from '../../lib/types';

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

/**
 * 四个未暂存 + 一个已暂存：
 * 树序（目录在前，目录内按名字）＝ a/a.ts, a/z.ts, c/mid.ts, b.txt（未暂存）→ s.ts（已暂存）；
 * 平铺序（changes 原顺序）＝ a/z.ts, b.txt, a/a.ts, c/mid.ts → s.ts。
 */
function files(): FileChange[] {
  return [
    change('a/z.ts', false),
    change('b.txt', false),
    change('a/a.ts', false),
    change('c/mid.ts', false),
    change('s.ts', true),
  ];
}

async function openTree(): Promise<HTMLElement> {
  installMockGit({ files: files() });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
  // 两个框都开树视图（未暂存那个框在树里才有顺序差异）
  useAppStore.setState({
    prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true, changeTreeStaged: true },
  });
  const { container } = render(<ChangeList />);
  return container;
}

/** 列表里所有文件行（按 DOM 顺序，排除目录行）。 */
function row(container: HTMLElement, path: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(
    `.chg-rows .chg-row[data-path="${path}"]:not(.chg-dir)`,
  );
  if (node === null) {
    throw new Error(`没找到文件行：${path}`);
  }
  return node;
}

function fileRows(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('.chg-rows .chg-row[data-path]:not(.chg-dir)'),
  );
}

beforeEach(() => {
  reset();
});

describe('树视图 Shift 连选（v1.2.12）', () => {
  it('前置：树视图 DOM 行序 = 树序（目录在前，不是平铺顺序）', async () => {
    const container = await openTree();
    expect(fileRows(container).map((node) => node.dataset['path'])).toEqual([
      'a/a.ts',
      'a/z.ts',
      'c/mid.ts',
      'b.txt',
      's.ts',
    ]);
  });

  it('Shift 连选按树序闭区间：a/z.ts → c/mid.ts 只选这两行', async () => {
    const container = await openTree();

    fireEvent.click(row(container, 'a/z.ts'));
    fireEvent.click(row(container, 'c/mid.ts'), { shiftKey: true });

    // 旧实现按平铺序会切成 [a/z.ts, b.txt, a/a.ts, c/mid.ts] 四行
    expect(useAppStore.getState().sel).toEqual(['a/z.ts', 'c/mid.ts']);
  });

  it('反向 Shift（从下往上）同样只选区间内两行', async () => {
    const container = await openTree();

    fireEvent.click(row(container, 'c/mid.ts'));
    fireEvent.click(row(container, 'a/z.ts'), { shiftKey: true });

    expect(useAppStore.getState().sel).toEqual(['a/z.ts', 'c/mid.ts']);
  });

  it('折叠目录里的隐藏文件不进入区间', async () => {
    const container = await openTree();
    // 收起 a 目录：a/a.ts、a/z.ts 不再渲染
    const dirA = container.querySelector<HTMLElement>('.chg-rows .chg-dir[data-path="a"]');
    expect(dirA).not.toBeNull();
    fireEvent.click(dirA as HTMLElement);

    fireEvent.click(row(container, 'b.txt'));
    fireEvent.click(row(container, 'c/mid.ts'), { shiftKey: true });

    // 树里可见顺序：… c/mid.ts, b.txt … → 闭区间就是这两行（不含被折叠的 a/a.ts）
    expect(useAppStore.getState().sel).toEqual(['c/mid.ts', 'b.txt']);
  });

  it('跨两个框连选：顺序为「未暂存树 → 已暂存树」', async () => {
    const container = await openTree();

    fireEvent.click(row(container, 'b.txt'));
    fireEvent.click(row(container, 's.ts'), { shiftKey: true });

    expect(useAppStore.getState().sel).toEqual(['b.txt', 's.ts']);
  });

  it('锚点被折叠隐藏后 Shift 点可见行 → 兜底为单行选中', async () => {
    const container = await openTree();
    fireEvent.click(row(container, 'a/z.ts'));

    const dirA = container.querySelector<HTMLElement>('.chg-rows .chg-dir[data-path="a"]');
    fireEvent.click(dirA as HTMLElement);
    fireEvent.click(row(container, 'c/mid.ts'), { shiftKey: true });

    expect(useAppStore.getState().sel).toEqual(['c/mid.ts']);
  });

  it('平铺模式仍按平铺顺序连选（回归：不能被树序改坏）', async () => {
    installMockGit({ files: files() });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
      useAppStore.getState().setView('changes');
    });
    const { container } = render(<ChangeList />);

    fireEvent.click(row(container, 'b.txt'));
    fireEvent.click(row(container, 'c/mid.ts'), { shiftKey: true });

    // 平铺序：a/z.ts, b.txt, a/a.ts, c/mid.ts → b.txt … c/mid.ts 含 a/a.ts
    expect(useAppStore.getState().sel).toEqual(['b.txt', 'a/a.ts', 'c/mid.ts']);
  });
});
