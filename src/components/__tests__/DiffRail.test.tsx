// @vitest-environment jsdom
/**
 * 右侧差异轨道（v0.3.14）。
 *
 * jsdom 不跑 CSS、也没有布局：这里只钉「接线」——
 * 1. 轨道确实和 `.sbs` 同处一个 `.sbs-wrap`（不是浮在别处）；
 * 2. 首帧量不到高度（clientHeight 0）时**不渲染标记**，但不能崩、结构要完整；
 * 3. 量到高度后：标记数 = 段数，`top / height` 是按行号比例算出来的；
 * 4. 覆盖过半的文件挂 `is-dense`（整份新增不能画成实心柱）；
 * 5. 点标记 → `onPickRun(段号)`，父组件据此同步工具条游标。
 *
 * v0.3.17 补的四条（都是「一改就坏、但只有真机才看得出来」的手势）：
 * 6. 轨道空白处**按下即定位**、按住可连续擦洗、抬起就停（`pointerdown` / `pointermove`）；
 * 7. 滚轮落在轨道上要**手动转发**给 `.sbs`（绝对定位的兄弟节点，滚轮不会自己冒泡进去）；
 * 8. 滑块不参与命中（事件落在 `.dm-thumb` 上按空白处理，真的点不到滑块靠 CSS 的
 *    `pointer-events: none`，由 `diffRail.css.test.ts` 守）；
 * 9. 内容重算（忽略空白 / 全文件开关）后标记**跟着重算**，不留上一份的残影。
 *
 * 几何换算本身在 `lib/diffRail.test.ts`，这里不重算。
 *
 * v0.3.17（轨道收口）补的三条 —— 标记从「行号比例」改成「真像素」之后才成立的事：
 * 10. 折行（长行 54px、短行 18px）时标记按真实像素落位，不是按行号比例；
 * 11. 滚动容器尺寸变化（`ResizeObserver` 回调）会重新测量、标记跟着挪；
 * 12. `rows` 换了一份（忽略空白 / 全文件重算）也重新测量；卸载时 `disconnect` 被调用。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DiffColumns } from '../DiffColumns';
import type { DiffPayload } from '../../lib/types';
import { FakeResizeObserver } from '../../test/resizeObserverMock';

/** 三处改动、中间隔 same：1 处修改 + 1 处新增 + 1 处删除。 */
const SAMPLE = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,4 @@',
  ' line one',
  '-old line',
  '+new line',
  ' line two',
  '+added line',
  ' line three',
  '-gone line',
  ' line four',
].join('\n');

/**
 * 只有一处改动的 diff（1 个 hunk + 一条删除 + 一条新增 = 1 段）。
 * 用来模拟「忽略空白 / 全文件」重算回来换了一份内容。
 */
const ONE_RUN = ['@@ -1,1 +1,1 @@', '-old only', '+new only'].join('\n');

function payload(over: Partial<DiffPayload> = {}): DiffPayload {
  return {
    label: 'diff',
    tabId: 'tab-1',
    path: 'src/a.ts',
    status: 'M',
    source: 'worktreeUnstaged',
    contextLabel: '工作区 · 未暂存',
    diffText: SAMPLE,
    binary: false,
    byteSize: 180,
    lineCount: 8,
    truncated: false,
    oldLabel: 'a/src/a.ts',
    newLabel: 'b/src/a.ts',
    ignoreWs: false,
    fullContext: true,
    ...over,
  };
}

/* jsdom 没有布局：给所有元素一个固定高度，让轨道能算出标记几何 */
const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 200,
  });
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get: () => 1000,
  });
});

afterAll(() => {
  if (clientHeightDescriptor === undefined) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)['clientHeight'];
  } else {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeightDescriptor);
  }
  if (scrollHeightDescriptor === undefined) {
    delete (Element.prototype as unknown as Record<string, unknown>)['scrollHeight'];
  } else {
    Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeightDescriptor);
  }
});

function rail(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>('.dm');
  if (element === null) {
    throw new Error('没有渲染出 .dm 轨道');
  }
  return element;
}

/** `.sbs` 滚动容器（轨道所有滚动行为的落点）。 */
function scrollerOf(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>('.sbs');
  if (element === null) {
    throw new Error('没有渲染出 .sbs 滚动区');
  }
  return element;
}

