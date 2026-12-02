// @vitest-environment jsdom
/**
 * 区域标注层快捷键 · 平台差异（M18）。
 *
 * 回归点：`Shift+R` 的过滤条件只排除了 Ctrl / Alt，没排除 `metaKey` ——
 * mac 上 ⌘⇧R 会连带把区域框弹出来（而 ⌘⇧R 在其它工具里是「强制刷新 / 重命名」一类
 * 常用组合，撞上就是「莫名其妙满屏框线」）。判定抽成纯函数 `isRegionToggleKey` 后：
 * 1. 纯函数口径：`⇧R` 命中，`⌘⇧R` / `⌃⇧R` / `⌥⇧R` 一律不命中；
 * 2. 接线：⌘⇧R 不会被 `preventDefault`（不吞掉系统 / 其它控件的默认行为），
 *    而 ⇧R 会。
 *
 * 该层只在开发构建里渲染（`import.meta.env.DEV`），但监听器是**无条件注册**的，
 * 所以这里能直接验到生产 / 开发两种构建下的键盘行为。
 */
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../store', () => ({
  useAppStore: (selector: (state: { view: string }) => unknown) => selector({ view: 'changes' }),
}));

import { RegionLayer, isRegionToggleKey } from '../RegionLayer';

/** 一个按键事件的形状（只列判定用得到的字段）。 */
function key(overrides: Partial<Parameters<typeof isRegionToggleKey>[0]> & { key: string }) {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

/** 派发一次 `keydown`，返回事件本体（用于断言 `defaultPrevented`）。 */
function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

describe('isRegionToggleKey · Shift+R', () => {
  it('⇧R 命中', () => {
    expect(isRegionToggleKey(key({ key: 'r', shiftKey: true }))).toBe(true);
    expect(isRegionToggleKey(key({ key: 'R', shiftKey: true }))).toBe(true);
  });

  it('mac 的 ⌘⇧R 不命中（本轮修复的核心）', () => {
    expect(isRegionToggleKey(key({ key: 'r', shiftKey: true, metaKey: true }))).toBe(false);
  });

  it('⌃⇧R / ⌥⇧R / 无 Shift 都不命中', () => {
    expect(isRegionToggleKey(key({ key: 'r', shiftKey: true, ctrlKey: true }))).toBe(false);
    expect(isRegionToggleKey(key({ key: 'r', shiftKey: true, altKey: true }))).toBe(false);
    expect(isRegionToggleKey(key({ key: 'r' }))).toBe(false);
  });
});

describe('RegionLayer · 接线', () => {
  it('⌘⇧R 不触发、也不 preventDefault', () => {
    render(<RegionLayer />);
    const event = press({ key: 'r', shiftKey: true, metaKey: true });

    expect(event.defaultPrevented).toBe(false);
  });

  it('⇧R 仍然照旧触发（开发构建里的调试开关）', () => {
    render(<RegionLayer />);
    const event = press({ key: 'r', shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
  });
});
