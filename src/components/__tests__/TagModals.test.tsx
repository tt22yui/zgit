// @vitest-environment jsdom
/**
 * 计划第 22 条（v0.3.17）：侧栏标签「删除合并成一个入口」+「新建可选同时推远端」。
 *
 * 这一组只压本次改动的**判据与顺序**，不重复既有用例已经守住的输入校验：
 *
 * 1. 删除：勾选框**默认勾上**（远端确有同名标签时）→ 先本地、后远端两条命令；
 * 2. 删除：取消勾选 → 只发本地那一条（远端一份命令都不发）；
 * 3. 删除：远端**没有**同名标签 → 勾选框置灰并说明（不是隐藏）；
 * 4. 删除：本地删成了、远端失败 → toast 必须点名「哪一步失败」，且**不回滚**本地；
 * 5. 新建：默认不推 → 只发 `create_tag`；
 * 6. 新建：勾了推送且推失败 → 只 toast，本地标签照旧（`create_tag` 成功过，不重来、不回滚）。
 *
 * 两个入口（历史右键「创建标签…」/ 侧栏 `+`）共用同一个 `NewTagModal`：下面新建那两条
 * 走的就是历史右键那条 overlay（`kind: 'newTag'`），侧栏入口在 `SidebarAddEntries` 里
 * 断言的是「只开同一个 overlay」，所以「两处行为一致」由组件单一来源保证。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

let mock: MockGit;

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    overlay: null,
    busy: null,
    toasts: [],
    repo: null,
    env: 'ready',
    branches: { local: [], remote: [], tags: [] },
    remoteTags: null,
    remoteTagsAt: 0,
  });
}

/** 打开假仓库：store 的写操作都要求 `repo !== null`，否则会静默返回。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 侧栏标签 / 远程分支的家底（`remoteNameOf` 要能从中取到 `origin`）。 */
function setRefs(): void {
  useAppStore.setState({
    branches: {
      local: [
        {
          name: 'main',
          isRemote: false,
          commitHash: '9b43b16aa',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          isCurrent: true,
        },
      ],
      remote: [
        {
          name: 'origin/main',
          isRemote: true,
          commitHash: '21f0e08aa',
          upstream: null,
          ahead: 0,
          behind: 0,
          isCurrent: false,
        },
      ],
      tags: [{ name: 'v1', commitHash: '9b43b16aa', creatorDate: '2026-01-01T00:00:00+08:00' }],
    },
  });
}

beforeEach(() => {
  resetStore();
});