/**
 * 造一个固定的 `DOMRect`。
 *
 * jsdom 不做布局，所有 `getBoundingClientRect()` 都是 0；轨道要算「点哪儿到哪儿」
 * 就必须给它一个假的矩形（照 `FloatingMenu.anchorOffset` / `DiffWindow` 里既有的骨架）。
 */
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

/**
 * 派发一个合成 pointer 事件。
 *
 * 不用 `fireEvent.pointerDown`：jsdom 对 `PointerEvent` 的支持随版本摇摆，
 * 而轨道只读 `clientY` + `target`，用 `MouseEvent` 换 type 最稳。
 */
function pointer(type: 'pointerdown' | 'pointermove' | 'pointerup', clientY: number): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 9, clientY });
}

/**
 * 装上 `src/test/resizeObserverMock.ts` 的假观察者（v0.3.17 轨道收口）。
 *
 * jsdom 没有 `ResizeObserver`，`DiffRail` 会走 window resize 那条兜底 ——
 * 兜底路径测不到「观察者一叫就重算」。`FakeResizeObserver.fire()` 手动派一次回调
 * （组件不读 entries，回调里只是重新量一次）。
 */
function installResizeObserver(): void {
  FakeResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
}

function uninstallResizeObserver(): void {
  vi.unstubAllGlobals();
  FakeResizeObserver.reset();
}

/**
 * 折行桩：把 `.sbs-row` 的行高做成「前 3 行 54px（长行折成 3 行）、其余 18px」。
 *
 * 与 `lib/diffRail.test.ts` 里「前 3 行都是折行」那条同形 —— 只有折行时行高不等，
 * 「按行号比例」与「按真像素」才会给出**不同**的答案，这条桩才能分辨实现。
 */
function stubWrappedRows(): ReturnType<typeof vi.spyOn> {
  return vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const siblings = this.parentElement === null ? [] : [...this.parentElement.children];
      const index = siblings.indexOf(this);
      if (this.classList.contains('sbs-row') && index >= 0) {
        const wrapped = index < 3;
        const top = wrapped ? index * 54 : 162 + (index - 3) * 18;
        return domRect(0, top, 600, wrapped ? 54 : 18);
      }
      // 其余元素（`.sbs` / `.dm` / …）给一个原点矩形：测量只用到 `.sbs` 的 top
      return domRect(0, 0, 0, 0);
    });
}

describe('DiffRail · 结构', () => {
  it('轨道与滚动区同处 `.sbs-wrap`，且轨道在滚动区之后（覆盖在通道上）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const wrap = container.querySelector('.sbs-wrap');
    expect(wrap).not.toBeNull();
    const scroller = wrap?.querySelector('.sbs');
    const map = wrap?.querySelector('.dm');
    expect(scroller).not.toBeNull();
    expect(map).not.toBeNull();
    // 轨道不能塞进滚动区：放进去会跟着内容滚走
    expect(scroller?.contains(map ?? null)).toBe(false);
  });

  it('量不到高度（真的没有布局）时不渲染标记，也不抛错', () => {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 0,
    });
    const { container } = render(<DiffColumns payload={payload()} />);
    expect(container.querySelector('.dm')).not.toBeNull();
    expect(container.querySelectorAll('.dm-mark')).toHaveLength(0);
    // 复位，后面的用例要量得到高度
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 200,
    });
  });

  it('二进制 / 超大文件分支不渲染轨道（那里没有行可标）', () => {
    const binary = render(<DiffColumns payload={payload({ binary: true, diffText: null })} />);
    expect(binary.container.querySelector('.dm')).toBeNull();
    const truncated = render(
      <DiffColumns payload={payload({ truncated: true, diffText: null, lineCount: 99999 })} />,
    );
    expect(truncated.container.querySelector('.dm')).toBeNull();
  });

  it('轨道对键盘不可见：`aria-hidden` 且不可聚焦（键盘走工具条的上一个 / 下一个差异）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const dm = rail(container);
    expect(dm.getAttribute('aria-hidden')).toBe('true');
    // 不许变成 Tab 落点：轨道只有指针手势，键盘用户已经有工具条那两颗按钮
    expect(dm.hasAttribute('tabindex')).toBe(false);
    expect(dm.querySelector('[tabindex]')).toBeNull();
  });
});

