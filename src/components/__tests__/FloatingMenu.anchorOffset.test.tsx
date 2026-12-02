// @vitest-environment jsdom
/**
 * 工具行两个下拉「贴合按钮」那轮的**定位契约测试**（v0.2.1）。
 *
 * 用户的原话是「要跟同类客户端一样显示在当前按钮下面，有种下拉的感觉」。观感不能断言，
 * 但**「菜单上沿落在哪个 y」**可以 —— 而这正是「浮在下方」和「从按钮里长出来」的分界：
 * 原来 `anchorPoint` 把 `+6` 写死在函数里，所有 `rect` 锚点共用；本轮把它抽成
 * `anchorOffset`（默认 6），只让工具行那两个下拉传 4。
 *
 * 所以本文件钉三件事：
 * 1. `rect` 锚点：`top === rect.bottom + offset`，不传仍是 **6**（`BranchPick` /
 *    `BranchFilter` / `Select` 三个调用点一行没改，不能被我顺手改坏）；
 * 2. `point` 锚点（右键菜单）**不吃**这个偏移 —— 它就该贴着鼠标点；
 * 3. clamp 之后写出的 `data-align`：正常是 `left`，窗口太窄被推左是 `right`
 *    （`styles.css` 据此把入场原点换到贴着按钮的那一侧）。
 *
 * 注意 `anchorOffset={0}` 必须真的等于 0：实现里用的是默认参数（只认 `undefined`），
 * 不是 `offset || 6` —— 后者会让「紧贴按钮」这个取值静默失效。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  DEFAULT_ANCHOR_OFFSET,
  FloatingMenu,
  type MenuAnchor,
} from '../FloatingMenu';
import { Toolbar } from '../Toolbar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** caret 按钮的矩形（`left: 100 / top: 50 / 24 × 40` → 下沿 90）。 */
const CARET_RECT = { left: 100, top: 50, width: 24, height: 40 };
/** 上面那个矩形的下沿（`50 + 40`）。 */
const RECT_BOTTOM = CARET_RECT.top + CARET_RECT.height;

/**
 * 渲染一份最简菜单。
 *
 * `width={264}` 与工具行实际传的值一致：jsdom 没有排版，`getBoundingClientRect()`
 * 全返回 0，`FloatingMenu` 会回落到这个 `width` 估算 clamp —— 传成别的值会让
 * 「右缘是否被推左」的判定条件和真机对不上。
 */
function renderMenu(anchor: MenuAnchor, anchorOffset?: number): HTMLElement {
  const { container } = render(
    <FloatingMenu
      anchor={anchor}
      items={[{ key: 'only', label: '唯一一项' }]}
      onPick={() => undefined}
      onClose={() => undefined}
      width={264}
      anchorOffset={anchorOffset}
    />,
  );
  const node = container.querySelector<HTMLElement>('.menu');
  if (node === null) {
    throw new Error('没有渲染出 .menu');
  }
  return node;
}

/** 视口宽度（jsdom 默认 1024）；窄窗口用例靠它把菜单挤到左边。 */
const originalWidth = window.innerWidth;

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

afterEach(() => {
  setViewportWidth(originalWidth);
  vi.restoreAllMocks();
});

/* ------------------------- 1. rect 锚点的下缝 ------------------------- */

describe('rect 锚点：top = rect.bottom + anchorOffset', () => {
  it('默认常量就是 6（兼容所有既有调用点的「浮在下方」口径）', () => {
    expect(DEFAULT_ANCHOR_OFFSET).toBe(6);
  });

  it('不传 anchorOffset → 仍是 6（top = 90 + 6 = 96）', () => {
    const menu = renderMenu({ kind: 'rect', rect: CARET_RECT });
    expect(menu.style.top).toBe(`${RECT_BOTTOM + 6}px`);
    expect(menu.style.left).toBe('100px');
  });

  it('显式传 6 → 与不传完全一致（默认值不是「碰巧相等」）', () => {
    const implicit = renderMenu({ kind: 'rect', rect: CARET_RECT });
    const explicit = renderMenu({ kind: 'rect', rect: CARET_RECT }, DEFAULT_ANCHOR_OFFSET);
    expect(explicit.style.top).toBe(implicit.style.top);
  });

  it('工具行传 4 → top = 90 + 4 = 94（比默认更贴按钮下沿）', () => {
    const menu = renderMenu({ kind: 'rect', rect: CARET_RECT }, 4);
    expect(menu.style.top).toBe(`${RECT_BOTTOM + 4}px`);
    // 水平方向不受影响：菜单左缘仍与锚点左缘对齐
    expect(menu.style.left).toBe('100px');
  });

  it('传 0 → top 正好等于 rect.bottom（0 不被当成「没传」）', () => {
    const menu = renderMenu({ kind: 'rect', rect: CARET_RECT }, 0);
    expect(menu.style.top).toBe(`${RECT_BOTTOM}px`);
  });

  it('任取一个偏移都按 rect.bottom 累加，不是写死的常量', () => {
    for (const offset of [1, 2, 8, 12]) {
      const menu = renderMenu({ kind: 'rect', rect: CARET_RECT }, offset);
      expect(menu.style.top, `offset=${offset}`).toBe(`${RECT_BOTTOM + offset}px`);
    }
  });
});

