// @vitest-environment jsdom
/**
 * 推送动效的**一束分支**（v0.4.8）。
 *
 * 两条用例守住这次改动的两个承诺：
 *
 * 1. **时长与条数无关**：32 张和 9 张都在 `CONVERGE_MS`（260ms）结束时建捆，
 *    而旧实现要 `9×46 + 380` 才建捆 —— 这就是当初那个「超过 8 条不演」的闸门的来源。
 * 2. **卡片可以少于总数**：可见行只拿得到 3 张、而 ahead 是 9 时，捆必须写 9。
 *    旧实现用 `cards.length !== total` 直接放弃，连按钮回执都没有。
 *
 * jsdom 没有 WAAPI，所以和 `usePushStuff.single.test.tsx` 一样把 `animate` 桩掉、
 * 用固定矩形 + 假定时器，让 `.ps-card` / `.ps-bundle` 这些节点**真的被创建**。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';

import {
  usePushStuff,
  type PushStuffCard,
  type PushStuffInput,
  type PushStuffSession,
} from '../usePushStuff';

interface FakeAnim {
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<void>;
}

let anims: Array<{ el: Element; anim: FakeAnim }> = [];

function stubAnimate(): void {
  anims = [];
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(this: Element): FakeAnim {
      const anim: FakeAnim = { cancel: vi.fn(), finished: Promise.resolve() };
      anims.push({ el: this, anim });
      return anim;
    },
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

beforeEach(() => {
  stubRects();
  stubAnimate();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  unstubAnimate();
  document.querySelectorAll('.push-stuff, .hist-row').forEach((node) => node.remove());
});

function card(hash: string): PushStuffCard {
  const row = document.createElement('div');
  row.className = 'hist-row';
  row.dataset.hash = hash;
  document.body.appendChild(row);
  return { hash, msg: `提交 ${hash}`, row };
}

/** `cardCount` 张可画的卡；`total` 是后端 ahead（可能更多，模拟「只看到一部分」）。 */
function harness(cardCount: number, total: number): {
  play: () => PushStuffSession;
  split: HTMLElement;
} {
  let playRef: ((input: PushStuffInput) => PushStuffSession) | null = null;

  function Probe(): ReactElement {
    const stuff = usePushStuff();
    playRef = stuff.play;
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
    throw new Error('驱动器没渲染出 .tool-split 与其按钮');
  }
  const cards = Array.from({ length: cardCount }, (_, index) => card(`c${index}`));

  return {
    play: () => {
      if (playRef === null) {
        throw new Error('play 还没就绪');
      }
      return playRef({ cards, total, split, button });
    },
    split,
  };
}

const cards = () => document.querySelectorAll('.ps-card').length;

describe('推送 · 一束收拢（v0.4.8）', () => {
  it('所有卡片同一帧出发（9 张在 1ms 内全部起飞，不是 46ms 一张）', async () => {
    const { play } = harness(9, 9);
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(cards()).toBe(9);
    /* 每张卡一条收拢动画；旧实现到这一刻只会有一条 */
    const cardAnims = anims.filter(({ el }) => el.className === 'ps-card');
    expect(cardAnims).toHaveLength(9);
    /* 建捆之前不该已经有捆：收拢 260ms 走完才打包 */
    expect(document.querySelector('.ps-bundle')).toBeNull();
  });

  it('9 张与 32 张在同一时刻建捆 —— 时长与条数无关', async () => {
    const small = harness(9, 9);
    await act(async () => {
      small.play();
      await vi.advanceTimersByTimeAsync(300);
    });
    const smallAt = document.querySelector('.ps-bundle') !== null;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    document.querySelectorAll('.push-stuff').forEach((node) => node.remove());

    const big = harness(32, 32);
    await act(async () => {
      big.play();
      await vi.advanceTimersByTimeAsync(300);
    });
    const bigAt = document.querySelector('.ps-bundle') !== null;

    expect(smallAt, '9 张：300ms 时应该已经建捆（旧实现要 9×46+380）').toBe(true);
    expect(bigAt, '32 张：同样 300ms 就该建捆').toBe(true);
    expect(cards()).toBe(32);
  });

  it('卡片少于总数（可见 3 张 / ahead 9）：照常开演，捆上写 9', async () => {
    const { play } = harness(3, 9);
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(cards()).toBe(3);
    const bundle = document.querySelector('.ps-bundle');
    expect(bundle, '这条就是 v0.4.7 里 9 条推送完全没反馈的根因').not.toBeNull();
    expect(bundle?.textContent).toBe('9 个提交');
  });

  it('一张都画不出（可见区没有待推提交）：退化成按钮下方的局部凝聚，仍有回执', async () => {
    const { play, split } = harness(0, 9);
    await act(async () => {
      const session = play();
      void session.settle('ok');
      // 冒出来那一下（150ms）走完、还没缩进去 —— 这一步量得到捆的位置
      await vi.advanceTimersByTimeAsync(140);
    });
    expect(cards()).toBe(0);
    const bundle = document.querySelector<HTMLElement>('.ps-bundle');
    expect(bundle, '没有卡片也必须出一捆，否则「变更」视图里点推送毫无反馈').not.toBeNull();
    /*
     * 位置必须是**按钮下沿**，不是屏幕中部的聚集点。
     * 桩矩形下主按钮是 (100,200,400,300) → 中心 (300,350) → 下沿 34px 处 = (300,384)，
     * 132×32 的捆左上角就是 (234,368)。跨屏飞的那版会落在中心线附近、y 约 300。
     */
    expect(bundle?.style.left).toBe('234px');
    expect(bundle?.style.top).toBe('368px');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(split.className).toContain('is-stuffed');
    expect(document.querySelector('.push-stuff')).toBeNull();
  });

  it('整段在 800ms 内收干净（260 + 110 + 290 + 余量），不随条数增长', async () => {
    const { play } = harness(20, 20);
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(document.querySelector('.push-stuff')).toBeNull();
    expect(document.querySelector('.ps-bundle')).toBeNull();
  });
});