describe('DiffRail · 标记几何', () => {
  it('一颗标记 = 一段连续改动，top / height 按行号比例换算', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
    const rows = container.querySelectorAll('.sbs-row').length;
    expect(marks).toHaveLength(3);

    // 第 1 段 = 下标 2 的那条修改行（hunk 头 / same 行不算），段长 1；轨道高 200
    const first = marks[0];
    expect(rows).toBe(8);
    expect(Number.parseFloat(first?.style.top ?? '')).toBeCloseTo((2 / rows) * 200, 1);
    expect(Number.parseFloat(first?.style.height ?? '')).toBeCloseTo((1 / rows) * 200, 1);
  });

  it('纯增 / 纯删 / 修改各用自己的颜色档', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const classes = [...container.querySelectorAll('.dm-mark')].map((mark) => mark.className);
    expect(classes.some((name) => name.includes('is-mod'))).toBe(true);
    expect(classes.some((name) => name.includes('is-add'))).toBe(true);
    expect(classes.some((name) => name.includes('is-del'))).toBe(true);
  });

  it('覆盖过半（整份新增）→ 轨道挂 is-dense，标记被压淡', () => {
    const allAdd = ['@@ -0,0 +1,4 @@', '+a', '+b', '+c', '+d'].join('\n');
    const { container } = render(
      <DiffColumns payload={payload({ status: 'A', diffText: allAdd, lineCount: 4 })} />,
    );
    expect(rail(container).className).toContain('is-dense');
  });

  it('普通文件不挂 is-dense', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    expect(rail(container).className).not.toContain('is-dense');
  });
});

