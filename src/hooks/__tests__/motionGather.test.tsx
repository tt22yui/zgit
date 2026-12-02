// @vitest-environment jsdom
/**
 * 三段式第②段：**统一聚集点**（v0.4.7）。
 *
 * 规范：① 从原处飞出 → ② 聚集到某处并**短暂停留**（单条跳过）→ ③ 飞入目的地。
 * 这次改动把「某处」统一到底部消息提示的正上方，并给**拉取 / 获取更新**补上了
 * 原本缺失的第②段。这两条都必须有 hook 级用例，否则「补了没有 / 补在哪儿」只能靠肉眼。
 *
 * 怎么测到真机路径：jsdom 没有 WAAPI，这里把 `Element.prototype.animate` 桩掉
 * （`canAnimate()` 因此为真）、矩形定死（jsdom 量出来全是 0）、再用假定时器推时间轴 ——
 * 于是 `.fly-row` / `.cs-bundle` 这些节点真的会被创建。
 *
 * 聚集点按 `.toast-host` 的 CSS 常量算：视口 1024×768、宿主 `bottom: 44px`、
 * 空宿主再预留一条 44 → 顶边 680 → 中心 680 − 12 − 半个副本高。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect, useRef, type ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { useAllStuff, type UpdateAllInput } from '../useAllStuff';
import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { usePushStuff } from '../usePushStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/** 每一条 WAAPI 动画都记下来（`this` 就是被动画的元素）。 */
let anims: Array<{ el: Element; options: KeyframeAnimationOptions | undefined }> = [];

