// @vitest-environment jsdom
/**
 * 「提交入袋」的**单条分支**与**落点回执**（v0.3.17 收口 · 计划第 26 / 26+1 条）。
 *
 * 为什么补这一份：`useCommitStuff` 之前**一条 hook 级用例都没有** ——
 * `commitStuff.test.ts` 只覆盖纯函数（`needsBundle` / `planMs`），而这两条 bug 恰好都
 * 长在编排里：
 *
 * 1. **Bug 1（落点零反馈）**：hook 给「历史」页签挂 `is-taken`，但样式表里没有这条规则。
 *    `vsBtnTaken.css.test.ts` 现在守着 CSS，可**没人守 hook 到底还挂不挂、挂多久** ——
 *    单条分支重构时最容易被顺手绕过（那正好是 Bug 2 的改动面）。
 * 2. **Bug 2（单条演假批量）**：N === 1 时不许建捆、不许聚团、不许停留。
 *    `bundle` 在单条时是 `null`，失败回弹那一段必须判空 —— 漏了就是「失败一次整个钩子
 *    抛异常，行永久停在 `is-out`」（仓库踩过的坑），而且静默无红。
 *
 * **怎么测到真机路径**：jsdom 没有 WAAPI，其它用例只能覆盖降级分支。这里把
 * `Element.prototype.animate` 桩掉（`canAnimate()` 因此为真）、矩形定死（jsdom 量出来
 * 全是 0）、再配假定时器推进时间轴 —— 于是 `.cs-card` / `.cs-bundle` 这些节点真的会被
 * 创建，`.commit-fx` 也在，断言才不是对着降级路径自说自话。
 *
 * 时序全部按 `COMMIT_T` 复算（`press 120` / `gather 560` / `stagger 56` / `bundleLead 70` /
 * `bundle 200` / `singleFly 560` / `slotAt .78` / `stuffTab 540` / `tabRow 220`）：
 * - 单条：起手即直飞 → 560ms 飞完 → 结局 → 再等 220ms 的「历史行呼吸」；
 *   `is-taken` 挂在 **560×.78 ≈ 437ms**，340ms 后（≈777ms）摘掉；
 * - 三条：错峰 2×56 + 434 ≈ 546ms 才建捆，之后停留 460ms、压入 540ms。
 *
 * 数字会随「节奏」调（2026-11-27 调慢过一轮），所以断言里凡是「哪条动画配哪个常量」
 * 都直接比 `COMMIT_T`，只有「第几毫秒发生什么」才写死 —— 后者本来就是被测行为。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { useCommitStuff, type CommitStuffInput } from '../useCommitStuff';
import { COMMIT_T } from '../commitStuff';
import { AppError } from '../../lib/err';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore, type CommitOutcome } from '../../store';

interface FakeAnim {
  cancel: ReturnType<typeof vi.fn>;
  finished: Promise<void>;
}

/** 每一条 WAAPI 动画都记下来（`this` 就是被动画的元素）。 */
let anims: Array<{ el: Element; options: KeyframeAnimationOptions | undefined; anim: FakeAnim }> = [];

