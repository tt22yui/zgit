// @vitest-environment jsdom
/**
 * 历史列表提交行右键菜单（v0.7）。
 *
 * 覆盖四件事：
 * 1. 11 个菜单项都在，且「压缩提交」恒禁用、「修改提交信息」只在 HEAD 可用；
 * 2. 危险动作先弹确认，确认后才发 IPC（并且入参是完整 hash）；
 * 3. 脏工作区拒绝：不发请求，弹窗留在原地说明；
 * 4. 冲突（OPERATION_CONFLICT）不自动关窗：弹窗里给出「去终端解决」的说明。
 *
 * 全部走真实 store 动作 → 真实 ipc 封装，只在最底层 `invoke` 处被 gitMock 拦截，
 * 所以「点了菜单到底发了什么请求」是可信的。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { ModalHost } from '../Modal';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

const HEAD_HASH = '9b43b16aa';
const SECOND_HASH = '21f0e08aa';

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

/** 打开假仓库并渲染历史列表，返回第一行（HEAD 行）的 DOM。 */
async function open(files: Parameters<typeof installMockGit>[0] = {}): Promise<{
  mock: MockGit;
  container: HTMLElement;
}> {
  const mock = installMockGit(files);
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  const { container } = render(
    <>
      <HistoryList />
      {/* 菜单只负责开 overlay，确认弹窗由 ModalHost 渲染 —— 断言「确认后才发请求」必须带上它 */}
      <ModalHost />
    </>,
  );
  return { mock, container };
}

/** 右键第 `index` 行（0 = HEAD）。 */
function contextRow(container: HTMLElement, index = 0): void {
  const rows = [...container.querySelectorAll('.hist-row')];
  const row = rows[index];
  if (row === undefined) {
    throw new Error(`没有第 ${index} 行`);
  }
  fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
}

beforeEach(() => {
  reset();
});

describe('CommitContextMenu · 菜单项与禁用状态', () => {
  it('右键行会选中该行并列出 12 项（含 v0.4.0 的复制提交日志）', async () => {
    const { container } = await open();
    contextRow(container);

    expect(useAppStore.getState().commit).toBe(HEAD_HASH);
    expect(useAppStore.getState().menu?.kind).toBe('commitCtx');
    // 组标题带短 hash + 消息前缀
    expect(screen.getByText(/^提交 9b43b16 · /)).toBeInTheDocument();

    for (const label of [
      '复制提交日志',
      '创建分支…',
      '创建标签…',
      '创建补丁…',
      '回滚此提交…',
      '检出提交…',
      '修改提交信息…',
      '压缩提交',
      '拣选到当前分支…',
      '合并…',
      '变基…',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // 重置项的文案带当前分支名
    expect(screen.getByText('重置 main 到此版本…')).toBeInTheDocument();
  });

  it('压缩提交恒禁用；修改提交信息只有 HEAD 行或未推送行可用', async () => {
    const { container } = await open();

    // HEAD 行：可改
    contextRow(container, 0);
    expect(screen.getByRole('button', { name: '压缩提交' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '修改提交信息…' })).not.toBeDisabled();

    // 第二条（非 HEAD 且已推送）：改提交信息被禁用，禁用原因写在 title 上
    act(() => {
      useAppStore.getState().setMenu(null);
    });
    contextRow(container, 1);
    const amend = screen.getByRole('button', { name: '修改提交信息…' });
    expect(amend).toBeDisabled();
    expect(amend.getAttribute('data-tip')).toContain('只能改最新提交');
  });
});

describe('CommitContextMenu · 分组分割线', () => {
  /*
   * v0.3.17（计划第 8 条）：三组的边界重新划过 —— 「检出提交…」从组二挪到组三
   * （它不改写提交，只是把工作区挪过去），分隔线位置随之变化。
   */
  it('三条分割线：组〇（复制）→ 组一 → 组二 → 组三', async () => {
    const { container } = await open();
    contextRow(container);

    const menu = container.querySelector('.menu-ctx') as HTMLElement | null;
    expect(menu).not.toBeNull();
    const node = menu as HTMLElement;

    const seps = [...node.querySelectorAll('.menu-sep')];
    // v0.4.0：「复制提交日志」自成一组（只读、不随 busy 禁用），所以多出一条线
    expect(seps).toHaveLength(3);
    expect(seps.every((sep) => sep.getAttribute('role') === 'separator')).toBe(true);

    const children = [...node.children];
    const [zero = -1, first = -1, second = -1] = [0, 1, 2].map((index) => children.indexOf(seps[index] as Element));

    // 组〇（复制）→ 分割线 → 组一（新建东西）
    expect(children[zero - 1]?.textContent).toBe('复制提交日志');
    expect(children[zero + 1]?.textContent).toBe('创建分支…');
    // 组一（新建东西）→ 分割线 → 组二（改写当前分支）
    expect(children[first - 1]?.textContent).toBe('创建补丁…');
    expect(children[first + 1]?.textContent).toBe('回滚此提交…');
    // 组二 → 分割线 → 组三（把这条提交搬到别处）
    expect(children[second - 1]?.textContent).toBe('压缩提交');
    expect(children[second + 1]?.textContent).toBe('检出提交…');

    // 头部信息行与组〇之间不加分割线（按同类客户端布局）
    expect(children[0]?.classList.contains('mb-group')).toBe(true);
    expect(children[1]?.textContent).toBe('复制提交日志');

    // 首尾都不是分割线（`withGroups` 不画多余的线）
    expect(children.at(-1)?.textContent).toBe('变基…');
    expect(seps.some((sep) => children.indexOf(sep) === 0)).toBe(false);

    // 分割线不是 button：可点项仍然是 12 个（11 + 复制提交日志）
    expect(node.querySelectorAll('.menu-item')).toHaveLength(12);
  });
});

describe('CommitContextMenu · 创建分支 / 标签 / 补丁', () => {
  it('创建分支 → 打开带 base 的新建分支弹窗（base 是完整 hash）', async () => {
    const { container, mock } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('创建分支…'));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'newBranchAt', base: HEAD_HASH });
    // 只是开弹窗，不该先发请求
    expect(mock.count('create_branch')).toBe(0);
    expect(useAppStore.getState().menu).toBeNull();
  });

  it('创建标签 → 输入名字后调 create_tag（rev 是完整 hash）', async () => {
    const { container, mock } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('创建标签…'));

    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v0.7.0');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_tag')).toBe(1);
    });
    expect(mock.lastArgs('create_tag')).toEqual({
      path: 'D:/tmp/fake-repo',
      tag: 'v0.7.0',
      rev: HEAD_HASH,
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('标签名含空格 → 本地就挡住，不发请求', async () => {
    const { container, mock } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('创建标签…'));
    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v 1');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    expect(screen.getByText('标签名不能包含空格')).toBeInTheDocument();
    expect(mock.count('create_tag')).toBe(0);
  });
});