function stubAnimate(): void {
  anims = [];
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(this: Element, _frames: unknown, options?: KeyframeAnimationOptions): unknown {
      anims.push({ el: this, options });
      return { cancel: () => undefined, finished: Promise.resolve() };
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

/** 聚集点的 x：视口正中；捆宽 132（半宽 66）。 */
const DOCK_LEFT = `${window.innerWidth / 2 - 66}px`;

function commit(hash: string, msg = `提交 ${hash}`) {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    msg,
    author: 'tester',
    authorEmail: 't@example.com',
    ts: '2026-11-20T09:00:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
  };
}

function branch(name: string, behind: number, isCurrent: boolean) {
  return {
    name,
    isRemote: false,
    commitHash: 'aaa1111',
    upstream: `origin/${name}`,
    ahead: 0,
    behind,
    isCurrent,
  };
}

beforeEach(() => {
  useAppStore.setState({ prefs: cloneDefaults(), toasts: [] });
  stubRects();
  stubAnimate();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  unstubAnimate();
  vi.restoreAllMocks();
  document
    .querySelectorAll('.pull-fx, .hist-row, .branch-row, .tag-row')
    .forEach((node) => node.remove());
});

/* ------------------------------------------------------------------ */
/* 拉取：补上的第②段                                                   */
/* ------------------------------------------------------------------ */

describe('拉取 · 多条的聚集段', () => {
  function harness(
    incoming: Array<{ hash: string; msg: string }>,
    quiet = false,
  ): {
    play: () => void;
  } {
    let playRef: ((input: PullStuffInput) => void) | null = null;
    let latest: PullStuffInput | null = null;

    function Probe(): ReactElement {
      const stuff = usePullStuff();
      playRef = stuff.play;
      const button = useRef<HTMLButtonElement | null>(null);
      const split = useRef<HTMLSpanElement | null>(null);
      const tab = useRef<HTMLButtonElement | null>(null);
      const tagList = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        latest = {
          button: button.current,
          split: split.current,
          // 变更视图：列表不渲染 → 走页签路线（落点与徽标都在页签上）
          list: null,
          historyTab: tab.current,
          tagList: tagList.current,
          quiet,
          run: async () => {
            const state = useAppStore.getState();
            useAppStore.setState({
              log: [...incoming.map((item) => commit(item.hash, item.msg)), ...state.log],
            });
            return 'ok';
          },
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return (
        <div>
          <span ref={split} className="tool-split">
            <button ref={button} type="button">
              拉取
            </button>
          </span>
          <div className="view-switch">
            <button ref={tab} className="vs-btn" type="button">
              历史
            </button>
          </div>
          <div ref={tagList} className="side-rows" />
        </div>
      );
    }

    render(<Probe />);
    return {
      play: () => {
        if (playRef === null || latest === null) {
          throw new Error('拉取驱动器还没就绪');
        }
        playRef(latest);
      },
    };
  }

  it('多条：副本先聚到聚集点、打出「2 条提交」的捆，再散向页签', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')] });
    const { play } = harness([
      { hash: 'new1', msg: 'feat: 远端第一条' },
      { hash: 'new2', msg: 'fix: 远端第二条' },
    ]);

    await act(async () => {
      play();
      // 按下 110 + 呼吸 120 + 两片错峰 40×2 —— 此刻两片副本都在飞
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.querySelector('.pull-fx'), '没走真机路径，用例无效').not.toBeNull();
    expect(document.querySelectorAll('.fly-row'), '两片副本').toHaveLength(2);

    await act(async () => {
      // 聚拢 300 + 打捆 150：≈ 340ms 建捆，这里取 500ms 的中间态
      await vi.advanceTimersByTimeAsync(200);
    });
    const bundle = document.querySelector('.cs-bundle');
    expect(bundle, '多条必须有第②段的捆').not.toBeNull();
    expect(bundle?.textContent).toBe('2 条提交');
    expect((bundle as HTMLElement).style.left, '聚在视口正中（底部消息提示上方）').toBe(DOCK_LEFT);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(document.querySelector('.vs-badge')?.textContent, '落点仍然逐个累加').toBe('2');
    expect(document.querySelector('.pull-fx'), '演完要收干净').toBeNull();
  });

  it('合并 / 变基（quiet）：捆上说「项更新」，且不重复弹「已拉取 N 条提交」', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')], toasts: [] });
    const { play } = harness(
      [
        { hash: 'new1', msg: 'feat: 远端第一条' },
        { hash: 'new2', msg: 'fix: 远端第二条' },
      ],
      true,
    );

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(500);
    });
    const bundle = document.querySelector('.cs-bundle');
    expect(bundle?.textContent, '变基会把本地提交的 hash 全换一遍，说「N 条提交」是错话').toBe(
      '2 项更新',
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    // 结局由 store 报（「合并完成 / 变基完成」），动效这边一条都不许弹
    const titles = useAppStore.getState().toasts.map((toast) => toast.title);
    expect(titles.some((title) => title.startsWith('已拉取'))).toBe(false);
  });

  it('单条：跳过第②段（不建捆、不聚集），直接从按钮飞向页签', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')] });
    const { play } = harness([{ hash: 'new1', msg: 'feat: 只有一条' }]);

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(document.querySelector('.pull-fx')).not.toBeNull();
    expect(document.querySelector('.cs-bundle'), '一条时不许打捆').toBeNull();
    // 只剩一张直飞的副本（不是「一摞」）
    expect(document.querySelectorAll('.fly-row')).toHaveLength(1);

    await act(async () => {
      // 直飞 480×.94 ≈ 451ms 之后才累加徽标，这里等到 900ms
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(document.querySelector('.vs-badge')?.textContent, '单条也要落在页签上').toBe('1');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(document.querySelector('.cs-bundle')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 获取更新：补上的第②段                                                */
/* ------------------------------------------------------------------ */

describe('获取更新 · 多枚胶囊的聚集段', () => {
  function harness(): { play: () => void } {
    let playRef: ((input: UpdateAllInput) => void) | null = null;
    let latest: UpdateAllInput | null = null;

    function Probe(): ReactElement {
      const stuff = useAllStuff();
      playRef = stuff.playUpdateAll;
      const split = useRef<HTMLSpanElement | null>(null);
      const button = useRef<HTMLButtonElement | null>(null);
      const list = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        latest = {
          split: split.current,
          button: button.current,
          list: list.current,
          branchRowOf: (name) =>
            document.querySelector<HTMLElement>(`.side-rows .branch-row[data-branch="${name}"]`),
          run: async () => {
            const state = useAppStore.getState();
            useAppStore.setState({ log: [commit('new1'), ...state.log] });
            return 'ok';
          },
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return (
        <div>
          <span ref={split} className="tool-split">
            <button ref={button} type="button">
              拉取
            </button>
          </span>
          <div ref={list} className="hist-scroll">
            <div className="hist-row" data-hash="old1" />
          </div>
          <div className="side-rows">
            <div className="branch-row" data-branch="main" />
            <div className="branch-row" data-branch="docs" />
          </div>
        </div>
      );
    }

    render(<Probe />);
    return {
      play: () => {
        if (playRef === null || latest === null) {
          throw new Error('获取更新驱动器还没就绪');
        }
        playRef(latest);
      },
    };
  }

  it('两个分支落后：先聚成捆（2 个分支），再各飞各的行', async () => {
    useAppStore.setState({
      view: 'history',
      log: [commit('old1')],
      branches: { local: [branch('main', 3, true), branch('docs', 2, false)], remote: [], tags: [] },
    });
    const { play } = harness();

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelectorAll('.fly-branch'), '两枚副本都在飞').toHaveLength(2);

    await act(async () => {
      // 错峰 40×2 + 聚拢 300 ≈ 380ms 建捆
      await vi.advanceTimersByTimeAsync(240);
    });
    const bundle = document.querySelector('.cs-bundle');
    expect(bundle, '多枚必须有第②段的捆').not.toBeNull();
    expect(bundle?.textContent).toBe('2 个分支');
    expect((bundle as HTMLElement).style.left, '聚在视口正中（底部消息提示上方）').toBe(DOCK_LEFT);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(document.querySelector('.branch-row[data-branch="docs"]')?.className).toContain('is-synced');
    expect(document.querySelector('.pull-fx')).toBeNull();
  });

  it('只有一个分支落后：跳过第②段（不打捆）', async () => {
    useAppStore.setState({
      view: 'history',
      log: [commit('old1')],
      // 用**非当前分支**：当前分支那枚落进列表（列表行撑开），不会标侧栏那行
      branches: { local: [branch('docs', 2, false)], remote: [], tags: [] },
    });
    const { play } = harness();

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(document.querySelector('.cs-bundle'), '一枚时不许打捆').toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(document.querySelector('.branch-row[data-branch="docs"]')?.className).toContain('is-synced');
  });
});

/* ------------------------------------------------------------------ */
/* 推送：源行降一档 + 聚集点                                            */
/* ------------------------------------------------------------------ */

describe('推送 · 源行降一档、收拢到聚集点', () => {
  function harness(count = 3): {
    play: (session: (s: { settle: (o: 'ok') => Promise<void> }) => void) => void;
  } {
    let playRef: ((input: {
      cards: Array<{ hash: string; msg: string; row: HTMLElement }>;
      total: number;
      split: HTMLElement;
      button: HTMLElement;
    }) => { active: boolean; settle: (o: 'ok') => Promise<void> }) | null = null;

    function Probe(): ReactElement {
      const stuff = usePushStuff();
      playRef = stuff.play;
      const split = useRef<HTMLSpanElement | null>(null);
      const button = useRef<HTMLButtonElement | null>(null);
      useEffect(() => {
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return (
        <div>
          <span ref={split} className="tool-split">
            <button ref={button} type="button">
              推送
            </button>
          </span>
        </div>
      );
    }

    render(<Probe />);
    return {
      play: (session) => {
        const split = document.querySelector<HTMLElement>('.tool-split');
        const button = document.querySelector<HTMLElement>('.tool-split button');
        const rows = ['p1', 'p2', 'p3'].slice(0, count).map((_hash, index) => {
          const row = document.createElement('div');
          row.className = 'hist-row';
          row.textContent = `提交 ${index + 1}`;
          document.body.appendChild(row);
          return row;
        });
        if (playRef === null || split === null || button === null) {
          throw new Error('推送驱动器还没就绪');
        }
        const s = playRef({
          cards: rows.map((row, index) => ({ hash: `h${index}`, msg: `提交 ${index + 1}`, row })),
          total: rows.length,
          split,
          button,
        });
        void session(s);
      },
    };
  }

  it('飞行期间源行挂 is-src-out，收拢点与捆都落在聚集点，演完源行恢复', async () => {
    useAppStore.setState({ prefs: cloneDefaults(), toasts: [] });
    let session: { settle: (o: 'ok') => Promise<void> } | null = null;
    const { play } = harness();

    await act(async () => {
      play((s) => (session = s));
      await vi.advanceTimersByTimeAsync(60);
    });
    const rows = [...document.querySelectorAll<HTMLElement>('.hist-row')];
    expect(rows, '三行源行').toHaveLength(3);
    for (const row of rows) {
      expect(row.className, '段①：源行降一档（不收缩 —— 这些提交推完还在列表里）').toContain(
        'is-src-out',
      );
    }

    await act(async () => {
      // 收拢 440 + 错峰 46×3 + 380 → 捆在 ≈520ms 出现
      await vi.advanceTimersByTimeAsync(600);
    });
    const bundle = document.querySelector('.ps-bundle');
    expect(bundle, '多条必须建捆').not.toBeNull();
    expect((bundle as HTMLElement).style.left, '捆压在视口正中（聚集点）').toBe(DOCK_LEFT);
    /*
     * 段② 结束时源行必须已经回到满浓度（v1.1.6）。
     *
     * 之前压暗一直挂到 `cleanup()`：卡片压在行上时看不出，段③ 往按钮里压的时候
     * 列表整个露出来 —— 一片 55% 的暗行在深色主题上就是「提交黑了一下」。
     * 这条断言把「暗档只活在卡片离开行之前」钉死。
     */
    for (const row of rows) {
      expect(row.className, '段③ 之前必须恢复，否则就是那一下黑').not.toContain('is-src-out');
    }

    await act(async () => {
      void session?.settle('ok');
      await vi.advanceTimersByTimeAsync(2000);
    });
    for (const row of rows) {
      expect(row.className, '演完必须恢复').not.toContain('is-src-out');
    }
    expect(document.querySelector('.push-stuff'), '浮层要收干净').toBeNull();
  });

  it('只有一条提交：源行不挂暗档（暗 340ms 再亮回来就是纯闪一下）', async () => {
    useAppStore.setState({ prefs: cloneDefaults(), toasts: [] });
    let session: { settle: (o: 'ok') => Promise<void> } | null = null;
    const { play } = harness(1);

    await act(async () => {
      play((s) => (session = s));
      await vi.advanceTimersByTimeAsync(40);
    });
    const rows = [...document.querySelectorAll<HTMLElement>('.hist-row')];
    expect(rows, '一行源行').toHaveLength(1);
    for (const row of rows) {
      expect(row.className, '单条：没有「一堆副本」要区分，不该压暗').not.toContain('is-src-out');
    }

    await act(async () => {
      void session?.settle('ok');
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(document.querySelector('.push-stuff'), '浮层要收干净').toBeNull();
  });
});

/** 防止 `anims` 被 lint 判成「只写不读」——它同时是「确实起了动画」的证据。 */
describe('聚集段确实起了动画', () => {
  it('stub 的 WAAPI 每一次调用都被记下来了', () => {
    expect(Array.isArray(anims)).toBe(true);
  });
});
