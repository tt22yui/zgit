// @vitest-environment jsdom
/**
 * v0.6 侧栏右键的两个弹窗：重命名分支 / 删除分支。
 *
 * 只测「弹窗自己的判断」：
 * 1. 重命名：名字非法或没改 → 按钮禁用；合法 → 调 `rename_branch` 并关弹窗；
 * 2. 删除：第一次不勾强制 → 后端说「有没合并的提交」时**不关弹窗**，
 *    自动勾上「强制删除」并给出提示；再点一次才真的删。
 *
 * 这两条正好覆盖「别把没合并的提交悄悄丢掉」这条底线。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Branch } from '../../lib/types';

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
  });
}

/** 打开一个假仓库：store 的写操作都要求 `repo !== null`，否则会静默返回。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  resetStore();
});

describe('RenameBranchModal', () => {
  it('名字没改 → 「重命名」禁用', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({ overlay: { kind: 'renameBranch', name: 'dev' } });
    render(<ModalHost />);

    expect(screen.getByRole('button', { name: '重命名' })).toBeDisabled();
  });

  it('改成合法新名 → 调 rename_branch 并关弹窗', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({ overlay: { kind: 'renameBranch', name: 'dev' } });
    render(<ModalHost />);

    const input = screen.getByDisplayValue('dev');
    await userEvent.clear(input);
    await userEvent.type(input, 'dev-2');
    await userEvent.click(screen.getByRole('button', { name: '重命名' }));

    await waitFor(() => {
      expect(mock.count('rename_branch')).toBe(1);
    });
    expect(mock.lastArgs('rename_branch')).toMatchObject({ from: 'dev', to: 'dev-2' });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('非法名字（带空格）→ 就地报错，不调后端', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({ overlay: { kind: 'renameBranch', name: 'dev' } });
    render(<ModalHost />);

    const input = screen.getByDisplayValue('dev');
    await userEvent.clear(input);
    await userEvent.type(input, 'bad name');
    await userEvent.click(screen.getByRole('button', { name: '重命名' }));

    expect(screen.getByText(/不能包含空格/)).toBeInTheDocument();
    expect(mock.count('rename_branch')).toBe(0);
  });
});

describe('DeleteBranchModal', () => {
  /*
   * v0.3.14（计划第 22 条）：判据换成「相对当前 HEAD 的未合并数」，两档的呈现跟着改：
   * - 已合并 → 两档都在，安全带「推荐」且默认选中；
   * - 未合并 → **只剩强制**（这一档在 git 里必然被拒，摆出来只会让人点一次撞墙），
   *   而且不画圆圈：一个选项的 radio 组是假选择；
   * - 同时删远端默认不勾；**没有上游时整块不出现**；
   * - 本地删了、远端没删成 → 弹窗不关，给一颗「只删远端」。
   *
   * 「有没有远端副本」另算：本地分支没配上游不代表远端没有同名分支（见
   * `findRemoteCopy`），所以 `remote` 列表要能单独摆。
   */
  function setBranches(
    upstream: string | null,
    ahead = 0,
    remote: Branch[] = [],
  ): void {
    useAppStore.setState({
      branches: {
        local: [
          {
            name: 'feat',
            isRemote: false,
            commitHash: 'c94feb1aa',
            upstream,
            ahead,
            behind: 0,
            isCurrent: false,
          },
          {
            name: 'main',
            isRemote: false,
            commitHash: '9b43b16aa',
            upstream: null,
            ahead: 0,
            behind: 0,
            isCurrent: true,
          },
        ],
        remote,
        tags: [],
      },
      overlay: { kind: 'deleteBranch', name: 'feat' },
    });
  }

  /** 远端分支行（`name` 带远端前缀，与侧栏一致） */
  function remoteBranch(name: string, commitHash = 'c94feb1aa'): Branch {
    return {
      name,
      isRemote: true,
      commitHash,
      upstream: null,
      ahead: 0,
      behind: 0,
      isCurrent: false,
    };
  }

  it('已合并：两档都在，安全带「推荐」且默认选中，点删除 → force: false', async () => {
    mock = installMockGit({});
    await openRepo();
    setBranches('origin/feat');
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /安全删除/ })).toBeChecked();
    });
    expect(screen.getByText('推荐')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /强制删除/ })).not.toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(mock.count('delete_branch')).toBe(1);
    });
    expect(mock.lastArgs('delete_branch')).toMatchObject({ name: 'feat', force: false });
    // 没勾「同时删除远程分支」→ 一条远端命令都不该发
    expect(mock.count('delete_remote_branch')).toBe(0);
  });

  it('未合并：只剩强制一档（没有圆圈、没有 radiogroup），按钮直接是「强制删除」', async () => {
    mock = installMockGit({ deletePreview: { unmerged: 2, merged: false } });
    await openRepo();
    setBranches('origin/feat', 2);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '强制删除' })).toBeInTheDocument();
    });
    // 安全那一档整个不渲染
    expect(screen.queryByRole('radio', { name: /安全删除/ })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: '删除方式' })).toBeNull();
    // 「只剩一档」那块不带 radio，也不画圈
    expect(document.querySelector('.del-opts.is-only')).not.toBeNull();
    expect(document.querySelector('.del-opts.is-only .del-opt-dot')).toBeNull();
    // 说明里写清「为什么没有安全这一档」，而不是只把按钮换成红的
    expect(screen.getByText(/安全删除过不了/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '强制删除' }));
    await waitFor(() => {
      expect(mock.count('delete_branch')).toBe(1);
    });
    expect(mock.lastArgs('delete_branch')).toMatchObject({ name: 'feat', force: true });
  });

  it('判据说已合并、git 却拒绝：弹窗不关，当场收窄成只剩强制', async () => {
    mock = installMockGit({});
    await openRepo();
    setBranches('origin/feat');
    mock.failOnce('delete_branch', 'BRANCH_NOT_MERGED', 'error: the branch is not fully merged');
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /安全删除/ })).toBeInTheDocument();
    });
    await userEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => {
      expect(screen.getByText(/还有没合并的提交/)).toBeInTheDocument();
    });
    // 弹窗还在；以 git 为准：安全那一档消失，主按钮变成强制
    expect(useAppStore.getState().overlay).toEqual({ kind: 'deleteBranch', name: 'feat' });
    expect(screen.queryByRole('radio', { name: /安全删除/ })).toBeNull();
    expect(screen.getByRole('button', { name: '强制删除' })).toBeInTheDocument();
  });

  it('有上游：显示「同时删除远程分支」且默认不勾；勾上后先删本地、再删远端', async () => {
    mock = installMockGit({});
    await openRepo();
    setBranches('origin/feat');
    render(<ModalHost />);

    const remoteCheck = await screen.findByRole('checkbox', { name: /同时删除远程分支/ });
    expect(remoteCheck).not.toBeChecked();

    await userEvent.click(remoteCheck);
    await userEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => {
      expect(mock.count('delete_remote_branch')).toBe(1);
    });
    // 顺序不能反：反了会留下「远端没了、本地还在」
    const order = mock.calls.map((call) => call.cmd).filter((cmd) => cmd !== 'get_refs');
    expect(order.indexOf('delete_branch')).toBeLessThan(order.indexOf('delete_remote_branch'));
    expect(mock.lastArgs('delete_remote_branch')).toMatchObject({ remote: 'origin', branch: 'feat' });
  });

  it('无上游且远端也没有同名分支：不显示「同时删除远程分支」，改成「没有远端副本」+ 本地唯一副本的提醒', async () => {
    mock = installMockGit({});
    await openRepo();
    setBranches(null);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /安全删除/ })).toBeInTheDocument();
    });
    expect(screen.queryByRole('checkbox', { name: /同时删除远程分支/ })).toBeNull();
    expect(screen.getByText('没有远端副本')).toBeInTheDocument();
    expect(screen.getByText(/没有任何远端副本可以再拉回来/)).toBeInTheDocument();
  });

  /*
   * 实机反馈的那条：本地 `feat/ime-switch` 没配上游，但 `origin/feat/ime-switch`
   * 明明存在且指向同一个 commit，弹窗却在劝「删掉就找不回来」。
   * 上游只是推送时 `-u` 记下的配置，不能拿来当「远端有没有副本」的判据。
   */
  it('无上游但远端有同名副本（同一提交）：不说「只在本地」，明说能从远端拉回来', async () => {
    mock = installMockGit({ deletePreview: { unmerged: 1, merged: false } });
    await openRepo();
    setBranches(null, 0, [remoteBranch('origin/feat')]);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '强制删除' })).toBeInTheDocument();
    });
    expect(screen.queryByText('没有远端副本')).toBeNull();
    expect(screen.queryByText(/没有任何远端副本可以再拉回来/)).toBeNull();
    // 副本名要摆出来，并标明「这个弹窗里删不掉远端那份」
    expect(screen.getAllByText('origin/feat').length).toBeGreaterThan(0);
    expect(screen.getByText('未设上游')).toBeInTheDocument();
    expect(screen.getByText(/远端还有这些提交，之后能从远端拉回来/)).toBeInTheDocument();
  });

  it('无上游、远端同名但 tip 不同：不否认副本，但只敢说远端那份不含这些提交', async () => {
    mock = installMockGit({ deletePreview: { unmerged: 2, merged: false } });
    await openRepo();
    setBranches(null, 0, [remoteBranch('origin/feat', 'deadbee11')]);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByText(/远端那份不包含它们/)).toBeInTheDocument();
    });
    expect(screen.queryByText('没有远端副本')).toBeNull();
  });

  it('远端有另一个前缀的同名尾巴（origin/foo/feat）不算 feat 的副本', async () => {
    mock = installMockGit({});
    await openRepo();
    // `origin/foo/feat` 对应的是远端分支 `foo/feat`，不是 `feat`：精确匹配不能漏成 endsWith
    setBranches(null, 0, [remoteBranch('origin/foo/feat')]);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getByText('没有远端副本')).toBeInTheDocument();
    });
  });

  it('远端删失败：本地已删的事实照说，弹窗不关，「只删远端」能重试', async () => {
    mock = installMockGit({});
    await openRepo();
    setBranches('origin/feat');
    mock.failOnce('delete_remote_branch', 'GIT_FAILED', 'remote: error: pre-receive hook declined');
    render(<ModalHost />);

    await userEvent.click(await screen.findByRole('checkbox', { name: /同时删除远程分支/ }));
    await userEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => {
      expect(screen.getByText(/没删成/)).toBeInTheDocument();
    });
    expect(screen.getByText(/已删除；远端/)).toBeInTheDocument();
    // 主按钮不能再点（删除已经发生过一半），补救键只删远端
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '只删远端' }));
    await waitFor(() => {
      expect(mock.count('delete_remote_branch')).toBe(2);
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('分支不在列表里（列表还没回来）：远端只能显示「—」，不许编一个「没有远端副本」', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({ overlay: { kind: 'deleteBranch', name: 'feat' } });
    render(<ModalHost />);

    // 「本地分支」这行永远有（它用的是弹窗入参，不依赖列表）
    expect(screen.getByText('本地分支')).toBeInTheDocument();
    expect(screen.getByText('远端')).toBeInTheDocument();
    expect(screen.queryByText('没有远端副本')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /同时删除远程分支/ })).toBeNull();
    expect(screen.queryByText('领先上游')).toBeNull();
    expect(document.body.textContent).not.toMatch(/undefined/);
    /*
     * 右上角关闭键只属于设置弹窗（v0.3.8 · QA 补）：样式与结构都作用域在 `.modal-set` 里。
     * 这条断言守的是「别把 × 写成弹窗骨架的通用件」—— 那样所有弹窗都会多一颗，
     * 而「重置提交 / 合并」这类确认框的标题右边本来就不该有东西。
     */
    expect(document.querySelector('.modal-x')).toBeNull();
  });

  it('有上游且领先：显示上游名、领先数与「未合并」判据', async () => {
    mock = installMockGit({ deletePreview: { unmerged: 3, merged: false } });
    await openRepo();
    setBranches('origin/feat', 3);
    render(<ModalHost />);

    await waitFor(() => {
      expect(screen.getAllByText('origin/feat').length).toBeGreaterThan(0);
    });
    /*
     * v0.3.17：这几条原来是不带等待的同步断言 —— 弹窗内容由 `delete_preview` 回来后才补齐，
     * 全量并行跑时偶尔会赶在补齐之前断言（用例单跑 3 次全绿、全量偶发红）。
     * 改成 `waitFor` 等文案出现，**断言内容不变**。
     */
    await waitFor(() => {
      expect(screen.getByText('领先上游')).toBeInTheDocument();
      expect(screen.getAllByText(/3 个提交/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/还没推上去/).length).toBeGreaterThan(0);
      // 领先上游只说「远端那份不含这些提交」，不能替远端下结论说它什么都没有
      expect(screen.getByText(/远端那份不包含它们/)).toBeInTheDocument();
    });
  });
});