/* ---------------------- 2. point 锚点不吃偏移 ---------------------- */

describe('point 锚点（右键菜单）：anchorOffset 不参与', () => {
  it('鼠标点在哪就从哪弹（默认 6 不叠加）', () => {
    const menu = renderMenu({ kind: 'point', x: 100, y: 50 });
    expect(menu.style.top).toBe('50px');
    expect(menu.style.left).toBe('100px');
  });

  it('传了 anchorOffset 也一样（右键菜单不该「飘」在光标下方）', () => {
    const menu = renderMenu({ kind: 'point', x: 100, y: 50 }, 4);
    expect(menu.style.top).toBe('50px');
    expect(menu.style.left).toBe('100px');
  });
});

/* ------------------------ 3. data-align（原点方向） ------------------------ */

describe('clamp 之后写出 data-align，供 CSS 决定入场原点', () => {
  it('正常窗口：没被挤动 → data-align="left"（原点 top left）', () => {
    setViewportWidth(1024);
    const menu = renderMenu({ kind: 'rect', rect: CARET_RECT }, 4);
    expect(menu.getAttribute('data-align')).toBe('left');
    expect(menu.style.left).toBe('100px');
  });

  it('窗口太窄、右缘越界 → 被推左，data-align="right"（原点换到右上）', () => {
    // 视口 300，菜单 264，距边 8 → 最大 left = 300 - 264 - 8 = 28
    setViewportWidth(300);
    const menu = renderMenu(
      { kind: 'rect', rect: { left: 280, top: 50, width: 24, height: 40 } },
      4,
    );
    expect(menu.style.left).toBe('28px');
    // 被推左 = 按钮落在菜单右段 → 原点要贴着按钮
    expect(menu.getAttribute('data-align')).toBe('right');
    // 竖直方向仍是「贴着按钮下沿」
    expect(menu.style.top).toBe(`${RECT_BOTTOM + 4}px`);
  });

  it('左侧越界被推右（left < 8）→ 仍是 left，原点不用换', () => {
    setViewportWidth(1024);
    const menu = renderMenu({ kind: 'rect', rect: { left: 2, top: 50, width: 24, height: 40 } }, 4);
    expect(menu.style.left).toBe('8px');
    expect(menu.getAttribute('data-align')).toBe('left');
  });

  it('data-align / data-side 在首帧就存在（不用等测量完才写，CSS 不会闪一下）', () => {
    const menu = renderMenu({ kind: 'point', x: 300, y: 200 }, 4);
    expect(menu.hasAttribute('data-align')).toBe(true);
    expect(menu.getAttribute('data-side')).toBe('below');
  });
});

/* ------------------ 4. 工具行真的把 4 传下去了（端到端） ------------------ */

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    overlay: null,
    busy: null,
    bgSync: null,
    toasts: [],
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

function byId(id: string): HTMLElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLElement;
}

/** 造一个 `getBoundingClientRect` 的返回值（jsdom 里没有排版，只能塞）。 */
function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('Toolbar：两个 caret 菜单都贴到按钮下沿 4px', () => {
  beforeEach(() => {
    resetStore();
  });

  it.each(['syncMenuBtn', 'pushMenuBtn'] as const)(
    '%s：菜单 top = 按钮底边 + 4，左缘与按钮左缘对齐',
    async (id) => {
      installMockGit({});
      await openRepo();
      render(<Toolbar />);

      const caret = byId(id);
      const split = caret.parentElement as HTMLElement;
      /*
       * v0.2.3 换锚点：从 caret 换成整颗 `.tool-split`。
       * 按钮 250..324、caret 300..324 —— 菜单左缘必须是 250（对齐按钮），
       * 落在 300 就是「从箭头下面开始、和按钮错开一整颗主按钮」。
       */
      vi.spyOn(split, 'getBoundingClientRect').mockReturnValue(domRect(250, 100, 74, 40));
      vi.spyOn(caret, 'getBoundingClientRect').mockReturnValue(domRect(300, 100, 24, 40));
      await userEvent.click(caret);

      const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
      expect(menu).not.toBeNull();
      // 100 + 40 + 4 = 144（默认 6 会是 146）
      expect((menu as HTMLElement).style.top).toBe('144px');
      expect((menu as HTMLElement).style.left).toBe('250px');
      expect((menu as HTMLElement).getAttribute('data-align')).toBe('left');
      // 展开态链路没被这轮改动碰过：aria-expanded 仍由点击驱动
      expect(caret.getAttribute('aria-expanded')).toBe('true');
    },
  );
});
