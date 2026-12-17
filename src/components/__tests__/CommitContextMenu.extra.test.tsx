// @vitest-environment jsdom
/**
 * 历史列表提交行右键菜单（v0.7）—— QA 补测 / 回归。
 *
 * 与 `CommitContextMenu.test.tsx`（工程师用例）互补，这里专门钉三件容易悄悄坏掉的事：
 *
 * 1. **HEAD 判定的数据形状**：真实后端的 `repo.headHash` 是 `git rev-parse --short HEAD`
 *    的结果（7 位短 hash，见 `src-tauri/src/repo.rs::head_group`），而 `log[].hash`
 *    是 `%H`（40 位完整 hash）。共享 mock 把两者设成了同一个值，等于替真实后端「圆谎」——
 *    真机上「修改提交信息」就会永远灰着。这里把 `headHash` 改回短 hash 来复现真实形状。
 * 2. **脏工作区拦截要覆盖 6 个动作**：不只 revert，合并这类也必须前端就拒、不发 IPC。
 * 3. **菜单头部截断的安全边界**：中文 / emoji 的 UTF-16 代理对不能被切成半个字符。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { ModalHost } from '../Modal';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

const HEAD_FULL = '9b43b16aa';
const HEAD_SHORT = '9b43b16';
const SECOND_FULL = '21f0e08aa';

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

/** 打开假仓库并渲染历史列表 + 弹窗宿主。 */
async function open(options: Parameters<typeof installMockGit>[0] = {}): Promise<{
  mock: MockGit;
  container: HTMLElement;
}> {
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

/** 右键第 `index` 行（0 = HEAD）。 */
function contextRow(container: HTMLElement, index = 0): void {
  const rows = [...container.querySelectorAll('.hist-row')];
  const row = rows[index];
  if (row === undefined) {
    throw new Error(`没有第 ${index} 行`);
  }
  fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
}

/** 单个提交的仓库（边界抽查用）。 */
function oneCommit(message = 'feat: 只有一条提交'): Commit[] {
  return [
    {
      hash: HEAD_FULL,
      shortHash: HEAD_SHORT,
      msg: message,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: [],
      isMerge: false,
      unpushed: false,
    },
  ];
}

beforeEach(() => {
  reset();
});

describe('HEAD 判定 · 真实后端的短 hash 形状（回归）', () => {
  /**
   * 复现真实后端：`headHash` = `rev-parse --short HEAD`，`log[].hash` = `%H`。
   * 修改前这里必然失败（满 hash 与短 hash 直接 `===` 永远为假）。
   */
  it('headHash 是短 hash 时，HEAD 行的「修改提交信息」仍然可用', async () => {
    const { container } = await open();
    act(() => {
      useAppStore.setState((state) => ({
        repo: state.repo === null ? null : { ...state.repo, headHash: HEAD_SHORT },
      }));
    });
    expect(useAppStore.getState().repo?.headHash).toBe(HEAD_SHORT);

    contextRow(container, 0);
    expect(screen.getByRole('button', { name: '修改提交信息…' })).not.toBeDisabled();
  });

  it('短 hash 形状下，非 HEAD 且已推送的提交，改提交信息仍禁用', async () => {
    const { container } = await open();
    act(() => {
      useAppStore.setState((state) => ({
        repo: state.repo === null ? null : { ...state.repo, headHash: HEAD_SHORT },
      }));
    });

    contextRow(container, 1);
    const amend = screen.getByRole('button', { name: '修改提交信息…' });
    expect(amend).toBeDisabled();
    expect(amend.getAttribute('data-tip')).toContain('只能改最新提交');
  });

  it('短 hash 形状下，HEAD 行改提交信息能真的发 amend_message', async () => {
    const { container, mock } = await open();
    act(() => {
      useAppStore.setState((state) => ({
        repo: state.repo === null ? null : { ...state.repo, headHash: HEAD_SHORT },
      }));
    });

    contextRow(container, 0);
    await userEvent.click(screen.getByText('修改提交信息…'));
    const textarea = screen.getByRole('textbox');
    await userEvent.clear(textarea);
    await userEvent.type(textarea, 'fix: 新的提交信息');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    await vi.waitFor(() => {
      expect(mock.count('amend_message')).toBe(1);
    });
  });

  it('游离 HEAD（没有当前分支）时按短 hash 前缀判定，仍能改 HEAD 的提交信息', async () => {
    const { container } = await open({ detached: true });
    act(() => {
      useAppStore.setState((state) => ({
        repo: state.repo === null ? null : { ...state.repo, headHash: HEAD_SHORT, detached: true },
        // 游离 HEAD：本地分支列表里没有当前分支
        branches: { local: [], remote: [], tags: [] },
      }));
    });

    contextRow(container, 0);
    expect(screen.getByRole('button', { name: '修改提交信息…' })).not.toBeDisabled();
  });
});

describe('脏工作区 · 6 个动作都不该发 IPC', () => {
  it('合并：脏工作区时点确认 → 不发 merge_commit，弹窗留在原地说明', async () => {
    const { container, mock } = await open({ files: [change('a.txt', false)] });
    contextRow(container, 1);
    await userEvent.click(screen.getByText('合并…'));
    await userEvent.click(screen.getByRole('button', { name: '合并' }));

    expect(mock.count('merge_commit')).toBe(0);
    expect(screen.getByText(/先提交或贮藏这些改动再操作/)).toBeInTheDocument();
    // 弹窗没关，主按钮也收起来了：用户只剩「关闭」
    expect(useAppStore.getState().overlay).toMatchObject({ kind: 'confirmHistory', action: 'merge' });
    expect(screen.queryByRole('button', { name: '合并' })).toBeNull();
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument();
  });

  it('检出提交：脏工作区时同样一个请求都不发', async () => {
    const { container, mock } = await open({ files: [change('b.txt', true)] });
    contextRow(container, 0);
    await userEvent.click(screen.getByText('检出提交…'));
    await userEvent.click(screen.getByRole('button', { name: '检出' }));

    expect(mock.count('checkout_commit')).toBe(0);
    expect(screen.getByText(/先提交或贮藏这些改动再操作/)).toBeInTheDocument();
  });

  it('后端兜底返回 WORKTREE_DIRTY 时，弹窗同样留在原地', async () => {
    // 前端 status 还没加载完（status: null）→ 前端不拦，靠后端那道
    const { container, mock } = await open();
    mock.failOnce('rebase_onto', 'WORKTREE_DIRTY');
    act(() => {
      useAppStore.setState({ status: null });
    });

    contextRow(container, 1);
    await userEvent.click(screen.getByText('变基…'));
    await userEvent.click(screen.getByRole('button', { name: '变基' }));

    await vi.waitFor(() => {
      expect(mock.count('rebase_onto')).toBe(1);
    });
    await vi.waitFor(() => {
      expect(screen.getByText(/先提交或贮藏这些改动再操作/)).toBeInTheDocument();
    });
    expect(useAppStore.getState().overlay).toMatchObject({ kind: 'confirmHistory', action: 'rebase' });
  });
});

describe('菜单头部 · 中文 / emoji 截断安全', () => {
  it('emoji 落在第 20 个字符边界上时，不会被切成半个字符', async () => {
    // 19 个 ASCII + emoji：第 20 个 UTF-16 code unit 正好是代理对的前半段
    const message = `${'x'.repeat(19)}😀😀`;
    const { container } = await open({ log: oneCommit(message) });
    contextRow(container, 0);

    const group = container.querySelector('.mb-group');
    expect(group).not.toBeNull();
    const text = group?.textContent ?? '';

    // 落单的代理项 = 界面上一个方块
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
    expect(/[\uDC00-\uDFFF]/.test(text.replace(/😀/g, ''))).toBe(false);
    // 仍然要截断并带省略号
    expect(text).toContain('x'.repeat(19));
    expect(text.endsWith('…')).toBe(true);
  });

  it('纯中文提交信息按字符截断（不按字节）', async () => {
    const message = '中文提交信息'.repeat(5); // 30 个汉字
    const { container } = await open({ log: oneCommit(message) });
    contextRow(container, 0);

    const text = container.querySelector('.mb-group')?.textContent ?? '';
    expect(text).toContain('中文提交信息');
    expect(text.endsWith('…')).toBe(true);
    // 20 个汉字 + 省略号：不能截成 10 个字
    expect(text).toContain('中文提交信息中文提交信息中'.slice(0, 20));
  });
});

describe('边界仓库形状', () => {
  it('空仓库（0 提交）：渲染空态，不崩、不出现菜单', async () => {
    const mock = installMockGit({ log: [] });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/empty-repo');
    });
    const { container } = render(<HistoryList />);

    expect(screen.getByText('这个仓库还没有提交')).toBeInTheDocument();
    expect(container.querySelector('.hist-row')).toBeNull();
    expect(useAppStore.getState().repo?.headHash).toBe('');
    expect(mock.count('get_commit_detail')).toBe(0);
  });

  it('单提交仓库：HEAD 就是唯一那行，菜单头部与禁用状态都正常', async () => {
    const { container } = await open({ log: oneCommit() });
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows).toHaveLength(1);

    contextRow(container, 0);
    expect(screen.getByText(/^提交 9b43b16 · /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '压缩提交' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '修改提交信息…' })).not.toBeDisabled();
  });

  it('提交信息为空时不出现「· 」，只显示短 hash', async () => {
    const { container } = await open({ log: oneCommit('') });
    contextRow(container, 0);
    expect(screen.getByText('提交 9b43b16')).toBeInTheDocument();
  });
});

