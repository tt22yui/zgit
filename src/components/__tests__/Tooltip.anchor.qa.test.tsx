// @vitest-environment jsdom
/**
 * 气泡锚点存活校验（2026-12-08）。
 *
 * 现场：焦点切回窗口时，偶尔弹出一个跟任何元素都对不上的气泡（截图里它落在窗口左上角）。
 * 成因见 `Tooltip.tsx` 顶部「莫名其妙弹出来」那一段。这里钉住三条行为：
 * 1. 排队中的气泡，锚点被卸载了就**不许再弹**；
 * 2. 锚点被藏起来（`checkVisibility() === false`）也不许弹；
 * 3. 已经显示的气泡，锚点没了 / 窗口重新激活，要**自己收掉**。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';

import { hideTip, tip, TooltipLayer } from '../Tooltip';

/** 气泡的等待时长是 480ms，这里留出余量再断言「确实没弹」。 */
const settle = (ms = 700): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

function Harness(): React.ReactElement {
  const [shown, setShown] = useState(true);
  return (
    <>
      {shown ? (
        <button type="button" {...tip('会被卸载的提示')}>
          临时按钮
        </button>
      ) : null}
      {/* 用 click 卸载：`fireEvent.click` 不派发 pointerdown，气泡不会因此被「点掉」，
          于是能确定是锚点校验收的，而不是全局 pointerdown 兜底收的 */}
      <button type="button" onClick={() => setShown(false)}>
        卸载
      </button>
      <TooltipLayer />
    </>
  );
}

describe('Tooltip 锚点存活', () => {
  // 模块级单例跨用例保留：不清掉的话上一个用例的气泡会漏到下一个用例里
  beforeEach(() => {
    hideTip();
  });

  it('排队中被卸载：气泡不再弹出（否则会定位到窗口左上角）', async () => {
    render(<Harness />);
    fireEvent.mouseOver(screen.getByText('临时按钮'));
    fireEvent.click(screen.getByText('卸载'));

    await settle();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('锚点被隐藏（checkVisibility 为假）：气泡不弹', async () => {
    render(<Harness />);
    const button = screen.getByText('临时按钮');
    // jsdom 没有 `checkVisibility`：手动造一个「不可见」的锚点，走的是真实分支
    (button as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => false;

    fireEvent.mouseOver(button);
    await settle();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('显示中锚点被卸载：气泡自己收掉', async () => {
    render(<Harness />);
    fireEvent.mouseOver(screen.getByText('临时按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('会被卸载的提示');
    }, { timeout: 2000 });

    fireEvent.click(screen.getByText('卸载'));
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('窗口重新激活：已显示的气泡收起（WebView2 的 blur 不可靠，这是兜底）', async () => {
    render(<Harness />);
    fireEvent.mouseOver(screen.getByText('临时按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('会被卸载的提示');
    }, { timeout: 2000 });

    fireEvent(window, new Event('focus'));
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('刚激活、指针还没动过：浏览器补发的 mouseover 不弹气泡', async () => {
    render(<Harness />);
    // 窗口重新激活（浏览器在此时会补发合成鼠标事件恢复 hover 态）
    fireEvent(window, new Event('focus'));
    fireEvent.mouseOver(screen.getByText('临时按钮'));

    await settle();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('激活后动过指针：同样的 mouseover 照常弹（不能把正常悬停一起拦掉）', async () => {
    render(<Harness />);
    fireEvent(window, new Event('focus'));
    // 真实指针活动：`pointermove` / `pointerdown` 都算（jsdom 没有 PointerEvent 构造函数，
    // 这里直接派发同名事件 —— 监听器只关心「有没有真实活动」）
    window.dispatchEvent(new Event('pointermove'));
    fireEvent.mouseOver(screen.getByText('临时按钮'));

    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('会被卸载的提示');
    }, { timeout: 2000 });
  });

  it('键盘 focus 进元素仍能弹（重新激活那道门槛只管鼠标触发的气泡）', async () => {
    render(<Harness />);
    fireEvent.focus(screen.getByText('临时按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('会被卸载的提示');
    }, { timeout: 2000 });
  });
});