describe('CommitContextMenu · 危险动作：确认 → IPC', () => {
  it('回滚：先弹确认，确认后才发 revert_commit', async () => {
    const { container, mock } = await open();
    contextRow(container, 1);
    await userEvent.click(screen.getByText('回滚此提交…'));

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmHistory',
      action: 'revert',
      hash: SECOND_HASH,
    });
    expect(mock.count('revert_commit')).toBe(0);

    await userEvent.click(screen.getByRole('button', { name: '回滚' }));

    await waitFor(() => {
      expect(mock.count('revert_commit')).toBe(1);
    });
    expect(mock.lastArgs('revert_commit')).toEqual({
      path: 'D:/tmp/fake-repo',
      hashes: [SECOND_HASH],
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('重置走专用弹窗（v0.3.1）：默认 Mixed，可切 Hard', async () => {
    const { container } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText(/^重置 .* 到此版本…$/));

    // 不再是「硬重置」确认框，而是带三行字段的 Reset 弹窗
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'resetCommit',
      hash: HEAD_HASH,
      msg: 'feat: ZGit 一期原型（可交互 HTML）',
    });
    expect(screen.getByText('重置 main 到此版本 (Reset)')).toBeInTheDocument();
    // 默认 Mixed：不出现 Hard 的红字
    expect(screen.queryByText(/Hard 会丢弃工作区和暂存区的改动/)).toBeNull();
  });

  it('合并：确认按钮是动作名，成功后关闭弹窗', async () => {
    const { container, mock } = await open();
    contextRow(container, 2);
    await userEvent.click(screen.getByText('合并…'));
    await userEvent.click(screen.getByRole('button', { name: '合并' }));

    await waitFor(() => {
      expect(mock.count('merge_commit')).toBe(1);
    });
    expect(mock.lastArgs('merge_commit')).toEqual({ path: 'D:/tmp/fake-repo', hash: 'e73d7aaaa' });
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('脏工作区：确认后直接拒绝，不发请求，弹窗留在原地说明', async () => {
    const { container, mock } = await open({ files: [change('a.txt', false)] });
    contextRow(container);
    await userEvent.click(screen.getByText('回滚此提交…'));
    await userEvent.click(screen.getByRole('button', { name: '回滚' }));

    expect(mock.count('revert_commit')).toBe(0);
    expect(screen.getByText(/先提交或贮藏这些改动再操作/)).toBeInTheDocument();
    // 弹窗没关：用户能看清为什么没执行
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmHistory',
      action: 'revert',
      hash: HEAD_HASH,
    });
  });

  it('冲突：不自动关窗，弹窗里说明「去终端解决或放弃」', async () => {
    const { container, mock } = await open();
    mock.failOnce('cherry_pick', 'OPERATION_CONFLICT', 'CONFLICT (content): Merge conflict in a.txt');

    contextRow(container, 1);
    await userEvent.click(screen.getByText('拣选到当前分支…'));
    await userEvent.click(screen.getByRole('button', { name: '拣选' }));

    await waitFor(() => {
      expect(screen.getByText(/有冲突需要手动解决/)).toBeInTheDocument();
    });
    expect(mock.count('cherry_pick')).toBe(1);
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'confirmHistory',
      action: 'cherryPick',
      hash: SECOND_HASH,
    });
    // 冲突后不该再给一个「再点一次」的主按钮
    expect(screen.queryByRole('button', { name: '拣选' })).toBeNull();
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument();
  });
});