describe('DiffRail · 真像素标记（v0.3.17 轨道收口）', () => {
  it('长行折行后标记按真实像素落位；滚动容器尺寸变了就重算', () => {
    installResizeObserver();
    const rect = stubWrappedRows();
    try {
      const { container } = render(<DiffColumns payload={payload()} />);
      const scroller = scrollerOf(container);
      const topOfMark = (): number => {
        const mark = container.querySelector<HTMLElement>('.dm-mark');
        if (mark === null) {
          throw new Error('没有渲染出 .dm-mark');
        }
        return Number.parseFloat(mark.style.top);
      };

      // 第 1 段 = 下标 2 的修改行。折行桩里它的上沿是 2×54 = 108；
      // 内容总高取 beforeAll 的 1000 → 108/1000 × 200 = 21.6
      expect(topOfMark()).toBeCloseTo((108 / 1000) * 200, 1);
      // 行号比例会给 2/8 × 200 = 50 —— 旧实现就是它，两者差 28px
      expect(topOfMark()).not.toBeCloseTo((2 / 8) * 200, 1);

      // 内容总高变成「真折行之后的高度」252 → 同一个像素位置换成 85.7
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 252 });
      act(() => {
        const observer = FakeResizeObserver.last;
        if (observer === undefined) {
          throw new Error('DiffRail 没有创建 ResizeObserver');
        }
        observer.fire();
      });
      expect(topOfMark()).toBeCloseTo((108 / 252) * 200, 1);
    } finally {
      rect.mockRestore();
      uninstallResizeObserver();
    }
  });

  it('rows 换了一份（忽略空白 / 全文件）后重新测量', () => {
    installResizeObserver();
    const rect = stubWrappedRows();
    try {
      const { container, rerender } = render(<DiffColumns payload={payload()} />);
      expect(container.querySelectorAll('.dm-mark')).toHaveLength(3);

      rerender(<DiffColumns payload={payload({ diffText: ONE_RUN, lineCount: 2 })} />);
      const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
      expect(marks).toHaveLength(1);
      // 新内容是「hunk 头 + 一条删除 + 一条新增」：段从下标 1 起，折行桩里上沿 54
      expect(Number.parseFloat((marks[0] as HTMLElement).style.top)).toBeCloseTo((54 / 1000) * 200, 1);
      // 行号比例会给 1/3 × 200 = 66.7（旧实现）
      expect(Number.parseFloat((marks[0] as HTMLElement).style.top)).not.toBeCloseTo(
        (1 / 3) * 200,
        1,
      );
    } finally {
      rect.mockRestore();
      uninstallResizeObserver();
    }
  });

  it('盯着轨道与滚动容器两个尺寸源，卸载时断开（不留观察者）', () => {
    installResizeObserver();
    try {
      const { container, unmount } = render(<DiffColumns payload={payload()} />);
      const observer = FakeResizeObserver.last;
      expect(observer, 'DiffRail 没有创建 ResizeObserver').toBeDefined();
      // 轨道高变了要换比例尺；滚动容器宽度变了会改变折行 → 两者都得盯
      expect(observer?.observed).toEqual([rail(container), scrollerOf(container)]);

      expect(observer?.disconnected).toBe(false);
      unmount();
      expect(observer?.disconnected, '卸载时没有 disconnect，观察者会一直留在内存里').toBe(true);
    } finally {
      uninstallResizeObserver();
    }
  });

  it('量不到像素时整份退回行号比例（jsdom 的默认路径，不是崩）', () => {
    // 这条不装任何桩：所有 rect 都是 0 → `readRailMetrics` 返回 null → 走 `layoutClusters`
    const { container } = render(<DiffColumns payload={payload()} />);
    const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
    expect(marks).toHaveLength(3);
    expect(Number.parseFloat((marks[0] as HTMLElement).style.top)).toBeCloseTo((2 / 8) * 200, 1);
    expect(Number.parseFloat((marks[0] as HTMLElement).style.height)).toBeCloseTo((1 / 8) * 200, 1);
  });

  it('内容高扣掉 `.sbs` 的上下内边距：有 padding 与无 padding 同一行落在同一位置', () => {
    /*
     * `.sbs { padding-bottom: 14px }` 被算进了 `scrollHeight`。若拿它当内容总高，
     * 所有标记会被整体压缩约 0.5%，而「改到文件尾」那段的下沿还会多算这 14px。
     * 这里用两条等价场景钉住归一化：内容一样（同一行的上沿都是 108），
     * 只是其中一条的 `scrollHeight` 多出那 14px 的内边距。
     */
    const markTopWith = (paddingBottom: string, scrollHeightPx: number): number => {
      installResizeObserver();
      const rect = stubWrappedRows();
      try {
        const { container, unmount } = render(<DiffColumns payload={payload()} />);
        const scroller = scrollerOf(container);
        // jsdom 的 getComputedStyle 会把行内样式读回来，所以直接写行内 padding
        scroller.style.paddingBottom = paddingBottom;
        Object.defineProperty(scroller, 'scrollHeight', {
          configurable: true,
          get: () => scrollHeightPx,
        });
        // 改完尺寸再量一次（组件只在这几个时机重算）
        act(() => {
          const observer = FakeResizeObserver.last;
          if (observer === undefined) {
            throw new Error('DiffRail 没有创建 ResizeObserver');
          }
          observer.fire();
        });
        const mark = container.querySelector<HTMLElement>('.dm-mark');
        if (mark === null) {
          throw new Error('没有渲染出 .dm-mark');
        }
        const top = Number.parseFloat(mark.style.top);
        unmount();
        return top;
      } finally {
        rect.mockRestore();
        uninstallResizeObserver();
      }
    };

    const plain = markTopWith('0px', 252);
    // 内容一样，只是滚到底多留 14px 的呼吸位
    const padded = markTopWith('14px', 266);
    expect(plain).toBeCloseTo((108 / 252) * 200, 1);
    expect(padded, 'padding 被算进内容高，标记就会整体偏上').toBeCloseTo(plain, 5);
  });

  /**
   * QA P5：按到轨道最底 → **滚到内容底**，且视口带下沿正好贴轨道底。
   *
   * 这是「轨道只有一种刻度」的正面断言。`.sbs` 的 `scrollHeight` 里含 14px 呼吸内边距，
   * 而标记用的是**扣掉 padding 的内容高** —— 旧实现拿 `scrollHeight` 换算点击位置，
   * 按到底会多滚 14px（滚进那段空白），轨道中段也跟着系统性偏 ~14px。
   * 这里用「有 padding」的场景钉住：按到底应停在 `内容高 - 视口高`，而不是
   * `scrollHeight - 视口高`。
   */
  it('按到轨道最底 → 停在内容底（不是多出来的那截 padding 底）', () => {
    installResizeObserver();
    const rect = stubWrappedRows();
    try {
      const { container } = render(<DiffColumns payload={payload()} />);
      const scroller = scrollerOf(container);
      // 内容 252 + 14px 呼吸内边距 = 266
      scroller.style.paddingBottom = '14px';
      Object.defineProperty(scroller, 'scrollHeight', {
        configurable: true,
        get: () => 266,
      });
      act(() => {
        const observer = FakeResizeObserver.last;
        if (observer === undefined) {
          throw new Error('DiffRail 没有创建 ResizeObserver');
        }
        observer.fire();
      });

      const dm = rail(container);
      vi.spyOn(dm, 'getBoundingClientRect').mockReturnValue(domRect(0, 0, 18, 200));
      fireEvent(dm, pointer('pointerdown', 200));

      // 内容底 = 266 - 14；视口 200 → 52（旧实现会给 66）
      expect(scroller.scrollTop).toBe(52);
      // 视口带的下沿贴住轨道底，不会因为刻度不同而差一截
      const band = container.querySelector<HTMLElement>('.dm-band');
      const top = Number.parseFloat(/translateY\(([-\d.]+)px\)/.exec(band?.style.transform ?? '')?.[1] ?? 'NaN');
      const height = Number.parseFloat(band?.style.height ?? '');
      expect(top + height).toBeCloseTo(200, 1);
    } finally {
      rect.mockRestore();
      uninstallResizeObserver();
    }
  });

  /**
   * QA P5 的另一半：**改到文件尾**的那一段，下沿必须正好落在轨道底。
   *
   * 判据敏感点：`rowTopOf(末行+1)` 返回内容高，所以下沿 = `contentHeight / contentHeight
   * × 轨道高`。有 padding 与没 padding 必须给出同一个答案（padding 若被算进内容高，
   * 这一段就会整体缩短）。
   */
  it('改到文件尾的那一段：下沿 = 轨道底（有 / 无 padding 都一样）', () => {
    const allAdd = ['@@ -0,0 +1,4 @@', '+a', '+b', '+c', '+d'].join('\n');
    const lastMarkBottomWith = (paddingBottom: string, scrollHeightPx: number): number => {
      installResizeObserver();
      const rect = stubWrappedRows();
      try {
        const { container, unmount } = render(
          <DiffColumns payload={payload({ status: 'A', diffText: allAdd, lineCount: 4 })} />,
        );
        const scroller = scrollerOf(container);
        scroller.style.paddingBottom = paddingBottom;
        Object.defineProperty(scroller, 'scrollHeight', {
          configurable: true,
          get: () => scrollHeightPx,
        });
        act(() => {
          const observer = FakeResizeObserver.last;
          if (observer === undefined) {
            throw new Error('DiffRail 没有创建 ResizeObserver');
          }
          observer.fire();
        });
        const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
        const last = marks[marks.length - 1];
        if (last === undefined) {
          throw new Error('没有渲染出 .dm-mark');
        }
        const bottom = Number.parseFloat(last.style.top) + Number.parseFloat(last.style.height);
        unmount();
        return bottom;
      } finally {
        rect.mockRestore();
        uninstallResizeObserver();
      }
    };

    expect(lastMarkBottomWith('0px', 252)).toBeCloseTo(200, 1);
    expect(lastMarkBottomWith('14px', 266), '最后一段的下沿必须贴住轨道底').toBeCloseTo(200, 1);
  });
});

