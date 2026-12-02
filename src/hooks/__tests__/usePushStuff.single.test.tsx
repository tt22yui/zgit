// @vitest-environment jsdom
/**
 * 「推送」动效的**单条分支**（v0.3.17 收口 · 计划第 29 条）。
 *
 * 规范原话：「聚集到某处（**如果是一条则没有此步骤**），并短暂停留」。
 * 这条用例存在的理由：只有一条待推送提交时，旧实现照样「收拢 → 打一个写着
 * 『1 个提交』的捆 → 站住 190ms」，把一次推送演成了假批量。
 *
 * **怎么测到真机路径**：jsdom 没有 WAAPI，其它用例只能覆盖降级分支；这里把
 * `Element.prototype.animate` 桩掉（`canAnimate()` 因此为真），几何用固定矩形
 * （jsdom 量出来全是 0），再配 `vi.useFakeTimers()` 推进时间轴 —— 于是 `.ps-card` /
 * `.ps-bundle` 这些**节点真的会被创建**，可以直接断言「到底有没有建捆」。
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

/** 桩出来的动画句柄（只用到 `cancel`，其余给个空壳满足类型）。 */
interface FakeAnim {
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<void>;
}

let anims: Array<{ el: Element; anim: FakeAnim }> = [];

/** 装 WAAPI 桩：返回的每一条动画都记下来（`this` 就是被动画的元素）。 */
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

/** 造一张待推送的卡：`row` 必须是**真实挂在文档里**的节点（要量起点）。 */
function card(hash: string): PushStuffCard {
  const row = document.createElement('div');
  row.className = 'hist-row';
  row.dataset.hash = hash;
  document.body.appendChild(row);
  return { hash, msg: `提交 ${hash}`, row };
}

/** 测试驱动器：渲染出真实句柄，返回一个「可以反复 play」的闭包。 */
function harness(count: number): {
  play: () => PushStuffSession;
  split: HTMLElement;
  button: HTMLElement;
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
  const cards = Array.from({ length: count }, (_, index) => card(`c${index}`));

  return {
    play: () => {
      if (playRef === null) {
        throw new Error('play 还没就绪');
      }
      return playRef({ cards, total: count, split, button });
    },
    split,
    button,
  };
}

describe('推送 · 单条不演假批量', () => {
  it('N === 1：卡片飞出去，但**不建捆**（`.ps-bundle` 一个都没有）', async () => {
    const { play } = harness(1);
    // `act` 的回调里赋值，静态分析看不到 —— 用明确赋值断言，别让它收窄成 null
    let session!: PushStuffSession;
    await act(async () => {
      session = play();
      // 200ms 时旧实现早已建好捆（46 + 120 之后就是建捆那一刻）
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(session.active).toBe(true);
    expect(document.querySelector('.push-stuff')).not.toBeNull();
    expect(document.querySelectorAll('.ps-card')).toHaveLength(1);
    expect(document.querySelector('.ps-bundle')).toBeNull();

    // 整轮只有 340 + 30ms：飞完之后浮层收干净，也没有在末段补一个捆出来
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(document.querySelector('.ps-bundle')).toBeNull();
    expect(document.querySelector('.push-stuff')).toBeNull();
  });

  it('N === 3（反证）：多条仍然建捆，捆上写真实总数', async () => {
    const { play } = harness(3);
    await act(async () => {
      play();
      // 收拢 3×46 + 停顿 380 ≈ 518ms 才是建捆那一刻
      await vi.advanceTimersByTimeAsync(600);
    });
    const bundle = document.querySelector('.ps-bundle');
    expect(bundle, '多条必须仍然建捆（防止把整段删了还绿）').not.toBeNull();
    expect(bundle?.textContent).toBe('3 个提交');
  });

  it('N === 1 且推送先回来（快路径）：仍然走完 settle() 的收尾，按钮闪成功底', async () => {
    const { play, split } = harness(1);
    let settled: Promise<void> | null = null;
    await act(async () => {
      const session = play();
      // 推送 10ms 就回来了 —— 单条最常见的时序
      settled = session.settle('ok');
      await vi.advanceTimersByTimeAsync(600);
    });
    await settled;
    // `flash('is-stuffed')` 是收尾的一部分：快路径不许绕过它
    expect(split.className).toContain('is-stuffed');
    // 浮层与忙碌类也都收干净了
    expect(document.querySelector('.push-stuff')).toBeNull();
    expect(split.className).not.toContain('is-stuffing');
  });

  it('N === 1 失败：卡片弹回行上、按钮泛红（不闪成功底）', async () => {
    const { play, split } = harness(1);
    await act(async () => {
      const session = play();
      // 飞行途中才回来：`bail()` 让卡片朝自己那一行淡出
      void session.settle('fail');
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(split.className).toContain('is-rejected');
    expect(split.className).not.toContain('is-stuffed');
    expect(document.querySelector('.push-stuff')).toBeNull();
  });

  it('单条只起了一条 WAAPI 动画（没有「先聚拢再压入」两段）', async () => {
    const { play } = harness(1);
    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(100);
    });
    // 一条 `.ps-card` 的一段直飞；多条时这里至少还有「每张一条收拢」的卡片动画
    expect(anims).toHaveLength(1);
    expect(anims[0]?.el.className).toBe('ps-card');
  });
});
