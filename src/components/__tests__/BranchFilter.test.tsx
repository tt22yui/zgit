// @vitest-environment jsdom
/**
 * 分支选择面板（v0.3 D-02）+ `FloatingMenu` 的输入框守卫（v0.9 回归修复）。
 *
 * 这条路径此前**零覆盖**：`BranchFilter` 的搜索框就渲染在 `FloatingMenu` 的 `header` 里，
 * 而菜单的键盘导航会用 ↑/↓ 在行之间移动焦点。没有守卫时用户在搜索框按一下 ↓，
 * 焦点就跳到第一个 `.menu-item`，之后继续打字全部丢失（看起来像「输入框坏了」）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { BranchFilter } from '../BranchFilter';
import { FloatingMenu, type MenuItem } from '../FloatingMenu';
import { useAppStore } from '../../store';
import type { BranchSet } from '../../lib/types';

function branch(name: string, hash: string, isCurrent: boolean) {
  return { name, commitHash: hash, isCurrent, isRemote: false, upstream: null, ahead: 0, behind: 0 };
}

const branches: BranchSet = {
  local: [
    branch('main', 'aaa1111', true),
    branch('feature/x', 'bbb2222', false),
    branch('alpha', 'ccc3333', false),
  ],
  remote: [],
  tags: [],
};

/**
 * 打开面板的那颗按钮。
 *
 * v0.3.18 起它挂的是**自绘 tooltip**，原生 `title` 属性没了 —— `getByTitle` 会找不到，
 * 改按 id 取（这个按钮本来就有 `#branchFilter`，本来就比 title 稳）。
 */
function trigger(): HTMLElement {
  const node = document.querySelector('#branchFilter');
  if (node === null) {
    throw new Error('没有 #branchFilter');
  }
  return node as HTMLElement;
}

function searchInput(): HTMLInputElement {
  const input = document.querySelector('.mb-search input');
  if (input === null) {
    throw new Error('菜单里没有搜索框');
  }
  return input as HTMLInputElement;
}

function firstRow(): HTMLElement | null {
  return document.querySelector('.menu-branch [data-row="1"]');
}

beforeEach(() => {
  useAppStore.setState({
    branches,
    filter: null,
    menu: null,
    overlay: null,
    toasts: [],
  });
});

describe('BranchFilter · 基本渲染', () => {
  it('默认收起；点按钮打开面板，搜索框自动聚焦并列当前分支 / 所有分支 / 本地分支', async () => {
    render(<BranchFilter />);
    expect(document.querySelector('.menu-branch')).toBeNull();
    // 未过滤时按钮显示「所有分支」
    expect(trigger().textContent).toContain('所有分支');

    await userEvent.click(trigger());

    expect(document.querySelector('.menu-branch')).not.toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(searchInput());
    });
    const labels = Array.from(document.querySelectorAll('.menu-branch .mi-main')).map(
      (node) => node.textContent ?? '',
    );
    // 未过滤时「当前分支」不带 ✓（勾在「所有分支」上）
    expect(labels).toContain('当前分支');
    expect(labels).toContain('✓ 所有分支');
    expect(labels).toContain('feature/x');
    // 分组标题是 `.mb-group`（不是 menu-item），单独断言
    expect(document.querySelector('.menu-branch .mb-group')?.textContent).toBe('分支');
  });

  it('搜索只过滤列表，选分支后写回 filter 并关闭面板', async () => {
    render(<BranchFilter />);
    await userEvent.click(trigger());
    await userEvent.type(searchInput(), 'alpha');

    // 只剩匹配项（当前/所有分支两档固定保留）
    expect(screen.getByText('alpha')).not.toBeNull();
    expect(screen.queryByText('feature/x')).toBeNull();

    await userEvent.click(screen.getByText('alpha'));
    expect(useAppStore.getState().filter).toEqual({
      kind: 'local',
      name: 'alpha',
      hash: 'ccc3333',
    });
    expect(useAppStore.getState().menu).toBeNull();
  });
});

describe('FloatingMenu · 输入框不被键盘导航抢焦点', () => {
  it('搜索框里按 ↓ / ↑ 仍留在输入框（不会被当成行导航）', async () => {
    render(<BranchFilter />);
    await userEvent.click(trigger());
    const input = searchInput();
    await waitFor(() => {
      expect(document.activeElement).toBe(input);
    });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(firstRow());

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(input);

    // 继续打字仍然进得去（回归点：抢焦点后输入会全部丢失）
    await userEvent.type(input, 'main');
    expect(input.value).toBe('main');
  });

  it('焦点在菜单行上时 ↑/↓ 照常移动（守卫只对输入控件生效）', async () => {
    const items: MenuItem[] = [{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }];
    render(<FloatingMenu anchor={{ kind: 'point', x: 0, y: 0 }} items={items} onPick={() => undefined} onClose={() => undefined} />);

    const first = document.querySelector('[data-row="1"]') as HTMLElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(first);
    });
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('乙');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
  });

  it('textarea / contentEditable 同样不被抢（守卫按事件源判断，不看 header）', async () => {
    const items: MenuItem[] = [{ key: 'a', label: '甲' }];
    render(
      <FloatingMenu
        anchor={{ kind: 'point', x: 0, y: 0 }}
        items={items}
        header={
          <div>
            <textarea data-testid="area" defaultValue="" />
            <div data-testid="editable" contentEditable suppressContentEditableWarning>
              x
            </div>
          </div>
        }
        onPick={() => undefined}
        onClose={() => undefined}
      />,
    );

    const area = screen.getByTestId('area');
    area.focus();
    fireEvent.keyDown(area, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(area);

    const editable = screen.getByTestId('editable');
    editable.focus();
    fireEvent.keyDown(editable, { key: 'ArrowDown' });
    // contentEditable 在 jsdom 里 isContentEditable 可能为 false，但事件源不是行 → 也不该被抢
    expect(document.activeElement).not.toBe(document.querySelector('.menu-item'));
  });
});
