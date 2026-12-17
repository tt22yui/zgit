// @vitest-environment jsdom
/**
 * 「推送所有」的**收尾**（v0.3.17 修 · 计划第 28 条）：prune 动画必须被 `cancel()`。
 *
 * 这个 bug 的机制值得写在用例头上：`row.animate(pruneFrames(...), { fill: 'forwards' })`
 * 是**动画层**的声明，优先级**高于内联样式**。所以收尾只做「摘 `is-pruned` + 清内联
 * `transform/opacity`」是收不回来的 —— 动画还在 fill 阶段，行就停在收着的终态，
 * 只有等下一次重渲染才可能碰巧恢复。
 *
 * v1.2.12：轻收不再降透明（只缩 .98），且轻收结束 140ms 就立刻 cancel 恢复，
 * 不再挂到收尾（原来：降到 .42 撑约 1.7s，深色主题上像「提交黑一下再飞出去」）。
 *
 * jsdom 没有 WAAPI，所以这里把 `Element.prototype.animate` 桩掉（`canAnimate()` 为真
 * → 真的走 prune 分支），并给每条动画配一个 `cancel`  spies：于是可以断言
 * 「收尾时确实逐个 cancel 了」以及「收尾之前它们还活着（fill 仍然生效）」。
 *
 * 另外钉住单条分支：一条未推送提交时不建捆、也不轻收那一行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { useAllStuff, type PushAllInput } from '../useAllStuff';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore, type PushOutcome } from '../../store';

interface FakeAnim {
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<void>;
}

/** 记下每条动画：被 `animate()` 的那个元素 + 调用时它是不是「正在轻收」的行。 */
let recorded: Array<{ el: Element; pruned: boolean; anim: FakeAnim }> = [];

function stubAnimate(): void {
  recorded = [];
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(this: Element): FakeAnim {
      const anim: FakeAnim = { cancel: vi.fn(), finished: Promise.resolve() };
      recorded.push({ el: this, pruned: this.classList.contains('is-pruned'), anim });
      return anim;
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

/** 一条未推送的历史行（带 `.msg`：单条分支的副本要抄它的文字）。 */
function rowOf(hash: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hist-row is-unpushed';
  row.dataset.hash = hash;
  const msg = document.createElement('span');
  msg.className = 'msg';
  msg.textContent = `提交 ${hash}`;
  row.appendChild(msg);
  document.body.appendChild(row);
  return row;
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
  document.querySelectorAll('.hist-row, .pull-fx').forEach((node) => node.remove());
});

/** 驱动器：交出真实句柄与一组行，`run()` 立刻回结局。 */
function harness(rows: HTMLElement[], outcome: PushOutcome): { play: () => void } {
  let playRef: ((input: PushAllInput) => void) | null = null;
  let inputRef: PushAllInput | null = null;

  function Probe(): ReactElement {
    const stuff = useAllStuff();
    playRef = stuff.playPushAll;
    return (
      <div>
        <span className="tool-split">
          <button type="button">推送</button>
        </span>
      </div>
    );
  }

  render(<Probe />);
  const split = document.querySelector<HTMLElement>('.tool-split');
  const button = document.querySelector<HTMLElement>('.tool-split button');
  if (split === null || button === null) {
    throw new Error('驱动器没渲染出工具行');
  }
  inputRef = {
    split,
    button,
    rows,
    tagRows: [],
    run: async (): Promise<PushOutcome> => outcome,
  };
  void inputRef;

  return {
    play: () => {
      if (playRef === null) {
        throw new Error('play 还没就绪');
      }
      playRef(inputRef as PushAllInput);
    },
  };
}

describe('推送所有 · prune 收得回来', () => {
  it('多条：轻收不再压暗，轻收结束（140ms）立刻 cancel() 恢复行，不再撑到收尾', async () => {
    const rows = [rowOf('p1'), rowOf('p2'), rowOf('p3')];
    const { play } = harness(rows, 'ok');
    await act(async () => {
      play();
      // 轻收中（ALL_T.prune 140ms 的一半）：行挂着 is-pruned，动画还活着
      await vi.advanceTimersByTimeAsync(60);
    });

    const prunes = recorded.filter((item) => item.pruned);
    expect(prunes, '三条未推送行各要一条 prune 动画').toHaveLength(3);
    for (const item of prunes) {
      expect(item.anim.cancel, '轻收期间动画还活着').not.toHaveBeenCalled();
    }
    for (const row of rows) {
      expect(row.className).toContain('is-pruned');
    }

    await act(async () => {
      // 轻收 140ms 结束 → 立刻恢复（此刻捆刚弹出，仍是同一段动效）
      await vi.advanceTimersByTimeAsync(120);
    });

    for (const item of prunes) {
      expect(item.anim.cancel, '轻收结束立刻 cancel，行不能带着动画等收尾').toHaveBeenCalledTimes(1);
    }
    for (const row of rows) {
      expect(row.className).not.toContain('is-pruned');
      expect(row.style.transform).toBe('');
      expect(row.style.opacity).toBe('');
    }
    expect(document.querySelector('.cs-bundle'), '行恢复不等于动效提前收尾，捆应已接上').not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2200);
    });
    for (const item of prunes) {
      expect(item.anim.cancel).toHaveBeenCalledTimes(1);
    }
    expect(document.querySelector('.cs-bundle')).toBeNull();
    expect(document.querySelector('.pull-fx')).toBeNull();
  });

  it('失败：一行都不轻收，也不留下任何动画', async () => {
    const rows = [rowOf('p1'), rowOf('p2')];
    const { play } = harness(rows, 'fail');
    await act(async () => {
      play();
      // 红底只留 `ALL_T.fail`（900ms），别等过头
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(recorded.filter((item) => item.pruned)).toHaveLength(0);
    for (const row of rows) {
      expect(row.className).not.toContain('is-pruned');
    }
    expect(document.querySelector('.tool-split.is-fail')).not.toBeNull();
  });
});

describe('推送所有 · 单条不演假批量', () => {
  it('N === 1：不建捆（没有 .cs-bundle）、也不轻收那一行，副本直接飞进按钮', async () => {
    const rows = [rowOf('p1')];
    const { play } = harness(rows, 'ok');
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('.cs-bundle'), '一条时不许建捆').toBeNull();
    expect(document.querySelectorAll('.fly-row')).toHaveLength(1);
    expect(rows[0]?.className, '没有要聚集的对象，不该压那一行').not.toContain('is-pruned');
    expect(recorded.filter((item) => item.pruned)).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(document.querySelector('.cs-bundle')).toBeNull();
    expect(document.querySelector('.pull-fx')).toBeNull();
    expect(rows[0]?.className).not.toContain('is-pruned');
  });

  it('N === 2（反证）：两条仍然建捆，捆上写真实总数', async () => {
    const rows = [rowOf('p1'), rowOf('p2')];
    const { play } = harness(rows, 'ok');
    await act(async () => {
      play();
      // 轻收后的停顿 240 之后才是建捆那一刻
      await vi.advanceTimersByTimeAsync(400);
    });
    const bundle = document.querySelector('.cs-bundle');
    expect(bundle, '两条必须仍然建捆（防止把整段删了还绿）').not.toBeNull();
    expect(bundle?.textContent).toBe('2 个提交');
  });
});
