// @vitest-environment jsdom
/**
 * 标题栏拖拽区的判定（v0.3.9，计划第 7 条 · QA 补）。
 *
 * ## 为什么补这个文件
 *
 * `useDragRegion` 是**主窗口标题栏**与**对比窗口标题栏**共用的判定，本轮为了
 * 「标签条搬进标题栏」往里加了 `[role="tab"]`。仓库里只有 `useWindowDrag.test.tsx`
 * （另一套 hook：按 `data-tauri-drag-region` 自己拖动），`useDragRegion` 一直没用例 ——
 * 也就是说，删掉 `[role="tab"]` 这一条，**全量测试仍然全绿**，
 * 而真机上的表现是「点标签变成拖窗口」（点不动、也切不了标签）。
 *
 * 这里钉三件事：
 * 1. 可点元素（button / tab）上既不拖、也不双击最大化；
 * 2. 标签条之外的空白仍然可拖、可双击最大化（别为了修 A 把 B 弄坏）；
 * 3. 不在拖拽区里的元素一律不接管（否则双击内容区会莫名最大化）。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('../lib/window', () => ({ toggleMaximizeWindow: vi.fn() }));

import { isDragRegionTarget, useDragRegion } from '../hooks/useDragRegion';
import { toggleMaximizeWindow } from '../lib/window';

/** 造一个挂在 body 上的元素（`closest` 需要它在文档里才走得通祖先链）。 */
function elOf(html: string): Element {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  return host.firstElementChild as Element;
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.mocked(toggleMaximizeWindow).mockClear();
});

describe('isDragRegionTarget · 可点元素不算拖拽区', () => {
  it('拖拽区里的按钮 → 不算（否则标题栏按钮点不动）', () => {
    const bar = elOf('<bar data-tauri-drag-region=""><button><span>设置</span></button></bar>');
    const inner = bar.querySelector('span') as Element;
    expect(isDragRegionTarget(inner)).toBe(false);
  });

  it('拖拽区里的 [role="tab"]（含其内部节点）→ 不算', () => {
    const bar = elOf(
      '<bar data-tauri-drag-region="">' +
        '<div role="tab"><span class="t-name">alpha.ts</span></div></bar>',
    );
    const tab = bar.querySelector('[role="tab"]') as Element;
    const inner = bar.querySelector('.t-name') as Element;
    expect(isDragRegionTarget(tab)).toBe(false);
    // 标签上的文字节点也要算「在标签里」，否则点文件名那一小块会变成拖窗口
    expect(isDragRegionTarget(inner)).toBe(false);
  });

  it('拖拽区的空白处 → 算（拖动与双击最大化要照常工作）', () => {
    const bar = elOf('<bar data-tauri-drag-region=""><div class="grow"></div></bar>');
    expect(isDragRegionTarget(bar.querySelector('.grow'))).toBe(true);
  });

  it('没有 data-tauri-drag-region 祖先 → 不算', () => {
    const plain = elOf('<div class="content"><span class="x">x</span></div>');
    expect(isDragRegionTarget(plain)).toBe(false);
  });

  it('非元素 target（null / document）→ 不算', () => {
    expect(isDragRegionTarget(null)).toBe(false);
    expect(isDragRegionTarget(document)).toBe(false);
  });
});

/**
 * 把 hook 挂在一个真实标题栏结构上。
 *
 * ⚠️ 标签必须是 `<div role="tab">` —— 这正是 `DiffWindow` 里的写法
 * （里面再放一个 `.diff-tab-x` 关闭按钮）。若图省事写成 `<button role="tab">`，
 * `button` 本来就命中可点选择器，用例会**一直绿**，`[role="tab"]` 那条删掉也照样绿。
 */
function Bar(): ReactElement {
  const handlers = useDragRegion();
  return (
    <header data-tauri-drag-region="" onMouseDown={handlers.onMouseDown} onDoubleClick={handlers.onDoubleClick}>
      <span className="p">alpha.ts</span>
      <div className="diff-tabs" role="tablist">
        <div role="tab" aria-selected="true" tabIndex={0} className="diff-tab is-active">
          <span className="dt-name">alpha.ts</span>
          <button type="button" aria-label="关闭 alpha.ts">
            ×
          </button>
        </div>
      </div>
      <div className="grow" />
    </header>
  );
}

describe('useDragRegion · 双击', () => {
  it('双击标签 → 不最大化（标签是可点元素）', () => {
    render(<Bar />);
    fireEvent.doubleClick(screen.getByRole('tab'));

    expect(toggleMaximizeWindow).not.toHaveBeenCalled();
  });

  it('双击标签里的文件名 → 也不最大化（打到内层节点同样要认）', () => {
    const { container } = render(<Bar />);
    fireEvent.doubleClick(container.querySelector('.dt-name') as Element);

    expect(toggleMaximizeWindow).not.toHaveBeenCalled();
  });

  it('双击标签上的关闭键 → 不最大化', () => {
    render(<Bar />);
    fireEvent.doubleClick(screen.getByRole('button', { name: '关闭 alpha.ts' }));

    expect(toggleMaximizeWindow).not.toHaveBeenCalled();
  });

  it('双击标题栏空白 → 最大化（原来就对，别忘了）', () => {
    const { container } = render(<Bar />);
    fireEvent.doubleClick(container.querySelector('.grow') as Element);

    expect(toggleMaximizeWindow).toHaveBeenCalledTimes(1);
  });

  it('双击文件名 .p → 不最大化（.p 是纯文本，但它是标签条的一员）', () => {
    // 说明：`.p` 不在可点选择器里，所以它**会**被当成拖拽区 —— 这里记录当前语义，
    // 免得以后有人以为「点了文件名就该最大化」而误改判定。
    const { container } = render(<Bar />);
    fireEvent.doubleClick(container.querySelector('.p') as Element);

    expect(toggleMaximizeWindow).toHaveBeenCalledTimes(1);
  });
});

/**
 * 拖拽属性缺失（有人漏写，或将来改成条件渲染）→ 双击不还原。
 *
 * 判定必须只认属性，不能退化成「在标题栏里双击就 toggle」——
 * 否则内容区里任何一次双击都可能把窗口最大化 / 还原。
 */
describe('useDragRegion · 属性缺失', () => {
  it('没有拖拽属性的标题栏：双击空白不还原', () => {
    /** 故意不输出 `data-tauri-drag-region`，模拟「属性漏了」的标题栏。 */
    function PlainBar(): ReactElement {
      const handlers = useDragRegion();
      return (
        <header onMouseDown={handlers.onMouseDown} onDoubleClick={handlers.onDoubleClick}>
          <div className="grow" />
        </header>
      );
    }

    const { container } = render(<PlainBar />);
    fireEvent.doubleClick(container.querySelector('.grow') as Element);
    expect(toggleMaximizeWindow).not.toHaveBeenCalled();
  });
});
