// @vitest-environment jsdom
/**
 * 窗口空白处拖动（v0.2.0）。
 *
 * 这个功能的全部价值都在**判定规则**上：多判一处，用户点不动按钮、选不中文字；
 * 少判一处，只是少一块能拖的地方。所以逐条钉住 `isDragSurface`，
 * 再用一个探针组件确认 handler 只在「左键第一下 + 空白」时才发 IPC。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('../lib/window', () => ({ startDraggingWindow: vi.fn() }));

import { isDragSurface, useWindowDrag } from './useWindowDrag';
import { startDraggingWindow } from '../lib/window';

beforeEach(() => {
  vi.mocked(startDraggingWindow).mockClear();
  // 最大化判定读 `data-window-max`，用例之间不能互相串味
  delete document.documentElement.dataset['windowMax'];
});

/** 造一个挂好的元素，返回它本身（直接调判定函数用）。 */
function elOf(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  return host.firstElementChild as HTMLElement;
}

describe('isDragSurface · 什么算空白', () => {
  it('没有直接文本的容器 → 可拖（列表下方的大片留白就是这种）', () => {
    const el = elOf('<div><div>行 1</div><div>行 2</div></div>');
    expect(isDragSurface(el)).toBe(true);
  });

  it('自身有直接文本 → 不可拖（要能选字）', () => {
    const el = elOf('<span>9b43b16</span>');
    expect(isDragSurface(el)).toBe(false);
  });

  it('按钮 / 输入框 / 可点行 → 不可拖', () => {
    expect(isDragSurface(elOf('<button>x</button>'))).toBe(false);
    expect(isDragSurface(elOf('<input />'))).toBe(false);
    const wrap = elOf('<div role="button"><span>x</span></div>');
    expect(isDragSurface(wrap)).toBe(false);
    expect(isDragSurface(wrap.querySelector('span'))).toBe(false);
    // 历史行 / 变更行 / 侧栏行都是 role="button"，点行内空白不能拖
    const row = elOf('<div role="button"><span class="hash"></span></div>');
    expect(isDragSurface(row.querySelector('.hash'))).toBe(false);
  });

  it('标签页（role=tab）→ 不可拖', () => {
    const tab = elOf('<div role="tab"><span class="rt-name">zgit</span></div>');
    expect(isDragSurface(tab.querySelector('.rt-name'))).toBe(false);
  });

  /*
   * 这四条钉的是「谁管这一下」的边界。曾经的写法是
   * `target.closest('[data-tauri-drag-region]') !== null → 让路`，
   * 等于假设「祖先带属性 = Tauri 会处理」；而 Tauri 的裸属性是 self-only，
   * 于是标题栏里所有子元素上的空白两边都不管（v0.3.6 的 bug）。
   */
  it('落点元素自己带裸属性 → 交给 Tauri，自己不再发一次', () => {
    expect(isDragSurface(elOf('<header data-tauri-drag-region=""></header>'))).toBe(false);
    expect(isDragSurface(elOf('<div data-tauri-drag-region="true"></div>'))).toBe(false);
  });

  it('只有祖先带裸属性 → 自己接手（Tauri 的裸属性只认自身，不认子树）', () => {
    const bar = elOf('<header data-tauri-drag-region=""><div class="grow"></div></header>');
    expect(isDragSurface(bar.querySelector('.grow'))).toBe(true);
    // 标签条的空白：`.rt-scroll` 自身不带属性，祖先 `.titlebar` 带裸属性
    const tabs = elOf(
      '<header data-tauri-drag-region=""><div class="repotabs">' +
        '<div class="rt-scroll"></div></div></header>',
    );
    expect(isDragSurface(tabs.querySelector('.rt-scroll'))).toBe(true);
    expect(isDragSurface(tabs.querySelector('.repotabs'))).toBe(true);
  });

  it('deep 子树 → 全部交给 Tauri', () => {
    const brand = elOf('<div data-tauri-drag-region="deep"><span class="mark"></span></div>');
    expect(isDragSurface(brand.querySelector('.mark'))).toBe(false);
    expect(isDragSurface(brand)).toBe(false);
  });

  it('`data-tauri-drag-region="false"` 显式封死 → 谁都拖不动', () => {
    const zone = elOf('<div data-tauri-drag-region="false"><div class="inner"></div></div>');
    expect(isDragSurface(zone)).toBe(false);
    expect(isDragSurface(zone.querySelector('.inner'))).toBe(false);
  });

  it('`data-no-drag` 显式豁免', () => {
    expect(isDragSurface(elOf('<div data-no-drag></div>'))).toBe(false);
  });

  it('contenteditable → 不可拖', () => {
    const box = elOf('<div contenteditable="true"><div class="inner"></div></div>');
    expect(isDragSurface(box.querySelector('.inner'))).toBe(false);
  });

  it('落点在滚动条上 → 不可拖（clientWidth 含 padding，不含滚动条）', () => {
    const el = elOf('<div></div>');
    Object.defineProperty(el, 'clientWidth', { value: 200, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 300, configurable: true });
    expect(isDragSurface(el, 210, 10)).toBe(false);
    expect(isDragSurface(el, 10, 320)).toBe(false);
    // 条内正常落点不受影响
    expect(isDragSurface(el, 100, 100)).toBe(true);
  });

  it('非元素 target（document / text 节点）→ 不可拖', () => {
    expect(isDragSurface(document)).toBe(false);
    expect(isDragSurface(null)).toBe(false);
  });
});