describe('修改提交信息 · 不能丢正文', () => {
  /**
   * 列表数据里 `Commit.msg` 只有标题（`%s`）。如果弹窗只拿标题回填再 `--amend -m`，
   * 带正文的提交（合并提交 / conventional commits 的说明段）保存后正文就没了。
   * 弹窗必须用 `commit_message`（`%B`）回填全文。
   */
  it('带正文的提交：弹窗预填全文，保存时正文一起回传', async () => {
    const body = '这是一段正文说明。\n第二行。';
    const { container, mock } = await open({ commitBody: body });

    contextRow(container, 0);
    await userEvent.click(screen.getByText('修改提交信息…'));

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    await vi.waitFor(() => {
      expect(textarea.value).toContain('这是一段正文说明。');
    });
    expect(textarea.value).toContain('feat: ZGit 一期原型');

    // 只改标题，正文必须保留
    await userEvent.clear(textarea);
    await userEvent.type(textarea, `fix: 改过的标题{enter}{enter}${body}`);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    await vi.waitFor(() => {
      expect(mock.count('amend_message')).toBe(1);
    });
    const sent = String(mock.lastArgs('amend_message')?.['message'] ?? '');
    expect(sent).toContain('fix: 改过的标题');
    expect(sent).toContain('这是一段正文说明。');
  });

  it('取全文失败时退回标题，不挡住改提交信息', async () => {
    const { container, mock } = await open();
    mock.failOnce('commit_message', 'GIT_FAILED', 'boom');

    contextRow(container, 0);
    await userEvent.click(screen.getByText('修改提交信息…'));

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toContain('feat: ZGit 一期原型');
  });
});

