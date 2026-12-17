// @vitest-environment jsdom
/**
 * 搜索框「清空」按钮（v1.4）。
 *
 * 钉四件事，每条都对应一个真会坏的点：
 * 1. **空串不渲染**（不是渲染完再隐藏）：空串时多一个可聚焦、却点了没反应的按钮，
 *    Tab 序列上白占一站，读屏也会念一句空话；
 * 2. 有输入就出现，可访问名是「清空搜索」（图标按钮唯一的名字来源，去掉 `tipIcon`
 *    这条就红）；
 * 3. 点击 = `q` 回空串 + 输入框清空 + 按钮自己卸载 + 焦点回到输入框（键盘路径下
 *    按钮被卸载，不主动交还焦点的话焦点会掉到 body）；
 * 4. **按下不把焦点抢走**（`onMouseDown` 里 `preventDefault`）—— 否则输入框先失焦
 *    回弹（223 → 210px）再被 `focus()` 长回去，搜索框会抖一下。
 *
 * 「清空后的列表 / 加载行为与手动删光一致」不在这里验：动作本身就是 `setQuery('')`，
 * 和逐字删到空走的是同一个 store 入口（`store.ts` 的同一条防抖），这里只顺带确认
 * 它确实还会再去拉一次 `get_log`（debounce 300ms 之后）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { PanelHead } from '../PanelHead';
import { cloneDefaults } from '../../lib/prefs';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** 当前用例的假后端（断言 IPC 用）。 */
let mock: MockGit;

/** 空搜索框的初始状态（与 `PanelHead.test.tsx` 同一份口径）。 */
function reset(): void {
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
}

/** 渲染后需要的那几个节点；缺一个就抛，避免断言落在 null 上假绿。 */
function nodes(container: HTMLElement): {
  search: HTMLElement;
  input: HTMLInputElement;
  slot: HTMLElement;
} {
  const search = container.querySelector('.search') as HTMLElement | null;
  const input = container.querySelector('#searchInput') as HTMLInputElement | null;
  const slot = container.querySelector('.search-slot') as HTMLElement | null;
  if (search === null || input === null || slot === null) {
    throw new Error('搜索框结构不完整：缺少 .search / #searchInput / .search-slot');
  }
  return { search, input, slot };
}

beforeEach(async () => {
  reset();
  mock = installMockGit({});
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
});

describe('搜索框 · 清空按钮', () => {
  it('输入为空时**不渲染**清空按钮（连节点都没有，不是藏起来）', () => {
    const { container } = render(<PanelHead />);
    const { search } = nodes(container);

    expect(search.querySelector('.search-clear')).toBeNull();
    expect(screen.queryByLabelText('清空搜索')).toBeNull();
    // 三个子节点：放大镜 + 输入框 + 定宽槽（`/` 或转圈），中间没有别的东西
    expect(search.children).toHaveLength(3);
  });

  it('有输入就出现，带可访问名，且夹在 input 与 .search-slot 之间', () => {
    const { container } = render(<PanelHead />);
    const { search, input, slot } = nodes(container);

    fireEvent.change(input, { target: { value: 'revert' } });

    const button = screen.getByLabelText('清空搜索');
    expect(button.tagName).toBe('BUTTON');
    // 位置：input 之后、定宽槽之前 —— 槽仍然守着最右边那个「状态位」
    expect(button.previousElementSibling).toBe(input);
    expect(button.nextElementSibling).toBe(slot);
    expect(search.lastElementChild).toBe(slot);
  });

  it('点击清空：q 回空串、输入框清空、按钮消失、焦点回到输入框', () => {
    const { container } = render(<PanelHead />);
    const { input } = nodes(container);

    fireEvent.change(input, { target: { value: 'revert' } });
    expect(useAppStore.getState().q).toBe('revert');

    // 真实路径：光标就在输入框里（清空之后接着打字不用再点一次）
    act(() => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);

    fireEvent.click(screen.getByLabelText('清空搜索'));

    expect(useAppStore.getState().q).toBe('');
    expect(input.value).toBe('');
    expect(screen.queryByLabelText('清空搜索')).toBeNull();
    expect(container.querySelector('.search-clear')).toBeNull();
    // 按钮被卸载了，焦点不能掉到 body 上
    expect(document.activeElement).toBe(input);
  });

  /**
   * **上面那条测不出 `inputRef.current?.focus()` 的作用**（QA 回归时挖出来的缺口）：
   * 鼠标路径下 `onMouseDown` 已经 `preventDefault()`，焦点自始至终没离开过输入框，
   * 把那行 `focus()` 删掉它照样绿。
   *
   * 真正靠那行救的是**键盘路径**：Tab 到清空按钮、Enter / 空格触发，此刻按钮自己
   * 持有焦点；`setQuery('')` 之后按钮随 `q === ''` 卸载，浏览器会把焦点交还给
   * `body` —— 不主动拽回输入框的话，Tab 序列从头开始，用户接着打字得重新点一次。
   */
  it('键盘路径：按钮自己持有焦点时清空，焦点必须回到输入框（不掉 body）', () => {
    const { container } = render(<PanelHead />);
    const input = container.querySelector('#searchInput') as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'revert' } });
    const btn = screen.getByLabelText('清空搜索');
    act(() => {
      btn.focus();
    });
    // 先确认挑中的状态是「按钮持有焦点」，否则这条用例会因为前提没成立而假绿
    expect(document.activeElement).toBe(btn);

    fireEvent.click(btn);

    expect(useAppStore.getState().q).toBe('');
    expect(document.activeElement).toBe(input);
  });

  it('按下清空按钮不抢焦点（mousedown 被 preventDefault，搜索框宽度不抖）', () => {
    const { container } = render(<PanelHead />);
    const { search, input } = nodes(container);

    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'a' } });
    expect(search.className).toContain('is-grow');

    // `fireEvent.mouseDown` 返回 `false` = 默认行为被拦下来了
    expect(fireEvent.mouseDown(screen.getByLabelText('清空搜索'))).toBe(false);
    // 拦下之后焦点没走，所以「放宽」态一直在（宽度不会抖一下）
    expect(document.activeElement).toBe(input);
    expect(search.className).toContain('is-grow');
  });

  it('清空后照常重新拉取历史（与手动删光同一条防抖路径）', async () => {
    const { container } = render(<PanelHead />);
    const { input } = nodes(container);

    fireEvent.change(input, { target: { value: 'docs' } });
    const before = mock.count('get_log');

    fireEvent.click(screen.getByLabelText('清空搜索'));

    // 300ms 防抖之后自己会去要一份不带 q 的历史
    await waitFor(
      () => {
        expect(mock.count('get_log')).toBeGreaterThan(before);
      },
      { timeout: 1500 },
    );
    expect(mock.lastArgs('get_log')?.['q'] ?? null).toBeNull();
  });

  it('变更视图共用同一个搜索框：同样有清空按钮', async () => {
    await act(async () => {
      useAppStore.getState().setView('changes');
    });
    const { container } = render(<PanelHead />);
    const { input } = nodes(container);

    fireEvent.change(input, { target: { value: 'src/' } });
    expect(screen.getByLabelText('清空搜索')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('清空搜索'));
    expect(useAppStore.getState().q).toBe('');
    expect(container.querySelector('.search-clear')).toBeNull();
  });
});
