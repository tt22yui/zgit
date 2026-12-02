/**
 * `ResizeObserver` 的测试替身（jsdom 既没有布局也没有它）。
 *
 * 只做三件事：记录被观察的元素、能被手动 `fire()` 触发、记录有没有 `disconnect()`。
 * 「表头与行体到底对不对得上」由 `src/histAlign.css.test.ts` 的 CSS 契约 +
 * `useListWidth` 的写入时机共同兜住，这里不假装能测量真实布局。
 */
export class FakeResizeObserver implements ResizeObserver {
  /** 全部实例（按创建顺序），用例之间用 `reset()` 清空 */
  static readonly instances: FakeResizeObserver[] = [];
  /** 被 `observe()` 过的元素 */
  readonly observed: Element[] = [];
  /** 是否调过 `disconnect()` */
  disconnected = false;
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  unobserve(target: Element): void {
    const index = this.observed.indexOf(target);
    if (index >= 0) {
      this.observed.splice(index, 1);
    }
  }

  disconnect(): void {
    this.disconnected = true;
  }

  /** 手动派一次回调（模拟尺寸变化） */
  fire(): void {
    this.callback([], this);
  }

  /** 最近创建的那个实例 */
  static get last(): FakeResizeObserver | undefined {
    return FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1];
  }

  static reset(): void {
    FakeResizeObserver.instances.length = 0;
  }
}

/**
 * 造一个可以任意指定 `clientWidth` 的元素。
 *
 * jsdom 的 `clientWidth` 恒为 0，直接读没有意义；用 `Object.defineProperty`
 * 装一个可变的取值器，就能模拟「面板宽度 / 滚动条出现」这类变化。
 *
 * @param width 初始宽度
 */
export function makeMeasurable(width: number): { el: HTMLDivElement; set: (next: number) => void } {
  const el = document.createElement('div');
  let current = width;
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    get: () => current,
  });
  return {
    el,
    set: (next: number): void => {
      current = next;
    },
  };
}
