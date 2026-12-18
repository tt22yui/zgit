// @vitest-environment jsdom
/**
 * 历史列表多选 + 多选右键菜单（第一批）。
 *
 * 覆盖：
 * 1. Shift 连选 / Ctrl 切换 / 行高亮；
 * 2. 右键已选行保持多选，右键未选行退成单选；
 * 3. 多选菜单只保留 4 个支持批量的项（单提交语义的项隐藏）；
 * 4. 批量回滚（新→旧）与批量拣选（旧→新）的排序、确认弹窗文案与 IPC 入参；
 * 5. 批量复制日志与批量补丁；
 * 6. 刷新后不存在的 hash 从选中集合里剔除。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

const ROW0 = '9b43b16aa';
const ROW1 = '21f0e08aa';
const ROW2 = 'e73d7aaaa';

function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commit: null,
    commitSel: [],
    commitAnchor: null,
    menu: null,
    overlay: null,
    busy: null,
    q: '',
    logLoading: false,
    moreLoading: false,
    hasMore: false,
  });
}

async function open(
  options: Parameters<typeof installMockGit>[0] = {},
): Promise<{ mock: MockGit; container: HTMLElement }> {
  const mock = installMockGit(options);
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  const { container } = render(
    <>
      <HistoryList />
      <ModalHost />
    </>,
  );
  return { mock, container };
}

function rowsOf(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll('.hist-row')] as HTMLElement[];
}

/** 点击第 index 行；`mod` 用来模拟 Shift / Ctrl。 */
function clickRow(container: HTMLElement, index: number, mod: { shiftKey?: boolean; ctrlKey?: boolean } = {}): void {
  const row = rowsOf(container)[index];
  if (row === undefined) {
    throw new Error(`没有第 ${index} 行`);
  }
  fireEvent.click(row, mod);
}

function contextRow(container: HTMLElement, index: number): void {
  const row = rowsOf(container)[index];
  if (row === undefined) {
    throw new Error(`没有第 ${index} 行`);
  }
  fireEvent.contextMenu(row, { clientX: 100, clientY: 160 });
}

/** 先点第 0 行，再 Shift 点第 2 行 → 三行全选。 */
async function selectAll(container: HTMLElement): Promise<void> {
  clickRow(container, 0);
  await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));
  clickRow(container, 2, { shiftKey: true });
  await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0, ROW1, ROW2]));
}

beforeEach(() => {
  reset();
});

describe('历史列表 · 多选手势', () => {
  it('Shift 连选：锚点到当前行整段高亮；Ctrl 切换单行', async () => {
    const { container } = await open();

    clickRow(container, 2);
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW2]));

    clickRow(container, 0, { shiftKey: true });
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0, ROW1, ROW2]));
    expect(useAppStore.getState().commit).toBe(ROW0);

    const rows = rowsOf(container);
    for (const row of rows) {
      expect(row.className).toContain('is-sel');
    }
    // 连续选中融合成一条圆角块：只有整段首 / 尾保留外侧圆角
    expect(rows[0]?.className).toContain('is-sel-down');
    expect(rows[0]?.className).not.toContain('is-sel-up');
    expect(rows[1]?.className).toContain('is-sel-up');
    expect(rows[1]?.className).toContain('is-sel-down');
    expect(rows[2]?.className).toContain('is-sel-up');
    expect(rows[2]?.className).not.toContain('is-sel-down');

    clickRow(container, 1, { ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0, ROW2]));
    expect(rows[1]?.className).not.toContain('is-sel');
    expect(rows[0]?.className).toContain('is-sel');
    expect(rows[2]?.className).toContain('is-sel');
    // 断开后 0 / 2 各自独立成块（上下都不接）
    for (const row of [rows[0], rows[2]]) {
      expect(row?.className).not.toContain('is-sel-up');
      expect(row?.className).not.toContain('is-sel-down');
    }
  });

  it('带修饰键的 mousedown 被阻止默认（不抢焦点 → 不出多选焦点线），普通点击与右键不拦', async () => {
    const { container } = await open();
    const row = rowsOf(container)[0];
    if (row === undefined) {
      throw new Error('没有第 0 行');
    }
    const down = (init: MouseEventInit): boolean => {
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...init });
      row.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(down({ shiftKey: true })).toBe(true);
    expect(down({ ctrlKey: true })).toBe(true);
    expect(down({ metaKey: true })).toBe(true);
    // 普通左键 / 带修饰键的右键不拦：普通点击照常聚焦，右键仍由 onContextMenu 手动聚焦
    expect(down({})).toBe(false);
    expect(down({ shiftKey: true, button: 2 })).toBe(false);
  });

  it('Ctrl 点击已选中的最后一条时至少保留它（与变更列表一致）', async () => {
    const { container } = await open();
    clickRow(container, 0);
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));

    clickRow(container, 0, { ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));
  });
});

