// @vitest-environment jsdom
/**
 * 菜单项的提示改自绘（2026-12-10）—— 验收。
 *
 * 用户的原始反馈：「拉取 / 推送下拉按钮里面的提示怎么还是原生的？」下拉里的
 * 「获取更新 / 变基更新 / 一键推送 / 强制推送」这些行，悬停弹出的还是 WebView2
 * 那套方角浅灰系统气泡，跟界面上别处的自绘气泡两套语言。
 *
 * 之前的实现是**有意**留原生 `title` 的（`.tip` 是 z-index 190、`.menu` 只有 90，
 * 气泡从上方弹出会盖住上一行）。这次换了落点（`place: 'right'`，贴右侧、垂直居中）
 * 之后遮挡问题不存在了，所以：
 *
 * 1. 行元素上**不再有** `title` 属性（原生气泡无从弹出）；
 * 2. 悬停 480ms 后弹的是 `.tip`，`data-side="right"` —— 贴着这一行往右让开，
 *    不盖住上面那一行；
 * 3. 文案仍可从 `data-tip` 读到（DOM 里唯一的原文出口，测试与排障都用它）；
 * 4. 禁用行的提示照样弹（它是「为什么不能点」的唯一入口）；
 * 5. 键盘焦点**不**触发气泡（菜单一打开就替用户聚焦第一行，那会自己冒一个出来）。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { FloatingMenu, type MenuItem } from '../FloatingMenu';
import { hideTip, TooltipLayer } from '../Tooltip';

const ITEMS: MenuItem[] = [
  {
    key: 'syncAll',
    label: '获取更新',
    title: '拉取当前分支，并在后台顺带把其他本地分支快进到各自上游',
  },
  { key: 'sep', label: '', sep: true },
  { key: 'force', label: '强制更新', title: '用远端覆盖本地：未推送的提交全部丢弃', danger: true, disabled: true },
];

function renderMenu(items: MenuItem[] = ITEMS): HTMLElement {
  const { container } = render(
    <>
      <FloatingMenu
        anchor={{ kind: 'point', x: 10, y: 10 }}
        items={items}
        onPick={vi.fn()}
        onClose={vi.fn()}
        className="menu menu-ctx menu-tool"
        width={264}
      />
      <TooltipLayer />
    </>,
  );
  const menu = container.querySelector<HTMLElement>('.menu');
  if (menu === null) {
    throw new Error('没有渲染出 .menu');
  }
  return menu;
}

function rowOf(menu: HTMLElement, label: string): HTMLButtonElement {
  const text = Array.from(menu.querySelectorAll('.menu-item')).find(
    (node) => node.querySelector('.mi-lab')?.textContent === label,
  );
  if (text === null || !(text instanceof HTMLButtonElement)) {
    throw new Error(`菜单里没有「${label}」这一行`);
  }
  return text;
}

/** 悬停并等气泡出来（气泡延迟 480ms，见 Tooltip.tsx 的 `DELAY`）。 */
async function hover(el: Element): Promise<HTMLElement> {
  act(() => {
    hideTip();
  });
  fireEvent.mouseOver(el);
  return waitFor(() => screen.getByRole('tooltip'), { timeout: 3000 });
}

describe('菜单项提示 · 原生 title 已撤，气泡走自绘', () => {
  it('行元素上没有 title 属性（系统气泡无从弹出）', () => {
    const menu = renderMenu();
    expect(rowOf(menu, '获取更新').getAttribute('title')).toBeNull();
    expect(rowOf(menu, '强制更新').getAttribute('title')).toBeNull();
    expect(menu.querySelector('[title]')).toBeNull();
  });

  it('文案仍在 DOM 里（`data-tip`），悬停弹出的是 `.tip`', async () => {
    const menu = renderMenu();
    const row = rowOf(menu, '获取更新');
    expect(row.getAttribute('data-tip')).toBe(
      '拉取当前分支，并在后台顺带把其他本地分支快进到各自上游',
    );

    const bubble = await hover(row);
    expect(bubble.querySelector('.ti-t')?.textContent).toBe(
      '拉取当前分支，并在后台顺带把其他本地分支快进到各自上游',
    );
  });

  it('气泡落在行的**右侧**（`data-side="right"`）—— 让开菜单这一列，不盖上一行', async () => {
    const menu = renderMenu();
    const bubble = await hover(rowOf(menu, '获取更新'));
    /*
     * jsdom 里所有矩形都是 0，所以这里断的是**落点分支**而不是像素：
     * `place: 'right'` 走的是「右侧 / 放不下翻左侧」那条路，落到 `data-side="right"`。
     * 真正的像素位置在 Tooltip.tsx 的 useLayoutEffect 里算，浏览器里才量得出来。
     */
    expect(bubble.getAttribute('data-side')).toBe('right');
  });

  it('禁用行的提示照样弹（这是「为什么不能点」的唯一入口）', async () => {
    const menu = renderMenu();
    const row = rowOf(menu, '强制更新');
    expect(row.disabled).toBe(true);

    const bubble = await hover(row);
    expect(bubble.querySelector('.ti-t')?.textContent).toBe('用远端覆盖本地：未推送的提交全部丢弃');
  });

  it('键盘焦点不弹（菜单打开就聚焦第一行，气泡不该自己冒出来）', async () => {
    const menu = renderMenu();
    act(() => {
      hideTip();
    });
    fireEvent.focus(rowOf(menu, '获取更新'));
    // 等过延迟窗口：没有气泡才是对的
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('没有 title 的行（分割线之外的普通项）不挂任何气泡 handler', () => {
    const menu = renderMenu([{ key: 'plain', label: '普通项' }]);
    const row = rowOf(menu, '普通项');
    expect(row.getAttribute('title')).toBeNull();
    expect(row.getAttribute('data-tip')).toBeNull();
  });

  /**
   * 两段式（2026-12-11）：主行放「哪一项 / 为什么不能点」，一句解释落到说明行。
   *
   * 起因：同步菜单那五项把 30~40 字的整句塞进主行（13px），气泡折成三行大字。
   * 说明行是 11px `--text-3`，同一段字在上面只是「补充」，不抢主行。
   */
  it('`tipDesc` 落到说明行，`data-tip` 用「·」把两段连起来', async () => {
    const menu = renderMenu([
      {
        key: 'syncAll',
        label: '获取更新',
        title: '获取更新',
        tipDesc: '拉取当前分支，并顺带快进其他本地分支',
      },
    ]);
    const row = rowOf(menu, '获取更新');
    expect(row.getAttribute('data-tip')).toBe('获取更新 · 拉取当前分支，并顺带快进其他本地分支');

    const bubble = await hover(row);
    expect(bubble.querySelector('.ti-t')?.textContent).toBe('获取更新');
    expect(bubble.querySelector('.ti-d')?.textContent).toBe('拉取当前分支，并顺带快进其他本地分支');
  });
});