describe('DeleteTagModal（合并成一个入口）', () => {
  it('默认勾上「同时删除远端标签」：先删本地，再删远端', async () => {
    mock = installMockGit({ remoteTags: { names: ['v1'], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({ overlay: { kind: 'deleteTag', name: 'v1' } });
    render(<ModalHost />);

    const remoteCheck = screen.getByRole('checkbox', { name: /同时删除远端标签/ });
    // 标签通常两边都有 → 默认勾上，避免远端留一份幽灵标签
    expect(remoteCheck).toBeChecked();
    expect(remoteCheck).not.toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: '删除标签' }));

    await waitFor(() => {
      expect(mock.count('delete_remote_tag')).toBe(1);
    });
    // 顺序不能反：反了会留下「远端没了、本地还在」的中间态
    const order = mock.calls
      .map((call) => call.cmd)
      .filter((cmd) => cmd === 'delete_tag' || cmd === 'delete_remote_tag');
    expect(order).toEqual(['delete_tag', 'delete_remote_tag']);
    expect(mock.lastArgs('delete_remote_tag')).toMatchObject({ tag: 'v1', remote: 'origin' });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('取消勾选 → 只删本地，远端一条命令都不发', async () => {
    mock = installMockGit({ remoteTags: { names: ['v1'], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({ overlay: { kind: 'deleteTag', name: 'v1' } });
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('checkbox', { name: /同时删除远端标签/ }));
    // 取消勾选后摘要改成「只删本地」
    expect(screen.getByText(/只删除本地标签/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '删除标签' }));

    await waitFor(() => {
      expect(mock.count('delete_tag')).toBe(1);
    });
    expect(mock.count('delete_remote_tag')).toBe(0);
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('远端没有同名标签 → 勾选框置灰并说明（不隐藏）', async () => {
    mock = installMockGit({ remoteTags: { names: [], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({ overlay: { kind: 'deleteTag', name: 'v1' } });
    render(<ModalHost />);

    const remoteCheck = screen.getByRole('checkbox', { name: /同时删除远端标签/ });
    // 隐藏会让人以为应用没有「删远端」这个能力，所以必须在场、只是勾不了
    expect(remoteCheck).toBeDisabled();
    expect(remoteCheck).not.toBeChecked();
    expect(screen.getByText('远端没有同名标签，这一项不需要勾。')).toBeInTheDocument();
    // 置灰态有独立样式钩子（`.tag-opt.is-off`），三套主题都靠 CSS 里的令牌
    expect(document.querySelector('.tag-opt.is-off')).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '删除标签' }));
    await waitFor(() => {
      expect(mock.count('delete_tag')).toBe(1);
    });
    expect(mock.count('delete_remote_tag')).toBe(0);
  });

  it('本地删成、远端失败 → toast 点名哪一步失败，本地不回滚', async () => {
    mock = installMockGit({ remoteTags: { names: ['v1'], ok: true } });
    await openRepo();
    setRefs();
    mock.failOnce('delete_remote_tag', 'GIT_FAILED', 'remote: error: pre-receive hook declined');
    useAppStore.setState({ overlay: { kind: 'deleteTag', name: 'v1' } });
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('button', { name: '删除标签' }));

    await waitFor(() => {
      expect(mock.count('delete_remote_tag')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
    });
    const last = useAppStore.getState().toasts.at(-1);
    // 不许报成「删除失败」：本地那一步真的成了
    expect(last?.kind).toBe('warn');
    expect(last?.title).toContain('本地标签 v1 已删除');
    expect(last?.title).toContain('远端没删掉');
    expect(last?.sub ?? '').toContain('pre-receive');
    // 不回滚：没有第二次 delete_tag，也没有「撤销 / 恢复」之类的补偿命令
    expect(mock.count('delete_tag')).toBe(1);
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('NewTagModal（可选同时推远端）', () => {
  it('默认不推 → 只发 create_tag', async () => {
    mock = installMockGit({ remoteTags: { names: [], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({
      overlay: { kind: 'newTag', rev: '9b43b16aa', shortHash: '9b43b16', branch: 'main' },
    });
    render(<ModalHost />);

    const pushCheck = screen.getByRole('checkbox', { name: /同时推送到远端/ });
    expect(pushCheck).not.toBeChecked();

    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v0.8.0');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_tag')).toBe(1);
    });
    expect(mock.count('push_tag')).toBe(0);
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('勾了推送但推失败 → 只 toast，本地标签保留（不报「创建失败」）', async () => {
    mock = installMockGit({ remoteTags: { names: [], ok: true } });
    await openRepo();
    setRefs();
    mock.failOnce('push_tag', 'GIT_FAILED', 'fatal: unable to access remote');
    useAppStore.setState({
      overlay: { kind: 'newTag', rev: '9b43b16aa', shortHash: '9b43b16', branch: 'main' },
    });
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('checkbox', { name: /同时推送到远端/ }));
    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v0.8.0');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('push_tag')).toBe(1);
    });
    // 创建只发生一次：推送失败不回滚、不重建
    expect(mock.count('create_tag')).toBe(1);
    const last = useAppStore.getState().toasts.at(-1);
    expect(last?.kind).toBe('warn');
    // 「本地已创建」这件事必须写清楚，否则用户会以为标签没建成
    expect(last?.title).toContain('已创建');
    expect(last?.title).toContain('没推上去');
    expect(last?.sub ?? '').toContain('仍然存在');
    // 推送失败不影响创建结果：弹窗照常关闭（标签确实建成了）
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  /*
   * 说明决定标签类型，所以载荷也必须跟着变：
   * 留空 → 载荷与加这个输入框之前**逐字相同**（没有 `message` 这个键），
   * 填了 → 带上 trim 后的 `message`（后端据此走 `git tag -a -m`）。
   *
   * 为什么钉住「没有 message 键」而不只是「值是 undefined」：后端拿到的就是这份
   * JSON，多一个 `message: null` 会让轻量那条路径多一种输入形态，白增分支。
   */
  it('说明留空 → create_tag 不带 message（轻量标签载荷不变）', async () => {
    mock = installMockGit({ remoteTags: { names: [], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({
      overlay: { kind: 'newTag', rev: '9b43b16aa', shortHash: '9b43b16', branch: 'main' },
    });
    render(<ModalHost />);

    // 只敲空格再提交：仍按「没写说明」处理
    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v0.8.0');
    await userEvent.type(screen.getByLabelText('说明（可选）'), '   ');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_tag')).toBe(1);
    });
    expect(mock.lastArgs('create_tag')).toEqual({
      path: 'D:/tmp/fake-repo',
      tag: 'v0.8.0',
      rev: '9b43b16aa',
    });
  });

  it('说明填了内容 → create_tag 带上 trim 后的 message（附注标签）', async () => {
    mock = installMockGit({ remoteTags: { names: [], ok: true } });
    await openRepo();
    setRefs();
    useAppStore.setState({
      overlay: { kind: 'newTag', rev: '9b43b16aa', shortHash: '9b43b16', branch: 'main' },
    });
    render(<ModalHost />);

    await userEvent.type(screen.getByPlaceholderText('例如 v0.7.0'), 'v0.8.0');
    await userEvent.type(screen.getByLabelText('说明（可选）'), '  正式发布  ');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(mock.count('create_tag')).toBe(1);
    });
    expect(mock.lastArgs('create_tag')).toEqual({
      path: 'D:/tmp/fake-repo',
      tag: 'v0.8.0',
      rev: '9b43b16aa',
      message: '正式发布',
    });
    // 说明写进仓库了 —— toast 不能再自称「轻量标签」
    const last = useAppStore.getState().toasts.at(-1);
    expect(last?.sub ?? '').toContain('附注标签');
  });
});
