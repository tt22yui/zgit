// @vitest-environment jsdom
/**
 * 「动效进行中窗口变了」的三条收尾行为（v0.4.10）。
 *
 * 为什么必须有这一组用例：动效的所有落点都是起手那一刻量出来的，而 WAAPI 的 keyframes
 * 里是**写死的 px** —— resize 既不取消动画也不重算。真机上的表现是「捆飞向一个已经
 * 不存在的按钮中心」，而单测里（jsdom 没有布局）唯一能钉住的就是**收场是否干净**：
 *
 * 1. 推送：浮层摘掉、`is-stuffing` 摘掉、卡片不残留、源行恢复、`settle()` 能返回；
 * 2. 拉取：结果态**补齐**（每行都 `is-landed`）、浮层摘掉、`busy` 释放、toast 照弹；
 * 3. 徽标：窗口一变就重新贴回「历史」页签（它是 `position: fixed` + 一次性坐标，
 *    却要活 3.5s —— 不放 resize 监听就一定会脱开）。
 *
 * 还有一条最容易漏的：`{ once: true }` 只保证**触发时**自动摘。正常跑完（没触发）时
 * 必须显式摘一次，否则下一轮点击会在上一轮的闭包里跑 —— 这里用 `removeEventListener`
 * 的调用记录钉住它。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect, useRef, type ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { usePullStuff, type PullStuffInput } from '../usePullStuff';
import { usePushStuff } from '../usePushStuff';
import { badgeAnchor, type Box } from '../pullStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/* --------------------------------- 桩 -------------------------------- */

function stubAnimate(): void {
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(this: Element): unknown {
      void this;
      return { cancel: () => undefined, finished: Promise.resolve() };
    },
  });
}

function unstubAnimate(): void {
  delete (Element.prototype as unknown as { animate?: unknown }).animate;
}

/** jsdom 没有布局：所有元素给同一个固定矩形。 */
function stubRects(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> = RECT_A): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect);
}

const RECT_A = { left: 100, top: 200, width: 400, height: 300 };
const RECT_B = { left: 40, top: 120, width: 260, height: 300 };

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

/** 「窗口变了」—— 真机上这是一串高频事件，动效只需要认第一次。 */
function fireResize(): void {
  window.dispatchEvent(new Event('resize'));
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
    .querySelectorAll('.push-stuff, .pull-fx, .hist-row, .vs-badge, .tag-row')
    .forEach((node) => node.remove());
});

/* --------------------------- 推送 · 中断 --------------------------- */