describe('DiffRail · 交互', () => {
  it('点标记 → onPickRun 收到该段的段号（不是簇号）', () => {
    const onPickRun = vi.fn();
    const { container } = render(<DiffColumns payload={payload()} onPickRun={onPickRun} />);
    const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
    fireEvent.click(marks[2] as HTMLElement);
    expect(onPickRun).toHaveBeenCalledTimes(1);
    expect(onPickRun).toHaveBeenCalledWith(2);
  });

  it('不传 onPickRun 时点标记不抛错（浮层里的降级路径）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    expect(() => {
      fireEvent.click(container.querySelector('.dm-mark') as HTMLElement);
    }).not.toThrow();
  });

  it('在标记上按下也走「跳段」：不只是 click（部分平台会抑制兼容的 mouse 事件）', () => {
    const onPickRun = vi.fn();
    const { container } = render(<DiffColumns payload={payload()} onPickRun={onPickRun} />);
    const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
    fireEvent(marks[1] as HTMLElement, pointer('pointerdown', 10));
    expect(onPickRun).toHaveBeenCalledWith(1);
    // 命中标记时不该顺手把滚动位置按点击比例擦洗掉
    expect(scrollerOf(container).scrollTop).toBe(0);
  });

  it('轨道空白处：按下即按比例定位，按住移动连续擦洗，抬起后不再跟随', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const dm = rail(container);
    const scroller = scrollerOf(container);
    // jsdom 没有布局：轨道给 200px 高，`.sbs` 的 clientHeight / scrollHeight 由 beforeAll 固定
    vi.spyOn(dm, 'getBoundingClientRect').mockReturnValue(domRect(0, 0, 18, 200));

    fireEvent(dm, pointer('pointerdown', 100));
    // 轨道中点 → 内容中点减半屏（与 lib 的 scrollTopForRatio 同一口径）
    expect(scroller.scrollTop).toBe(400);

    fireEvent(dm, pointer('pointermove', 50));
    expect(scroller.scrollTop).toBe(150);

    fireEvent(dm, pointer('pointerup', 50));
    fireEvent(dm, pointer('pointermove', 190));
    expect(scroller.scrollTop).toBe(150);
  });

  it('滑块不吃指针：按在滑块上等同于按在轨道空白处（CSS `pointer-events: none` 的代码侧表现）', () => {
    /*
     * 「真的点不到滑块」是 CSS 的事（jsdom 不跑样式），由 `diffRail.css.test.ts` 守着。
     * 这里守另一半：即使事件落在滑块上，轨道也把它当空白处按比例定位，
     * 不会误判成「命中了某颗标记」。
     */
    const onPickRun = vi.fn();
    const { container } = render(<DiffColumns payload={payload()} onPickRun={onPickRun} />);
    const dm = rail(container);
    const thumb = container.querySelector<HTMLElement>('.dm-thumb');
    expect(thumb).not.toBeNull();
    vi.spyOn(dm, 'getBoundingClientRect').mockReturnValue(domRect(0, 0, 18, 200));

    fireEvent(thumb as HTMLElement, pointer('pointerdown', 100));
    expect(onPickRun).not.toHaveBeenCalled();
    expect(scrollerOf(container).scrollTop).toBe(400);
  });

  it('滚轮落在轨道上时手动转发给 `.sbs`（轨道是兄弟节点，滚轮不会自己冒泡进去）', () => {
    const { container } = render(<DiffColumns payload={payload()} />);
    const scroller = scrollerOf(container);
    scroller.scrollTop = 40;
    const notPrevented = fireEvent.wheel(rail(container), { deltaY: 120 });
    expect(scroller.scrollTop).toBe(160);
    // 转发时要 preventDefault，否则外层（窗口 / 页面）会跟着滚一屏
    expect(notPrevented).toBe(false);
  });

  it('内容重算后标记跟着重算，不留上一份的残影', () => {
    const { container, rerender } = render(<DiffColumns payload={payload()} />);
    expect(container.querySelectorAll('.dm-mark')).toHaveLength(3);

    // 模拟「忽略空白 / 全文件」重算回来的新 payload：只剩一处改动
    rerender(<DiffColumns payload={payload({ diffText: ONE_RUN, lineCount: 2 })} />);
    expect(container.querySelectorAll('.dm-mark')).toHaveLength(1);

    // 再切回去：标记数必须回来（不是删掉就算，得按新段重画）
    rerender(<DiffColumns payload={payload()} />);
    expect(container.querySelectorAll('.dm-mark')).toHaveLength(3);
  });

  it('整份新增：一颗标记从 hunk 头下面铺到文件尾，不重叠也不错位', () => {
    const allAdd = ['@@ -0,0 +1,4 @@', '+a', '+b', '+c', '+d'].join('\n');
    const { container } = render(
      <DiffColumns payload={payload({ status: 'A', diffText: allAdd, lineCount: 4 })} />,
    );
    const marks = [...container.querySelectorAll<HTMLElement>('.dm-mark')];
    expect(marks).toHaveLength(1);
    // 5 行（1 个 hunk 头 + 4 条新增）/ 200px：段从第 2 行起，占 4 行
    expect(Number.parseFloat((marks[0] as HTMLElement).style.top)).toBeCloseTo(40, 1);
    expect(Number.parseFloat((marks[0] as HTMLElement).style.height)).toBeCloseTo(160, 1);
  });
});
