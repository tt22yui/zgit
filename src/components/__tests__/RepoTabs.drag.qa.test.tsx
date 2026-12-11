// @vitest-environment jsdom
/**
 * 标签拖动换位（v1.2.8 交互层重写后的验收）。
 *
 * 覆盖四条，都是「改坏了一眼能看出来」的：
 * - 浮层与落点浮标挂到 `body`，松手 / Esc 后都收干净（不许留残影、不许留 body 类名）；
 * - 落点按「跨过中线」判定，提交给 `moveTab` 的锚点与侧向对得上；
 * - 位移小于阈值仍算点击（阈值不能省，轻点切标签是主路径）；
 * - 拖到别的区（另一个分组）上：不提交、浮标收掉、光标 `not-allowed`。
 *
 * jsdom 不做布局，所有矩形都是 0 —— 这里**自己 stub** 一排等宽标签的矩形，
 * 否则「中线在哪」无从谈起。样式（浮标长什么样、浮层阴影）靠截图看，不在单测里。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { RepoTabs } from '../RepoTabs';
import { hideTip } from '../Tooltip';
import { useAppStore } from '../../store';
import type { TabMeta } from '../../lib/tabs';
import type { RepoSnapshot } from '../../lib/types';

function repoOf(path: string, name: string): RepoSnapshot {
  return {
    path,
    name,
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: false,
    remotes: [],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function meta(name: string, extra: Partial<TabMeta> = {}): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: true,
    loading: false,
    alias: null,
    group: null,
    pin: null,
    ...extra,
  };
}

const A = 'D:/a';
const B = 'D:/b';
const C = 'D:/c';

/** 每张标签宽 90、左间距 100（含 10px 缝），与样式表的量级一致。 */
const TAB_W = 90;
const TAB_STEP = 100;

function stubRect(el: HTMLElement, left: number, width: number, height: number): void {
  el.getBoundingClientRect = () =>
    ({
      left,
      top: 0,
      width,
      height,
      right: left + width,
      bottom: height,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

/**
 * 给标签条铺一版可算的矩形。
 *
 * `.rt-scroll` 的量法要一起给：`probe()` 要拿它的矩形判「指针离边缘多近」，
 * 不给的话自动滚那段会读到 0，跟真实渲染差得远。
 */
function layout(container: HTMLElement): void {
  const strip = container.querySelector<HTMLElement>('.rt-scroll');
  if (strip !== null) {
    stubRect(strip, 0, 600, 30);
  }
  const tiles = [...container.querySelectorAll<HTMLElement>('.rt-scroll [data-tab]')];
  tiles.forEach((el, i) => {
    stubRect(el, i * TAB_STEP, TAB_W, 26);
  });
}

/**
 * 派发合成指针事件。
 *
 * 不用 `fireEvent.pointerDown`：jsdom 对 `PointerEvent` 的支持随版本摇摆
 * （同 `HistoryList.colRes.qa.test.tsx` 里的取舍），用 `MouseEvent` 换 type 最稳。
 */
function pointer(type: string, target: Element | Window, clientX: number, clientY = 12): void {
  fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
}

/** 等几帧 rAF：浮层与浮标都在帧里写出来，断言前必须让帧真的跑过。 */
async function frames(count = 3): Promise<void> {
  await act(async () => {
    for (let i = 0; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- 必须串行，一帧接一帧
      await new Promise<void>((resolve) => {
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            resolve();
          });
        } else {
          window.setTimeout(resolve, 20);
        }
      });
    }
  });
}

