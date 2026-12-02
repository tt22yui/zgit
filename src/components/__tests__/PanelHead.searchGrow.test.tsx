// @vitest-environment jsdom
/**
 * 搜索框聚焦变宽（v0.3.17 · 计划第 1 条 · C8 试点，只做工具行 `.search` 这一处）。
 *
 * jsdom 不跑 CSS、没有布局，所以这里**只钉状态接线**：
 * 1. 聚焦 → `.search` 拿到 `is-grow`；失焦 → 去掉；
 * 2. **有内容时失焦也回弹**（这条是 C8 的硬口径：宽度不能随内容走）；
 * 3. 预留槽 `.search-grow` 始终存在且不随焦点变化 —— 它就是「不推挤邻居」的机制本身；
 * 4. 过渡与 `prefers-reduced-motion` 在 CSS 里，见 `src/searchGrow.css.test.ts`。
 *
 * 「右侧控件 rect 聚焦前后不变」「13px 的放宽看不看得出来」只能真机验，见报告。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { PanelHead } from '../PanelHead';
import { cloneDefaults } from '../../lib/prefs';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** 一处渲染后的三个节点。 */
function nodes(container: HTMLElement): {
  grow: HTMLElement;
  search: HTMLElement;
  input: HTMLInputElement;
} {
  const grow = container.querySelector('.search-grow') as HTMLElement | null;
  const search = container.querySelector('.search') as HTMLElement | null;
  const input = container.querySelector('#searchInput') as HTMLInputElement | null;
  if (grow === null || search === null || input === null) {
    throw new Error('搜索框结构不完整：缺少 .search-grow / .search / #searchInput');
  }
  return { grow, search, input };
}

beforeEach(async () => {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    view: 'history',
    q: '',
    menu: null,
  });
  installMockGit({});
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
});

describe('搜索框变宽 · 状态接线', () => {
  it('初始不加类；聚焦加 `is-grow`，失焦去掉', () => {
    const { container } = render(<PanelHead />);
    const { search, input } = nodes(container);
    expect(search.className).toBe('search');

    fireEvent.focus(input);
    expect(search.className).toContain('is-grow');

    fireEvent.blur(input);
    expect(search.className).toBe('search');
  });

  it('有内容时失焦同样回弹（宽度不随内容走）', () => {
    const { container } = render(<PanelHead />);
    const { search, input } = nodes(container);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '一个相当长的搜索词' } });
    expect(search.className).toContain('is-grow');
    expect(useAppStore.getState().q).toBe('一个相当长的搜索词');

    fireEvent.blur(input);
    // 关键：内容还在，宽度照样回到基宽
    expect(search.className).toBe('search');
    expect(input.value).toBe('一个相当长的搜索词');
  });

  it('预留槽始终在、且不受焦点影响（它就是「不推挤邻居」的那层）', () => {
    const { container } = render(<PanelHead />);
    const { grow, input } = nodes(container);
    expect(grow.className).toBe('search-grow');

    fireEvent.focus(input);
    // 槽的 class 不变：宽度变化只发生在内层，父级 flex 行看不到差异
    expect(grow.className).toBe('search-grow');
    expect(grow.querySelectorAll('.search')).toHaveLength(1);
  });

  it('聚焦态不改变输入框自身属性（不改 readonly / 不换 id，避免打断输入）', () => {
    const { container } = render(<PanelHead />);
    const { input } = nodes(container);
    const before = { id: input.id, type: input.type, maxLength: input.maxLength };
    fireEvent.focus(input);
    expect({ id: input.id, type: input.type, maxLength: input.maxLength }).toEqual(before);
  });
});