describe('冲突后的「放弃」命令要对得上动作', () => {
  it.each([
    ['回滚此提交…', 'revert_commit', 'git revert --abort'],
    ['拣选到当前分支…', 'cherry_pick', 'git cherry-pick --abort'],
    ['合并…', 'merge_commit', 'git merge --abort'],
    ['变基…', 'rebase_onto', 'git rebase --abort'],
  ])('%s 冲突时给的是对应动作的 abort 命令', async (label, cmd, expected) => {
    const { container, mock } = await open();
    mock.failOnce(cmd, 'OPERATION_CONFLICT', 'CONFLICT (content): Merge conflict in a.txt');

    contextRow(container, 1);
    await userEvent.click(screen.getByText(label));
    const confirm = container.querySelector('.modal-f .btn.primary');
    expect(confirm).not.toBeNull();
    await userEvent.click(confirm as HTMLElement);

    await vi.waitFor(() => {
      expect(screen.getByText(expected)).toBeInTheDocument();
    });
    // 别的动作的 abort 命令不该出现（照着抄只会得到 "There is no merge to abort"）
    for (const other of ['git revert --abort', 'git cherry-pick --abort', 'git merge --abort', 'git rebase --abort']) {
      if (other !== expected) {
        expect(screen.queryByText(other)).toBeNull();
      }
    }
  });
});

describe('选中联动', () => {
  it('右键第 2 行会把选中切到第 2 行（详情面板跟着换）', async () => {
    const { container } = await open();
    contextRow(container, 1);

    expect(useAppStore.getState().commit).toBe(SECOND_FULL);
    const rows = [...container.querySelectorAll('.hist-row')];
    expect(rows[1]?.className).toContain('is-sel');
    expect(rows[0]?.className).not.toContain('is-sel');
  });
});