describe('历史列表 · 多选右键菜单', () => {
  it('右键已选行保持多选：只显示 4 个批量项，头部是「已选 N 条提交」', async () => {
    const { container } = await open();
    await selectAll(container);
    contextRow(container, 1);

    expect(screen.getByText('已选 3 条提交')).toBeInTheDocument();
    for (const label of [
      '复制 3 条日志',
      '创建补丁…',
      '回滚这 3 条提交…',
      '压缩 3 条提交…',
      '拣选 3 条提交到当前分支…',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // 默认 mock 的历史提交都是「已推送」→ 压缩项灰掉，理由挂在提示里
    const squash = screen.getByRole('button', { name: '压缩 3 条提交…' });
    expect(squash).toBeDisabled();
    expect(squash.getAttribute('data-tip')).toContain('只能压缩连续');
    // 单提交语义的项在多选下隐藏（不是灰显）
    for (const label of [
      '创建分支…',
      '创建标签…',
      '修改提交信息…',
      '压缩提交',
      '检出提交…',
      '合并…',
      '变基…',
    ]) {
      expect(screen.queryByText(label)).toBeNull();
    }
    expect(screen.queryByText(/^重置 .* 到此版本…$/)).toBeNull();

    const menu = container.querySelector('.menu-ctx') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect((menu as HTMLElement).querySelectorAll('.menu-item')).toHaveLength(5);
    expect((menu as HTMLElement).querySelectorAll('.menu-sep')).toHaveLength(3);
    // 右键已选行不改变选中集合
    expect(useAppStore.getState().commitSel).toEqual([ROW0, ROW1, ROW2]);
  });

  it('右键未选中的行退成单选，恢复完整 12 项菜单', async () => {
    const { container } = await open();
    await selectAll(container);
    contextRow(container, 2);
    // 先取消多选场景：另起一次单选右键
    act(() => {
      useAppStore.getState().setMenu(null);
    });
    clickRow(container, 0);
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));

    contextRow(container, 2);
    expect(useAppStore.getState().commitSel).toEqual([ROW2]);
    expect(useAppStore.getState().commit).toBe(ROW2);

    const menu = container.querySelector('.menu-ctx') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect((menu as HTMLElement).querySelectorAll('.menu-item')).toHaveLength(12);
    expect(screen.getByText('复制日志')).toBeInTheDocument();
  });
});

describe('历史列表 · 批量回滚 / 拣选', () => {
  it('批量回滚：按行序（新→旧）传给 revert_commit，确认弹窗说明中途冲突可继续或放弃', async () => {
    const { container, mock } = await open();
    await selectAll(container);
    contextRow(container, 1);
    await userEvent.click(screen.getByText('回滚这 3 条提交…'));

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmHistory',
      action: 'revert',
      hash: ROW0,
      hashes: [ROW0, ROW1, ROW2],
    });
    expect(screen.getByText('回滚这 3 条提交？')).toBeInTheDocument();
    expect(screen.getByText(/git revert --continue/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '回滚 3 条' }));
    await waitFor(() => expect(mock.count('revert_commit')).toBe(1));
    expect(mock.lastArgs('revert_commit')).toEqual({
      path: 'D:/tmp/fake-repo',
      hashes: [ROW0, ROW1, ROW2],
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('批量拣选：按行序倒序（旧→新）传给 cherry_pick', async () => {
    const { container, mock } = await open();
    await selectAll(container);
    contextRow(container, 0);
    await userEvent.click(screen.getByText('拣选 3 条提交到当前分支…'));

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmHistory',
      action: 'cherryPick',
      hash: ROW0,
      hashes: [ROW2, ROW1, ROW0],
    });
    expect(screen.getByText('把这 3 条提交拣选到当前分支？')).toBeInTheDocument();
    expect(screen.getByText(/git cherry-pick --continue/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '拣选 3 条' }));
    await waitFor(() => expect(mock.count('cherry_pick')).toBe(1));
    expect(mock.lastArgs('cherry_pick')).toEqual({
      path: 'D:/tmp/fake-repo',
      hashes: [ROW2, ROW1, ROW0],
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('历史列表 · 批量复制 / 补丁 / 刷新收窄', () => {
  it('复制 3 条日志：逐条取正文，只拼提交说明，空行拼接后一次写剪贴板', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { container } = await open();
    await selectAll(container);
    contextRow(container, 0);
    await userEvent.click(screen.getByText('复制 3 条日志'));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] ?? '';
    // 只复制每条提交的说明文字（不带 hash / 作者 / 时间），行序新 → 旧
    expect(text).toBe(
      [
        'feat: ZGit 一期原型（可交互 HTML）',
        'chore: 忽略构建/渲染临时产物',
        'docs: Git 客户端设计方案与一期交付物',
      ].join('\n\n'),
    );
    expect(text).not.toContain('Author:');
    expect(text).not.toContain('commit ');
    await waitFor(() =>
      expect(useAppStore.getState().toasts.some((toast) => toast.title === '已复制 3 条日志')).toBe(true),
    );
  });

  it('批量导出补丁：create_patch 收到 revs 列表，toast 是「已导出 N 个补丁」', async () => {
    const { mock } = await open();
    await act(async () => {
      await useAppStore.getState().createPatchAt([ROW0, ROW1], 'D:/tmp/patches');
    });
    expect(mock.lastArgs('create_patch')).toEqual({
      path: 'D:/tmp/fake-repo',
      revs: [ROW0, ROW1],
      dir: 'D:/tmp/patches',
    });
    await waitFor(() =>
      expect(useAppStore.getState().toasts.some((toast) => toast.title === '已导出 2 个补丁')).toBe(true),
    );
  });

  it('刷新后不存在的 hash 会从选中集合里剔除', async () => {
    const { container } = await open();
    await selectAll(container);
    const first = useAppStore.getState().log[0];
    expect(first).toBeDefined();
    if (first === undefined) {
      return;
    }
    act(() => {
      useAppStore.getState().applyLog({ commits: [first], totalLoaded: 1, hasMore: false }, false);
    });
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));
    // 锚点仍在列表里（原本就是 ROW0）→ 保留
    expect(useAppStore.getState().commitAnchor).toBe(ROW0);
  });
});