function stubAnimate(): void {
  anims = [];
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: function animate(this: Element, _frames: unknown, options?: KeyframeAnimationOptions): FakeAnim {
      const anim: FakeAnim = { cancel: vi.fn(), finished: Promise.resolve() };
      anims.push({ el: this, options, anim });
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

/** 一条已暂存的文件行（`readRowSummary` 读 `.p` 与 `.n .a / .n .d`）。 */
function stagedRow(name: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'chg-row';
  const path = document.createElement('span');
  path.className = 'p';
  path.textContent = `src/${name}.ts`;
  const num = document.createElement('span');
  num.className = 'n';
  const add = document.createElement('span');
  add.className = 'a';
  add.textContent = '+3';
  num.appendChild(add);
  row.append(path, num);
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
  document.querySelectorAll('.chg-row, .commit-fx').forEach((node) => node.remove());
});

/**
 * 驱动器：渲染出真实的「历史」页签与提交按钮，返回「可以 play 一次」的闭包。
 *
 * `pushSplit` 一律传 `null` → 走 A 支（落点 = 历史页签），那正是 Bug 1 的现场。
 */
function harness(rows: HTMLElement[], outcome: CommitOutcome): { play: () => void } {
  let playRef: ((input: CommitStuffInput) => void) | null = null;

  function Probe(): ReactElement {
    const stuff = useCommitStuff();
    playRef = stuff.play;
    return (
      <div>
        <div className="view-switch">
          <button className="vs-btn" type="button">
            变更
          </button>
          <button className="vs-btn" type="button">
            历史
          </button>
        </div>
        <textarea className="msg-input" defaultValue="" />
        <button className="btn commit-btn" type="button">
          提交
        </button>
      </div>
    );
  }

  render(<Probe />);
  const button = document.querySelector<HTMLElement>('.commit-btn');
  const message = document.querySelector<HTMLElement>('.msg-input');
  const tabs = [...document.querySelectorAll<HTMLElement>('.view-switch .vs-btn')];
  const historyTab = tabs.find((tab) => (tab.textContent ?? '').includes('历史')) ?? null;
  if (button === null || message === null || historyTab === null) {
    throw new Error('驱动器没渲染出提交按钮 / 输入框 / 历史页签');
  }

  const input: CommitStuffInput = {
    rows,
    button,
    message,
    unstagedHead: null,
    historyTab,
    // A 支：没有推送分段按钮 → 落点就是「历史」页签
    pushSplit: null,
    run: async (): Promise<CommitOutcome> => outcome,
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

/** 历史页签那两颗里的「历史」。 */
function historyTab(): HTMLElement | null {
  const tabs = [...document.querySelectorAll<HTMLElement>('.view-switch .vs-btn')];
  return tabs.find((tab) => (tab.textContent ?? '').includes('历史')) ?? null;
}

describe('提交入袋 · 单条不演假批量（N === 1）', () => {
  it('不建捆：一条提交直飞页签，`.cs-bundle` 一个都不许有', async () => {
    const rows = [stagedRow('a')];
    const { play } = harness(rows, { result: 'ok', hash: 'deadbee', files: 1 });

    await act(async () => {
      play();
      // 多条时这里（≈550ms）正是捆弹出来那一刻；单条 380ms 就飞完了
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(document.querySelector('.commit-fx'), '没走真机路径，用例无效').not.toBeNull();
    expect(document.querySelectorAll('.cs-card'), '一条提交只有一张卡').toHaveLength(1);
    expect(document.querySelector('.cs-bundle'), '一条时不许建捆').toBeNull();
    // 直飞：起点是那一行、终点是页签 —— 所以恰好一条**卡片**动画、时长是 singleFly
    const cardAnims = anims.filter((item) => item.el.className.includes('cs-card'));
    expect(cardAnims, '单条只该起一条卡动画').toHaveLength(1);
    expect(cardAnims[0]?.options?.duration).toBe(COMMIT_T.singleFly);
    /*
     * 段① 的收尾：源行**丝滑缩短**。高度动画必须挂在行上（不是卡片），
     * 时长是 `COMMIT_T.sourceCollapse` —— 这条同时守着「别把收缩写回 CSS」
     * （写回 CSS 就没有句柄可 cancel，失败时行会卡在 0 高）。
     */
    const rowAnims = anims.filter((item) => item.el.className.includes('chg-row'));
    expect(rowAnims, '源行要收缩（段①）').toHaveLength(1);
    expect(rowAnims[0]?.options?.duration).toBe(COMMIT_T.sourceCollapse);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(document.querySelector('.cs-bundle'), '飞完也不许补一个捆出来').toBeNull();
    expect(document.querySelector('.commit-fx')).toBeNull();
  });

  it('源行仍被标记、也仍被恢复（漏摘 = 行永久灰死）', async () => {
    const rows = [stagedRow('a')];
    const { play } = harness(rows, { result: 'ok', hash: 'deadbee', files: 1 });

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(rows[0]?.className, '飞行期间源行该淡成占位').toContain('is-out');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(rows[0]?.className, '成功之后源行必须恢复').not.toContain('is-out');
  });

  it('N === 3（反证）：多条仍然建捆，捆上写真实总数', async () => {
    const rows = [stagedRow('a'), stagedRow('b'), stagedRow('c')];
    const { play } = harness(rows, { result: 'ok', hash: 'deadbee', files: 3 });

    await act(async () => {
      play();
      // 三条各等一次错峰 3×56 + (560 − 56 − 70) ≈ 602ms 才是建捆那一刻，取 700ms
      await vi.advanceTimersByTimeAsync(700);
    });
    const bundle = document.querySelector('.cs-bundle');
    expect(bundle, '多条必须仍然建捆（防止把整段删了还绿）').not.toBeNull();
    expect(bundle?.textContent).toBe('3 个文件');
    /*
     * 捆压在**统一聚集点正中**（与推送 / 拉取 / 获取更新 / 推送所有同一个位置）。
     * jsdom 视口 1024×768 → 宿主下沿 724 → 预留一条 44 → 顶边 680 →
     * 中心 680−12−14 = 654 → 132×32 的捆 left 446 / top 638。
     */
    expect((bundle as HTMLElement).style.left).toBe('446px');
    expect((bundle as HTMLElement).style.top).toBe('638px');
    expect(document.querySelectorAll('.cs-card')).toHaveLength(3);
  });
});

describe('提交入袋 · 落点回执 is-taken（Bug 1 的 hook 侧）', () => {
  it('单条 A 支：飞行的 78% 处给「历史」页签挂 is-taken，340ms 后摘掉', async () => {
    const rows = [stagedRow('a')];
    const { play } = harness(rows, { result: 'ok', hash: 'deadbee', files: 1 });
    const tab = historyTab();
    expect(tab).not.toBeNull();

    await act(async () => {
      play();
      // 560 × .78 ≈ 437ms
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(tab?.className, '单条分支不许绕过落点回执').toContain('is-taken');

    await act(async () => {
      // 437 + 340 ≈ 777ms：类必须摘掉（CSS 动画只有 320ms，挂着不动就是「泛光之后卡住」）
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(tab?.className).not.toContain('is-taken');
  });

  it('起手那一刻不挂（「东西还没到嘴里」，先亮像是按钮自己动了）', async () => {
    const rows = [stagedRow('a')];
    const { play } = harness(rows, { result: 'ok', hash: 'deadbee', files: 1 });
    const tab = historyTab();

    await act(async () => {
      play();
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(document.querySelector('.commit-fx')).not.toBeNull();
    expect(tab?.className).not.toContain('is-taken');
  });
});

describe('提交入袋 · 单条失败的弹回（bundle 为 null 不许炸）', () => {
  it('N === 1 失败：不抛异常、行恢复、卡片原路弹回自己那一行', async () => {
    const rows = [stagedRow('a')];
    const { play } = harness(rows, {
      result: 'fail',
      error: new AppError('GIT_FAILED', '提交失败'),
    });
    const button = document.querySelector<HTMLElement>('.commit-btn');

    await act(async () => {
      play();
      // 560 飞完 → 结局 fail → 弹回 460 + 140
      await vi.advanceTimersByTimeAsync(700);
    });
    // 判空没做好时这里会整个钩子抛异常 → `is-out` 摘不掉、`is-bad` 挂不上
    expect(document.querySelector('.cs-bundle'), '单条从不建捆').toBeNull();
    expect(rows[0]?.className, '失败必须把行恢复，否则永久灰死').not.toContain('is-out');
    expect(button?.className).toContain('is-bad');
    // 弹回：卡片被重新起了一条动画（第二段 = bounce），不是凭空消失
    const cardBounces = anims.filter((item) => item.el.className.includes('cs-card'));
    expect(cardBounces.length, '起飞 1 条 + 弹回 1 条').toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(document.querySelector('.commit-fx')).toBeNull();
    expect(rows[0]?.className).not.toContain('is-out');
  });
});
