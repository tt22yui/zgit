// @vitest-environment jsdom
/**
 * 「历史列表还在加载时点拉取」不许把整页历史重放一遍（v1.2.6）。
 *
 * 原来的差集只认「拉取前的 log 里没见过」：列表还在加载（切标签 / 切仓库 / bootstrap）
 * 时 `log` 是空的，于是拉取后读到的一整页历史（100 条）全被当成「刚拉回来的」——
 * 先聚成一捆、再展开、剩下的行一次性长出来，读起来就是「点了一下拉取，历史被重放」。
 *
 * 现在认**锚点**（拉取前的当前分支 HEAD，见 `freshLog`）：只有落在它之上的才算带回来的；
 * 连 HEAD 都拿不到时就一场不演。这两条都是纯视觉契约，只能在这里用 DOM 与定时器钉住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore, type PullOutcome } from '../../store';

function stubAnimate(): void {
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: () => ({ cancel: vi.fn(), finished: Promise.resolve() }),
  });
}

function unstubAnimate(): void {
  delete (Element.prototype as unknown as { animate?: unknown }).animate;
}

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

/** 一整页历史：`base` 是拉取前的 HEAD，它上面还有 100 条更旧的东西。 */
function fullPage(): ReturnType<typeof commit>[] {
  return [commit('base'), ...Array.from({ length: 100 }, (_, index) => commit(`old${index}`))];
}

interface HarnessOptions {
  /** 拉取前的日志（列表还在加载时为空） */
  log: ReturnType<typeof commit>[];
  /** 拉取前的当前分支 HEAD（branches 也没到手时为 null） */
  head: string | null;
}

function harness(): { play: () => void } {
  let playRef: ((input: PullStuffInput) => void) | null = null;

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

  const input: PullStuffInput = {
    button,
    split,
    // 列表还在加载：`.hist-scroll` 都还没渲染出来
    list: null,
    historyTab: tab,
    tagList: null,
    run: async (): Promise<PullOutcome> => {
      // `git pull` 带回 3 条，随后 `reloadLog` 读回**整页**（100 条更旧的也在里面）
      useAppStore.setState({
        log: [commit('n3'), commit('n2'), commit('n1'), ...fullPage()],
        branches: {
          local: [
            {
              name: 'main',
              isRemote: false,
              commitHash: 'n3',
              upstream: 'origin/main',
              ahead: 0,
              behind: 0,
              isCurrent: true,
            },
          ],
          remote: [],
          tags: [],
        },
      });
      return 'ok';
    },
  };

  return {
    play: () => {
      if (playRef === null) {
        throw new Error('play 还没就绪');
      }
      playRef(input);
    },
  };
}

function seed({ log, head }: HarnessOptions): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    view: 'changes',
    log,
    branches: {
      local:
        head === null
          ? []
          : [
              {
                name: 'main',
                isRemote: false,
                commitHash: head,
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
  stubRects();
  stubAnimate();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  unstubAnimate();
  document.querySelectorAll('.vs-badge, .pull-fx, .fly-row, .fly-tag').forEach((node) => node.remove());
});

describe('列表加载中拉取 · 只演真正带回来的', () => {
  it('日志为空但拿得到 HEAD：演 3 片，不是整页 101 条', async () => {
    seed({ log: [], head: 'base' });
    const { play } = harness();
    await act(async () => {
      play();
      // 起手 120ms 之后才建飞行层，随后同一帧把所有副本放出去
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('.pull-fx'), '没走真机路径，用例无效').not.toBeNull();
    // 段① 的副本数 = 这一轮真正带回来的条数（3），而不是整页的 101
    expect(document.querySelectorAll('.fly-row').length).toBe(3);
  });

  it('连 HEAD 都拿不到（切标签 / bootstrap 期间）：一场不演，也不弹「已拉取 0 条」', async () => {
    seed({ log: [], head: null });
    const { play } = harness();
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(document.querySelector('.pull-fx'), '不可信的快照不该画出任何卡片').toBeNull();
    expect(document.querySelector('.vs-badge')).toBeNull();
    // 结果文案归 store（它自己会说「已经是最新的」），动效不再补一句 0 条
    expect(useAppStore.getState().toasts.some((toast) => toast.title.includes('已拉取'))).toBe(false);
  });
});