describe('历史列表 · 压缩提交（第二批）', () => {
  /** 三条线性、全部未推送的提交（把 HEAD 也标成未推送，满足压缩前提）。 */
  const PENDING = [
    {
      hash: ROW0,
      shortHash: '9b43b16',
      msg: 'feat: 第三条',
      author: 'tianlan',
      authorEmail: 'tianslan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: [ROW1],
      isMerge: false,
      unpushed: true,
    },
    {
      hash: ROW1,
      shortHash: '21f0e08',
      msg: 'chore: 第二条',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:40:00+08:00',
      parents: [ROW2],
      isMerge: false,
      unpushed: true,
    },
    {
      hash: ROW2,
      shortHash: 'e73d7aa',
      msg: 'docs: 第一条',
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-25T18:00:00+08:00',
      parents: ['0000000root0000'],
      isMerge: false,
      unpushed: true,
    },
  ];

  it('连续且未推送：压缩项可用，弹窗默认按旧→新拼提交信息，确认后调 squash_commits', async () => {
    const { container, mock } = await open({ log: PENDING, unpushed: [ROW0, ROW1, ROW2] });
    await selectAll(container);
    contextRow(container, 1);

    const squash = screen.getByRole('button', { name: '压缩 3 条提交…' });
    expect(squash).not.toBeDisabled();
    await userEvent.click(squash);

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'squashCommits',
      hashes: [ROW0, ROW1, ROW2],
      message: 'docs: 第一条\nchore: 第二条\nfeat: 第三条',
    });
    expect(screen.getByText('压缩 3 条提交')).toBeInTheDocument();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('docs: 第一条\nchore: 第二条\nfeat: 第三条');

    await userEvent.clear(textarea);
    await userEvent.type(textarea, 'feat: 合并后的提交');
    await userEvent.click(screen.getByRole('button', { name: '压缩' }));

    await waitFor(() => expect(mock.count('squash_commits')).toBe(1));
    expect(mock.lastArgs('squash_commits')).toEqual({
      path: 'D:/tmp/fake-repo',
      hashes: [ROW0, ROW1, ROW2],
      message: 'feat: 合并后的提交',
    });
    await waitFor(() => expect(useAppStore.getState().overlay).toBeNull());
  });

  it('只选中部分提交（不连续）时压缩项禁用', async () => {
    const { container } = await open({ log: PENDING, unpushed: [ROW0, ROW1, ROW2] });
    clickRow(container, 0);
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0]));
    clickRow(container, 2, { ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().commitSel).toEqual([ROW0, ROW2]));
    contextRow(container, 0);

    expect(screen.getByRole('button', { name: '压缩 2 条提交…' })).toBeDisabled();
  });
});