describe('useWindowDrag · handler', () => {
  function Probe(): ReactElement {
    const onMouseDown = useWindowDrag();
    return (
      <div data-testid="root" onMouseDown={onMouseDown}>
        {/*
         * 标题栏：`data-tauri-drag-region` 是裸属性（self-only），所以栏里的空隙
         * 会被判成「Tauri 不管」→ 归 hook 接手。最大化时的放行判据就看这个祖先。
         */}
        <header data-testid="bar" data-tauri-drag-region="">
          <div data-testid="bar-gap" />
        </header>
        <div data-testid="blank" />
        <button data-testid="btn" type="button">
          按钮
        </button>
        <div data-testid="rows">
          <div data-testid="row" role="button">
            行
          </div>
        </div>
      </div>
    );
  }

  it('左键第一下按在空白处 → 开始拖', () => {
    const { getByTestId } = render(<Probe />);
    fireEvent.mouseDown(getByTestId('blank'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);
  });

  it('按在按钮上 → 不拖（否则按钮点不动）', () => {
    const { getByTestId } = render(<Probe />);
    fireEvent.mouseDown(getByTestId('btn'), { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });

  it('按在行上 → 不拖（拖动会吞掉 mouseup，行就选不中了）', () => {
    const { getByTestId } = render(<Probe />);
    fireEvent.mouseDown(getByTestId('row'), { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });

  it('右键 / 中键 / 双击第二下 / 带修饰键 → 不拖', () => {
    const { getByTestId } = render(<Probe />);
    const blank = getByTestId('blank');
    fireEvent.mouseDown(blank, { button: 2, detail: 1 });
    fireEvent.mouseDown(blank, { button: 1, detail: 1 });
    fireEvent.mouseDown(blank, { button: 0, detail: 2 });
    fireEvent.mouseDown(blank, { button: 0, detail: 1, shiftKey: true });
    expect(startDraggingWindow).not.toHaveBeenCalled();
  });

  /*
   * 最大化时只放行标题栏（v0.4.x）。
   *
   * Windows 上进入 caption 拖动循环后，指针一动系统就**先把窗口还原**再跟手；
   * 内容区空白面积最大，点一下 / 按下手抖都会让窗口掉出最大化，所以那里全禁。
   * 标题栏相反 —— 按住标题栏把窗口拖下来是预期动作，必须留着。
   *
   * 三条各自防一种退化：内容区不禁（误触照旧）、标题栏被误禁（拖不动了）、
   * 还原后不恢复（一次最大化就把拖动永久关掉）。
   */
  it('最大化时：内容区空白不拖；标题栏空隙照拖', () => {
    const { getByTestId } = render(<Probe />);
    document.documentElement.dataset['windowMax'] = '1';

    fireEvent.mouseDown(getByTestId('blank'), { button: 0, detail: 1 });
    expect(startDraggingWindow).not.toHaveBeenCalled();

    fireEvent.mouseDown(getByTestId('bar-gap'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);
  });

  it('还原成普通窗口后内容区立刻恢复可拖', () => {
    const { getByTestId } = render(<Probe />);

    document.documentElement.dataset['windowMax'] = '0';
    fireEvent.mouseDown(getByTestId('blank'), { button: 0, detail: 1 });
    expect(startDraggingWindow).toHaveBeenCalledTimes(1);
  });
});
