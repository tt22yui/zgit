// @vitest-environment jsdom
/**
 * 页签角上那个数字**必须自己消失**（v0.3.17 修 · 计划第 27 条）。
 *
 * 这条用例守的是真机路径（`.vs-badge` 出现之后没人收）：原来「2600ms 后移除」只写在
 * 降级路径里，真机路径的 `finish()` 不摘 `badgeRef`，于是页签角上永久挂一个数字 ——
 * 只有组件卸载才会 remove。
 *
 * jsdom 没有 WAAPI，`canAnimate()` 为假时只会走降级路径、测不到这个 bug。所以这里
 * 把 `Element.prototype.animate` 桩掉（跟 `usePushStuff.single.test.tsx` 同一手法），
 * 配固定矩形与假定时器，真正跑一遍**页签路线**。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore, type PullOutcome } from '../../store';

interface FakeAnim {
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<void>;
}

function stubAnimate(): void {
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(): FakeAnim {
      return { cancel: vi.fn(), finished: Promise.resolve() };
    },
  });
}

function unstubAnimate(): void {
  delete (Element.prototype as unknown as { animate?: unknown }).animate;
}

/** jsdom 没有布局：所有元素给同一个固定矩形，让「量得到几何」这条路走通。 */
function stubRects(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 100,
    y: 200,
    left: 100,
    top: 200,
    width: 400,
    height: 300,
    right: 500,
    bottom: 500,
    toJSON: () => ({}),
  } as DOMRect);
}

/** 造一条历史提交（只用到 hash / msg）。 */
function commit(hash: string) {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg: `提交 ${hash}`,
    author: 'tester',
    authorEmail: 't@example.com',
    ts: '2026-11-20T09:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
  };
}

/**
 * 变更视图 + 一条既有历史 + 当前分支 HEAD：走「页签路线」，且每次拉取都能带回一条新提交。
 *
 * 既有那条 `base` 是这轮差集的**锚点**（`freshLog` 认 HEAD）：拉取后只有落在它之上的
 * 提交才算「带回来的」。真实场景里拉取前一定已经有历史与当前分支 —— 列表还在加载时
 * 一条都拿不到，那时动效整个不演（另一条用例守这个）。
 */
function seed(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    view: 'changes',
    log: [commit('base')],
    branches: {
      local: [
        {
          name: 'main',
          isRemote: false,
          commitHash: 'base',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          isCurrent: true,
        },
      ],
      remote: [],
      tags: [],
    },
    status: null,
    toasts: [],
  });
}

beforeEach(() => {
  seed();
  stubRects();
  stubAnimate();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  unstubAnimate();
  document.querySelectorAll('.vs-badge, .pull-fx').forEach((node) => node.remove());
});

/**
 * 驱动器：每次 `play` 都往日志顶部塞一条**全新**的提交（等价于 `git pull` 带回一条），
 * 所以 `freshItems` 的差集永远非空 —— 徽标会真的被 `bumpBadge` 画出来。
 */
function harness(): { play: () => void } {
  let playRef: ((input: PullStuffInput) => void) | null = null;
  let inputRef: PullStuffInput | null = null;
  let n = 0;

  function Probe(): ReactElement {
    const stuff = usePullStuff();
    playRef = stuff.play;
    return (
      <div>
        <span className="tool-split">
          <button type="button">拉取</button>
        </span>
        <div className="view-switch">
          <button className="vs-btn" type="button">
            历史
          </button>
        </div>
      </div>
    );
  }

  render(<Probe />);
  const split = document.querySelector<HTMLElement>('.tool-split');
  const button = document.querySelector<HTMLElement>('.tool-split button');
  const tab = document.querySelector<HTMLElement>('.view-switch .vs-btn');
  if (split === null || button === null || tab === null) {
    throw new Error('驱动器没渲染出工具行');
  }
  inputRef = {
    button,
    split,
    // 变更视图里列表不渲染 → `routeFor` 走页签路线
    list: null,
    historyTab: tab,
    tagList: null,
    run: async (): Promise<PullOutcome> => {
      n += 1;
      const hash = `new${n}`;
      const state = useAppStore.getState();
      // 真机路径上一个 `git pull` 会连带 `reloadLog` + `reloadRefs`：历史和 HEAD 一起前进
      useAppStore.setState({
        log: [commit(hash), ...state.log],
        branches: {
          ...state.branches,
          local: state.branches.local.map((branch) =>
            branch.isCurrent ? { ...branch, commitHash: hash } : branch,
          ),
        },
      });
      return 'ok';
    },
  };
  void inputRef;

  return {
    play: () => {
      if (playRef === null) {
        throw new Error('play 还没就绪');
      }
      playRef(inputRef as PullStuffInput);
    },
  };
}

describe('拉取散落 · 页签徽标是瞬态的（真机路径）', () => {
  it('数字出现之后 2600ms 自己消失（不再永久挂在页签角上）', async () => {
    const { play } = harness();
    await act(async () => {
      play();
      // 先确认这一轮**真的在真机路径上**：降级路径根本不建 `.pull-fx` 飞行层，
      // 而那个 bug 只存在于真机路径里
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.querySelector('.pull-fx'), '没走真机路径，用例无效').not.toBeNull();

    await act(async () => {
      // 起手 120 + 飞行 480×0.94 ≈ 571ms 才累加第一枚
      await vi.advanceTimersByTimeAsync(900);
    });
    const badge = document.querySelector('.vs-badge');
    expect(badge, '页签角上应该出现数字').not.toBeNull();
    expect(badge?.textContent).toBe('1');

    await act(async () => {
      // 越过 571 + 2600 = 3171
      await vi.advanceTimersByTimeAsync(2200);
    });
    expect(document.querySelector('.vs-badge'), '徽标必须在 2600ms 后收掉').toBeNull();
  });

  it('连续两次拉取：第二次重新计时，不会被第一次的定时器提前摘掉', async () => {
    const { play } = harness();
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.querySelector('.pull-fx'), '没走真机路径，用例无效').not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(document.querySelector('.vs-badge')?.textContent).toBe('1');

    // 第一枚的定时器会在 3171 到点；第二枚在 1200 + 571 = 1771 累加 → 应重排到 4371
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(document.querySelector('.vs-badge')?.textContent, '第二枚徽标被提前摘掉了').toBe('1');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(document.querySelector('.vs-badge')).toBeNull();
  });
});