describe('CommitContextMenu · 修改提交信息', () => {
  it('暂存区有改动时，弹窗提醒「会一起并进这次提交」', async () => {
    const { container } = await open({ files: [change('a.txt', true)] });
    contextRow(container);
    await userEvent.click(screen.getByText('修改提交信息…'));

    expect(screen.getByText('暂存区的改动会一起并进这次提交')).toBeInTheDocument();
  });

  it('暂存区为空时不出现那句提醒（别无谓吓人）', async () => {
    const { container } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('修改提交信息…'));

    expect(screen.queryByText('暂存区的改动会一起并进这次提交')).toBeNull();
  });

  it('预填当前信息，保存后调 amend_message', async () => {
    const { container, mock } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('修改提交信息…'));

    const textarea = screen.getByRole('textbox');
    expect((textarea as HTMLTextAreaElement).value).toContain('feat: ZGit 一期原型');

    await userEvent.clear(textarea);
    await userEvent.type(textarea, 'fix: 改过的提交信息');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(mock.count('amend_message')).toBe(1);
    });
    expect(mock.lastArgs('amend_message')).toEqual({
      path: 'D:/tmp/fake-repo',
      hash: '9b43b16aa',
      message: 'fix: 改过的提交信息',
    });
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('CommitContextMenu · 虚拟滚动路径（> 500 行）', () => {
  /** 造 501 条提交，逼列表走虚拟滚动那条渲染路径。 */
  function manyCommits(): Commit[] {
    return Array.from({ length: 501 }, (_unused, index) => ({
      hash: `hash${String(index).padStart(4, '0')}`,
      shortHash: `hash${String(index).padStart(4, '0').slice(0, 7)}`,
      msg: `chore: 第 ${index} 条提交`,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: [],
      isMerge: false,
      unpushed: false,
    }));
  }

  it('虚拟列表里的行同样有右键菜单', async () => {
    // jsdom 里滚动容器的高度是 0，虚拟器会算不出可见区间 → 先给一个像样的高度
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });

    try {
      const mock = installMockGit({ log: manyCommits() });
      await act(async () => {
        await useAppStore.getState().openRepo('D:/tmp/fake-repo');
      });
      const { container } = render(<HistoryList />);

      expect(container.querySelector('.hist-rows.is-virtual')).not.toBeNull();
      const row = container.querySelector('.hist-row');
      expect(row).not.toBeNull();

      fireEvent.contextMenu(row as HTMLElement, { clientX: 100, clientY: 100 });
      expect(useAppStore.getState().menu?.kind).toBe('commitCtx');
      expect(screen.getByText(/^提交 hash000 · /)).toBeInTheDocument();
      expect(mock.count('create_tag')).toBe(0);
    } finally {
      if (clientHeight === undefined) {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)['clientHeight'];
      } else {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
      }
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)['offsetHeight'];
    }
  });
});

describe('CommitContextMenu · 复制提交日志（v0.4.0）', () => {
  it('点菜单 → 剪贴板拿到 git show -s 形状的文本（含正文、按提交自带时区）', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    // `commitBody` 是假后端给 `get_commit_detail` 的正文
    const { container } = await open({ commitBody: '第一段说明\n\n第二段说明' });
    contextRow(container);
    await userEvent.click(screen.getByText('复制提交日志'));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const text = writeText.mock.calls[0]?.[0] ?? '';
    expect(text.startsWith('commit 9b43b16aa\n')).toBe(true);
    expect(text).toContain('Author: tianlan <tianlan@example.com>');
    // 时区保持 `+0800`（不转本地、不丢秒）
    expect(text).toContain('Date:   2026-10-26 19:43:00 +0800');
    // 首行与正文都缩进 4 格，段落之间保留空行
    expect(text).toContain('\n\n    feat: ZGit 一期原型（可交互 HTML）\n\n    第一段说明\n\n    第二段说明');
    // 结尾不留空行（粘进聊天框会多一个空泡）
    expect(text.endsWith('第二段说明')).toBe(true);
  });

  it('复制成功给提示；剪贴板失败时提示手动复制', async () => {
    const writeText = vi.fn(async (_text: string) => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    // execCommand 兜底在 jsdom 里不存在（undefined 会抛），这里也让它失败
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });

    const { container } = await open();
    contextRow(container);
    await userEvent.click(screen.getByText('复制提交日志'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts.some((toast) => toast.title === '复制失败')).toBe(true);
    });
  });
});
