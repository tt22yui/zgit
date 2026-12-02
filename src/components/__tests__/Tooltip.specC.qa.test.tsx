// @vitest-environment jsdom
/**
 * 方案 C（三段式 tooltip）的渲染契约 —— QA 独立补测（v0.3.18）。
 *
 * 与已有的 `Tooltip.test.tsx` 不重复：那份守的是「有没有弹出来」和 `pointerdown`
 * 的收气泡；这份守的是**每一段各自什么时候该出现**，以及空文案 / `aria-label`
 * 这两个只在边界上才炸的地方。
 *
 * 为什么值得单列：
 * - `.ti-d` / `.ti-c` 的渲染条件写成 `spec.desc ? … : null`，一旦有人改成
 *   `?? null` 或 `'desc' in spec`，空串就会渲染出一个**空行**（tooltip 底部多出
 *   一段空白），肉眼几乎看不出来，只有断言 DOM 才能发现；
 * - `tipIcon` 的 `aria-label` 默认取 `spec.title`。对象形式如果退回 `String(label)`，
 *   读屏软件会把 `[object Object]` 念成按钮名 —— 这类回归没有视觉信号。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { hideTip, tip, tipIcon, TooltipLayer } from '../Tooltip';

/** 冒烟等待：`schedule()` 的延迟是 480ms，这里留足余量。 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 弹一次气泡并返回气泡节点。 */
async function show(label: Parameters<typeof tip>[0], text = '触发元素'): Promise<HTMLElement> {
  render(
    <>
      <button type="button" {...tip(label)}>
        {text}
      </button>
      <TooltipLayer />
    </>,
  );
  fireEvent.mouseOver(screen.getByText(text));
  await waitFor(() => {
    expect(screen.getByRole('tooltip')).toBeTruthy();
  }, { timeout: 2000 });
  return screen.getByRole('tooltip');
}

beforeEach(() => {
  // `TooltipLayer` 的状态是模块级单例：上一个用例没收掉的气泡会被下一个用例读到
  hideTip();
});

describe('方案 C · 三段各自的出现条件', () => {
  it('只有 title 时不出 .ti-d / .ti-c', async () => {
    const bubble = await show({ title: '纯主行' });
    expect(bubble.querySelector('.ti-t')).toHaveTextContent('纯主行');
    expect(bubble.querySelector('.ti-d')).toBeNull();
    expect(bubble.querySelector('.ti-c')).toBeNull();
  });

  it('title + desc 时出 .ti-d，不出 .ti-c', async () => {
    const bubble = await show({ title: '主行', desc: '说明行' });
    expect(bubble.querySelector('.ti-d')).toHaveTextContent('说明行');
    expect(bubble.querySelector('.ti-c')).toBeNull();
  });

  it('desc 是空串（含纯空白）时**不**出 .ti-d —— 不能渲染空行', async () => {
    const bubble = await show({ title: '主行', desc: '   ' });
    expect(bubble.querySelector('.ti-d')).toBeNull();
    // 纯空白被 trim 掉之后连键都不该存在
    expect(bubble.querySelector('.ti-c')).toBeNull();
  });

  it('cmd 是空串时不出 .ti-c，但 desc 仍在', async () => {
    const bubble = await show({ title: '主行', desc: '说明行', cmd: '' });
    expect(bubble.querySelector('.ti-d')).toHaveTextContent('说明行');
    expect(bubble.querySelector('.ti-c')).toBeNull();
  });

  it('三段都有时顺序是 .ti-t → .ti-d → .ti-c', async () => {
    const bubble = await show({ title: '主行', desc: '说明行', cmd: 'git push' });
    const order = [...bubble.children]
      .map((child) => child.className)
      .filter((name) => name.startsWith('ti-'));
    expect(order).toEqual(['ti-t', 'ti-d', 'ti-c']);
  });

  it('文案两端空白被 trim（不会把换行/空格带进气泡）', async () => {
    const bubble = await show({ title: '  主行  ', desc: '  说明  ' });
    expect(bubble.querySelector('.ti-t')?.textContent).toBe('主行');
    expect(bubble.querySelector('.ti-d')?.textContent).toBe('说明');
  });
});

describe('方案 C · 不该弹的情况', () => {
  it('title / desc / cmd 全空时不弹（也不留一个空气泡）', async () => {
    render(
      <>
        <button type="button" {...tip({ title: '', desc: '', cmd: '' })}>
          全空
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('全空'));
    // 延迟 480ms 之后再等一倍：真有 timer 的话此时早该弹了
    await sleep(1000);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('字符串形式给纯空白时不弹', async () => {
    render(
      <>
        <button type="button" {...tip('   ')}>
          空白文案
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('空白文案'));
    await sleep(1000);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('方案 C · 结构与可访问名', () => {
  it('根节点带 data-side 与 .arw 箭头（箭头对读屏隐藏）', async () => {
    const bubble = await show({ title: '主行' });
    expect(['above', 'below']).toContain(bubble.getAttribute('data-side'));
    const arrow = bubble.querySelector('.arw');
    expect(arrow).not.toBeNull();
    expect(arrow?.getAttribute('aria-hidden')).toBe('true');
  });

  it('没有 tone 时 data-tone 不是 warn（不误上警示色）', async () => {
    const bubble = await show({ title: '主行' });
    expect(bubble.getAttribute('data-tone')).not.toBe('warn');
  });

  it('tone:warn 用 `warn` 这个字面量，交给 CSS 去挑令牌', async () => {
    const bubble = await show({ title: '危险操作', tone: 'warn' });
    expect(bubble.getAttribute('data-tone')).toBe('warn');
  });

  it('tipIcon(对象) 的 aria-label 取 title，不是 `[object Object]`', () => {
    const props = tipIcon({ title: '刷新当前仓库', desc: 'F5 / Ctrl+R' });
    expect(props['aria-label']).toBe('刷新当前仓库');
    expect(props['aria-label']).not.toContain('[object Object]');
  });

  it('tipIcon 的第二个参数优先（长解释配短名字）', () => {
    const props = tipIcon({ title: '打开项目', desc: '在 VS Code 中打开' }, '在编辑器中打开项目');
    expect(props['aria-label']).toBe('在编辑器中打开项目');
  });

  it('tipIcon(全空对象) 的 aria-label 是空串而不是 `undefined`', () => {
    const props = tipIcon({ title: '', desc: '' });
    expect(props['aria-label']).toBe('');
  });

  it('tip() 不再注入 onPointerDown（列宽手柄的拖拽不能被 spread 盖掉）', () => {
    expect(Object.keys(tip({ title: '主行', desc: '说明' }))).not.toContain('onPointerDown');
    expect(Object.keys(tipIcon({ title: '主行' }))).not.toContain('onPointerDown');
  });
});
