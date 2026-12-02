// @vitest-environment jsdom
/**
 * 列宽手柄 + 自绘 tooltip 的共存 —— QA 独立补测（v0.3.18）。
 *
 * 守的是**方案 C 引入的结构性改动**：`tip()` 不再往元素上注入 `onPointerDown`
 * （改由 `TooltipLayer` 在 window 上以 capture 收气泡）。历史列表的 5 个
 * `{...tip(...)}` + `onPointerDown={startDrag}` 手柄正好踩在这条界线上：
 *
 * - 如果哪天有人把 `onPointerDown` 加回 `TipProps`，`{...tip()}` 写在前面会被后面的
 *   显式 `onPointerDown` 盖掉（这一半还好），但只要有人把顺序调换，拖拽就**静默失效** ——
 *   没有任何报错，只是鼠标按下去没反应。所以这里必须断言「按下去真的起了拖」；
 * - 反过来，如果捕获阶段没有收气泡，手柄上的气泡会一直挂在那里，拖完还在。
 *
 * 两个方向都断言，才叫测到了这条改动。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { hideTip, TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commit: null,
    q: '',
    logLoading: false,
    moreLoading: false,
    hasMore: false,
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

const COLS = ['graph', 'desc', 'time', 'author', 'hash'] as const;

function handle(col: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.hist-head .col-res[data-col="${col}"]`);
  if (node === null) {
    throw new Error(`没有 ${col} 列宽手柄`);
  }
  return node;
}

/**
 * 派发一个合成 pointerdown。
 *
 * 不用 `fireEvent.pointerDown`：jsdom 对 `PointerEvent` 的支持随版本摇摆
 * （同 `DiffRail.test.tsx` 里的取舍），用 `MouseEvent` 换 type 最稳。
 */
function pointerDown(target: Element | Window, clientX = 100): void {
  act(() => {
    fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX }));
  });
}

/** 收掉拖拽状态（`body.is-col-resizing` 与 dragging 都是全局的，漏掉会污染下一个用例）。 */
function pointerUp(): void {
  act(() => {
    fireEvent(window, new MouseEvent('pointerup'));
  });
}

beforeEach(() => {
  reset();
  hideTip();
  document.body.classList.remove('is-col-resizing');
});

describe('列宽手柄 · 拖拽仍然起得来（tip() 不再覆盖 onPointerDown）', () => {
  it.each(COLS)('%s 手柄按下 → is-drag + body.is-col-resizing', async (col) => {
    installMockGit({});
    await openRepo();
    render(<HistoryList />);

    const node = handle(col);
    expect(node.className).not.toContain('is-drag');

    pointerDown(node);
    expect(node.className).toContain('is-drag');
    expect(document.body.classList.contains('is-col-resizing')).toBe(true);

    pointerUp();
    expect(node.className).not.toContain('is-drag');
    expect(document.body.classList.contains('is-col-resizing')).toBe(false);
  });
});

describe('列宽手柄 · 气泡与拖拽互不打架', () => {
  it.each(COLS)('%s 手柄：悬停出三段气泡，按下同时「收气泡 + 起拖」', async (col) => {
    installMockGit({});
    await openRepo();
    render(
      <>
        <HistoryList />
        <TooltipLayer />
      </>,
    );

    const node = handle(col);
    fireEvent.mouseOver(node);
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
    }, { timeout: 2000 });

    // 迁移后的两段文案：主行说拖什么，说明行说怎么复位
    const bubble = screen.getByRole('tooltip');
    expect(bubble.querySelector('.ti-t')?.textContent ?? '').toMatch(/^拖动调整/);
    expect(bubble.querySelector('.ti-d')?.textContent).toBe('双击恢复默认');

    pointerDown(node);
    // window 级 capture：与元素自己的 handler 在**同一次** pointerdown 里各做各的
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(node.className).toContain('is-drag');

    pointerUp();
  });

  it('点空白处（非手柄）也收气泡', async () => {
    installMockGit({});
    await openRepo();
    render(
      <>
        <HistoryList />
        <TooltipLayer />
      </>,
    );

    const node = handle('graph');
    fireEvent.mouseOver(node);
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
    }, { timeout: 2000 });

    pointerDown(document.body);
    expect(screen.queryByRole('tooltip')).toBeNull();
    // 空白处按下不该起拖
    expect(document.body.classList.contains('is-col-resizing')).toBe(false);
  });
});