describe('RepoTabs · 拖动换位', () => {
  const switchTab = vi.fn();
  const closeTab = vi.fn();
  const setOverlay = vi.fn();
  const moveTab = vi.fn();

  beforeEach(() => {
    switchTab.mockClear();
    closeTab.mockClear();
    setOverlay.mockClear();
    moveTab.mockClear();
    hideTip();
    document.body.classList.remove('is-tab-dragging');
    useAppStore.setState({
      openTabs: [A, B, C],
      activeTab: A,
      repo: repoOf(A, 'repo-a'),
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b'), [C]: meta('repo-c') },
      groups: [],
      perRepo: {},
      overlay: null,
      busy: null,
      switchTab,
      closeTab,
      setOverlay,
      moveTab,
    });
  });

  it('拖过阈值：浮层 + 浮标挂到 body，松手后收干净并提交落点', async () => {
    const { container } = render(<RepoTabs />);
    layout(container);

    const tabA = container.querySelector<HTMLElement>(`[data-tab="${A}"]`);
    expect(tabA).not.toBeNull();

    pointer('pointerdown', tabA as HTMLElement, 40);
    // 40 → 120：位移 80px，早过 4px 阈值
    pointer('pointermove', window, 120);
    await frames();

    // 跟手的浮层：挂在 body 上（不在标签条里，否则会被横向滚动拽回去）
    const ghost = document.querySelector<HTMLElement>('.rt-ghost');
    expect(ghost).not.toBeNull();
    expect(ghost?.getAttribute('aria-hidden')).toBe('true');
    // 无障碍树里不许出现第二张「标签」
    expect(ghost?.getAttribute('role')).toBeNull();

    /*
     * 落点浮标：指针 120 落在第 2 张（100~190，中线 145）左边 → 插在它前面；
     * 缝在「前一张右缘 90」与「第 2 张左缘 100」之间，正中 95，浮标 3px 宽 → 减去半个宽 = 93.5
     */
    const seam = document.querySelector<HTMLElement>('.rt-seam');
    expect(seam).not.toBeNull();
    expect(seam?.style.opacity).toBe('1');
    expect(seam?.style.transform).toContain('translate3d(93.5px');

    // 整窗抓取光标（拖到内容区上也还是「抓着东西」）
    expect(document.body.classList.contains('is-tab-dragging')).toBe(true);

    act(() => {
      pointer('pointerup', window, 120);
    });
    expect(document.querySelector('.rt-ghost')).toBeNull();
    expect(document.querySelector('.rt-seam')).toBeNull();
    expect(document.body.classList.contains('is-tab-dragging')).toBe(false);
    expect(moveTab).toHaveBeenCalledWith(A, B, 'before');
  });

  it('拖动过程中标签条自身的类名不变（落点不再靠撑开间距表达）', async () => {
    const { container } = render(<RepoTabs />);
    layout(container);
    const strip = container.querySelector<HTMLElement>('.rt-scroll');
    expect(strip?.className).toBe('rt-scroll');

    pointer('pointerdown', container.querySelector<HTMLElement>(`[data-tab="${B}"]`) as HTMLElement, 140);
    pointer('pointermove', window, 260);
    await frames();

    // 只多了 `is-dragging`；没有任何 `is-drop-*`（旧实现的撑间距机制已删）
    expect(strip?.className).toBe('rt-scroll is-dragging');
    expect(container.querySelector('[class*="is-drop"]')).toBeNull();
    // 标签顺序不受拖动影响（提交发生在松手，不在移动过程中）
    expect([...container.querySelectorAll('.rt[data-tab]')].map((el) => el.getAttribute('data-tab'))).toEqual([
      A,
      B,
      C,
    ]);

    act(() => {
      pointer('pointerup', window, 260);
    });
  });

  it('位移不到阈值：不算拖动，click 照常切标签', async () => {
    const { container } = render(<RepoTabs />);
    layout(container);
    const tabB = container.querySelector<HTMLElement>(`[data-tab="${B}"]`) as HTMLElement;

    pointer('pointerdown', tabB, 140);
    pointer('pointermove', window, 142);
    await frames();
    expect(document.querySelector('.rt-ghost')).toBeNull();

    act(() => {
      pointer('pointerup', window, 142);
    });
    fireEvent.click(tabB);
    expect(moveTab).not.toHaveBeenCalled();
    expect(switchTab).toHaveBeenCalledWith(B);
  });

  it('Esc 放弃：浮层收走、不提交', async () => {
    const { container } = render(<RepoTabs />);
    layout(container);

    pointer('pointerdown', container.querySelector<HTMLElement>(`[data-tab="${A}"]`) as HTMLElement, 40);
    pointer('pointermove', window, 300);
    await frames();
    expect(document.querySelector('.rt-ghost')).not.toBeNull();

    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(document.querySelector('.rt-ghost')).toBeNull();
    expect(document.querySelector('.rt-seam')).toBeNull();
    expect(moveTab).not.toHaveBeenCalled();
  });

  it('拖到别的分组上：不提交，浮标淡出（不是画在错的位置上）', async () => {
    useAppStore.setState({
      groups: ['g1', 'g2'],
      tabMeta: {
        [A]: meta('repo-a', { group: 'g1' }),
        [B]: meta('repo-b', { group: 'g2' }),
        [C]: meta('repo-c', { group: 'g2' }),
      },
    });
    const { container } = render(<RepoTabs />);
    layout(container);

    pointer('pointerdown', container.querySelector<HTMLElement>(`[data-tab="${A}"]`) as HTMLElement, 20);
    // 指针压到 g2 的第一张上（left 100~190）
    pointer('pointermove', window, 140);
    await frames();

    expect(container.querySelector('.rt-scroll')?.className).toContain('is-drag-blocked');
    expect(document.querySelector<HTMLElement>('.rt-seam')?.style.opacity).toBe('0');

    act(() => {
      pointer('pointerup', window, 140);
    });
    expect(moveTab).not.toHaveBeenCalled();
    expect(document.querySelector('.rt-seam')).toBeNull();
  });
});