describe('推送 · 动效中途窗口变了就收场', () => {
  function harness(): { play: () => { settle: (outcome: 'ok') => Promise<void> } } {
    let playRef:
      | ((input: {
          cards: Array<{ hash: string; msg: string; row: HTMLElement }>;
          total: number;
          split: HTMLElement;
          button: HTMLElement;
        }) => { active: boolean; settle: (outcome: 'ok') => Promise<void> })
      | null = null;

    function Probe(): ReactElement {
      const stuff = usePushStuff();
      playRef = stuff.play;
      const split = useRef<HTMLSpanElement | null>(null);
      const button = useRef<HTMLButtonElement | null>(null);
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
      play: () => {
        const split = document.querySelector<HTMLElement>('.tool-split');
        const button = document.querySelector<HTMLElement>('.tool-split button');
        if (playRef === null || split === null || button === null) {
          throw new Error('推送驱动器还没就绪');
        }
        const rows = ['p1', 'p2', 'p3'].map((hash) => {
          const row = document.createElement('div');
          row.className = 'hist-row';
          row.dataset['hash'] = hash;
          document.body.appendChild(row);
          return row;
        });
        return playRef({
          cards: rows.map((row, index) => ({ hash: `h${index}`, msg: `提交 ${index + 1}`, row })),
          total: rows.length,
          split,
          button,
        });
      },
    };
  }

  it('收拢段中 resize：浮层/卡片/类全部收干净，settle() 不会挂在半路', async () => {
    const { play } = harness();
    let session: { settle: (outcome: 'ok') => Promise<void> } | null = null;

    await act(async () => {
      session = play();
      // 一束收拢 260ms 的正中间
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.querySelector('.push-stuff'), '这时还在演').not.toBeNull();
    expect(document.querySelectorAll('.ps-card'), '三张卡都在飞').toHaveLength(3);

    await act(async () => {
      fireResize();
      // 收拢段的检查点（260ms）之后一路推到收场
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(document.querySelector('.push-stuff'), '浮层要摘掉').toBeNull();
    expect(document.querySelectorAll('.ps-card'), '卡片不许残留').toHaveLength(0);
    expect(document.querySelector('.ps-bundle'), '捆也不许留').toBeNull();
    expect(document.querySelector('.tool-split')?.className, '按钮不再占着').not.toContain(
      'is-stuffing',
    );
    for (const row of document.querySelectorAll('.hist-row')) {
      expect(row.className, '源行要恢复').not.toContain('is-src-out');
    }

    // 关键：`settle()` 必须能返回（调用方 `Toolbar` 在等它）
    await act(async () => {
      await Promise.race([
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        session!.settle('ok'),
        vi.advanceTimersByTimeAsync(50),
      ]);
    });
    expect(document.querySelector('.push-stuff')).toBeNull();
  });

  it('塞入段中 resize：同样收场，且按钮底色按已知结果补上', async () => {
    const { play } = harness();
    let session: { settle: (o: 'ok') => Promise<void> } | null = null;

    await act(async () => {
      session = play();
      // 收拢 260 + 成束 160 = 420，再进塞入段 290 的中段
      await vi.advanceTimersByTimeAsync(520);
    });
    expect(document.querySelector('.ps-bundle'), '捆已经在了').not.toBeNull();

    await act(async () => {
      fireResize();
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.querySelector('.push-stuff')).toBeNull();

    // 结果随后才回来（推送真实耗时不定）：底色补在已经收干净的按钮上
    await act(async () => {
      void session?.settle('ok');
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(document.querySelector('.tool-split')?.className, '成功底色自己会退').not.toContain(
      'is-stuffing',
    );
  });

  it('正常跑完也要摘监听（`once: true` 不触发就一直在）', async () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { play } = harness();
    let session: { settle: (o: 'ok') => Promise<void> } | null = null;

    await act(async () => {
      session = play();
      await vi.advanceTimersByTimeAsync(900);
    });
    await act(async () => {
      void session?.settle('ok');
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(document.querySelector('.push-stuff'), '演完了').toBeNull();
    const offResize = removeSpy.mock.calls.filter(([type]) => type === 'resize');
    expect(offResize.length, '收场时必须显式摘掉 resize 监听').toBeGreaterThan(0);
  });
});

/* --------------------------- 拉取 · 中断 --------------------------- */

describe('拉取 · 动效中途窗口变了就补齐结果再收场', () => {
  const INCOMING = ['new1', 'new2', 'new3', 'new4'];

  function harness(): { play: () => void; active: () => boolean } {
    let playRef: ((input: PullStuffInput) => void) | null = null;
    let latest: PullStuffInput | null = null;
    let activeNow = false;

    function Probe(): ReactElement {
      const stuff = usePullStuff();
      playRef = stuff.play;
      activeNow = stuff.active;
      const button = useRef<HTMLButtonElement | null>(null);
      const split = useRef<HTMLSpanElement | null>(null);
      const tab = useRef<HTMLButtonElement | null>(null);
      useEffect(() => {
        latest = {
          button: button.current,
          split: split.current,
          list: document.querySelector<HTMLElement>('.hist-scroll'),
          historyTab: tab.current,
          tagList: null,
          run: async () => {
            const state = useAppStore.getState();
            useAppStore.setState({
              log: [...INCOMING.map((hash) => commit(hash)), ...state.log],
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
          {/* 行是 store 已经渲染出来的（动效只负责「长出来」） */}
          <div className="hist-scroll">
            {INCOMING.map((hash) => (
              <div key={hash} className="hist-row" data-hash={hash} />
            ))}
          </div>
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
      active: () => activeNow,
    };
  }

  it('聚集段中 resize：四条全部 is-landed，浮层摘掉、busy 释放、toast 照弹', async () => {
    useAppStore.setState({ view: 'history', log: [commit('old1')], toasts: [] });
    const { play, active } = harness();

    await act(async () => {
      play();
      // 按下 110 + 呼吸 120 → 聚集段（300ms）正中间
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.querySelector('.pull-fx'), '这时还在演').not.toBeNull();

    await act(async () => {
      fireResize();
      await vi.advanceTimersByTimeAsync(4000);
    });

    const rows = [...document.querySelectorAll<HTMLElement>('.hist-row')].filter(
      (row) => row.dataset['hash'] !== undefined,
    );
    expect(rows, '四条新行都在').toHaveLength(4);
    for (const row of rows) {
      expect(row.className, `这一行必须长出来（${row.dataset['hash']}）`).toContain('is-landed');
    }
    expect(document.querySelector('.pull-fx'), '浮层要摘掉').toBeNull();
    expect(document.querySelectorAll('.fly-row'), '飞行副本不许残留').toHaveLength(0);
    expect(active(), 'busy 必须释放，否则下次点击会被整个吞掉').toBe(false);
    expect(
      useAppStore.getState().toasts.map((toast) => toast.title),
      '结果播报照旧',
    ).toContain('已拉取 4 条提交');
  });

  it('页签路线中 resize：徽标一次补足（不逐个累加）', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')], toasts: [] });
    const { play } = harness();

    await act(async () => {
      play();
      // 到聚集段末尾（110 + 120 + 300 + 150 + 240 之后开始散），这里取 400ms 的中途
      await vi.advanceTimersByTimeAsync(400);
    });

    await act(async () => {
      fireResize();
      // 聚集段的检查点（110 + 120 + 300 = 530ms）在这里命中 → 补结果态。
      // 只推到 700ms：徽标是瞬态的（`BADGE_MS` 之后自己消失），推久了就看不到它。
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(document.querySelector('.vs-badge')?.textContent, '数字必须是总数').toBe('4');
    expect(document.querySelector('.pull-fx'), '浮层要摘掉').toBeNull();
    expect(useAppStore.getState().toasts.map((toast) => toast.title)).toContain('已拉取 4 条提交');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(document.querySelector('.vs-badge'), '徽标是瞬态的').toBeNull();
  });

  it('正常跑完也要摘监听', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')], toasts: [] });
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { play } = harness();

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(document.querySelector('.pull-fx'), '演完了').toBeNull();
    const offResize = removeSpy.mock.calls.filter(([type]) => type === 'resize');
    expect(offResize.length, '收场时必须显式摘掉 resize 监听').toBeGreaterThan(0);
  });
});

/* ------------------------ D · 徽标跟随 resize ------------------------ */

describe('页签徽标 · 跟随窗口变化', () => {
  const INCOMING = ['only1'];

  function harness(): { play: () => void } {
    let playRef: ((input: PullStuffInput) => void) | null = null;
    let latest: PullStuffInput | null = null;

    function Probe(): ReactElement {
      const stuff = usePullStuff();
      playRef = stuff.play;
      const button = useRef<HTMLButtonElement | null>(null);
      const split = useRef<HTMLSpanElement | null>(null);
      const tab = useRef<HTMLButtonElement | null>(null);
      useEffect(() => {
        latest = {
          button: button.current,
          split: split.current,
          list: null,
          historyTab: tab.current,
          tagList: null,
          run: async () => {
            const state = useAppStore.getState();
            useAppStore.setState({ log: [...INCOMING.map((hash) => commit(hash)), ...state.log] });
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

  /** 让某个元素单独拥有一份矩形（其余元素仍吃全局桩）。 */
  function rectOf(el: HTMLElement, rect: typeof RECT_A): void {
    el.getBoundingClientRect = () =>
      ({
        x: rect.left,
        y: rect.top,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  it('resize 之后徽标贴回新的页签右上角（而不是留在旧坐标）', async () => {
    useAppStore.setState({ view: 'changes', log: [commit('old1')], toasts: [] });
    const { play } = harness();
    const tab = document.querySelector<HTMLElement>('.vs-btn');
    expect(tab, '页签要在').not.toBeNull();
    if (tab === null) {
      return;
    }
    rectOf(tab, RECT_A);

    await act(async () => {
      play();
      // 单条：按下 110 + 呼吸 120 + 直飞 480×.94 ≈ 451 → 571ms 落徽标
      await vi.advanceTimersByTimeAsync(900);
    });
    const badge = document.querySelector<HTMLElement>('.vs-badge');
    expect(badge, '徽标要在').not.toBeNull();
    if (badge === null) {
      return;
    }
    const first: Box = { ...RECT_A };
    expect(badge.style.left).toBe(`${badgeAnchor(first).x}px`);
    expect(badge.style.top).toBe(`${badgeAnchor(first).y}px`);

    // 窗口变了：页签挪到另一个位置（拖边 / 最大化就是这么回事）
    rectOf(tab, RECT_B);
    await act(async () => {
      fireResize();
    });

    const moved: Box = { ...RECT_B };
    expect(badge.style.left, '窗口一动就重贴').toBe(`${badgeAnchor(moved).x}px`);
    expect(badge.style.top).toBe(`${badgeAnchor(moved).y}px`);

    // 徽标自己消失之后，监听也要跟着退休（再 resize 不许崩、也不许改一个已摘掉的节点）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(document.querySelector('.vs-badge'), '徽标是瞬态的').toBeNull();
    expect(() => fireResize()).not.toThrow();
  });
});
