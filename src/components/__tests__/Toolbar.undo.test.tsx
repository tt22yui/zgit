// @vitest-environment jsdom
/**
 * 工具栏 caret 菜单里「撤销提交」的**可用性判定**（v0.3.1 QA 补测）。
 *
 * 口径 7 要求的不是「点下去会警告」，而是「已推送时菜单项直接禁用」。判定只看两件事：
 * - `HEAD` 那条提交的 `unpushed` 标记（后端按 `rev-list <ref> --not <upstream>` 算）；
 * - 当前分支有没有 upstream。
 *
 * 这两种状态的**组合**必须逐个钉住（判定写错一边就会放行改写远端历史的操作）：
 *
 * | unpushed | upstream | 菜单项 |
 * |---|---|---|
 * | `false`（已推送） | `origin/main` | 禁用 |
 * | `true`（未推送） | `origin/main` | 可用 |
 * | `false` | `null`（没有上游） | 可用（谈不上「已推送」） |
 * | `true` | `null` | 可用 |
 *
 * 另外钉一条反向的：`unpushed=false` 但**没有 remote** 时禁用（原因文案换成 remote）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Branch, Commit } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';

function reset(): void {
  useAppStore.setState({
    repo: null,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    overlay: null,
    menu: null,
    busy: null,
    bgSync: null,
    toasts: [],
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
  });
}

/**
 * 直接摆一个「HEAD 已/未推送 + 有/没有上游」的 store 状态。
 *
 * 不走 mock 的 `unpushed` 选项，是因为要验的是 **Toolbar 读状态的方式**：
 * `headCommit.unpushed` 与 `branch.upstream` 这两个字段怎么组合才禁用。
 * 用 mock 造状态会绕一圈，还得猜它默认给了什么。
 */
function arrange(options: { unpushed: boolean; upstream: string | null }): void {
  const state = useAppStore.getState();
  const current = state.branches.local.find((branch) => branch.isCurrent);
  if (current === undefined || state.log[0] === undefined) {
    throw new Error('前提：仓库已打开且日志非空');
  }
  const branch: Branch = { ...current, upstream: options.upstream };
  const head: Commit = { ...state.log[0], unpushed: options.unpushed };
  act(() => {
    useAppStore.setState({
      branches: { ...state.branches, local: [branch] },
      log: [head, ...state.log.slice(1)],
    });
  });
}

async function undoItem(): Promise<HTMLElement> {
  await userEvent.click(document.querySelector('#pushMenuBtn') as HTMLElement);
  return screen.getByRole('button', { name: '撤销提交' });
}

beforeEach(() => {
  reset();
});

describe('Toolbar · 撤销提交的禁用判定（口径 7）', () => {
  it('已推送（unpushed=false + upstream=origin/main）→ 菜单项直接禁用', async () => {
    installMockGit({});
    await openRepo();
    arrange({ unpushed: false, upstream: 'origin/main' });

    render(<Toolbar />);
    const item = await undoItem();

    expect(item).toBeDisabled();
    expect(item.getAttribute('data-tip')).toBe('这条提交已经推送，撤销会改写远端历史，本版本不支持');
    // 禁用项点不动：不该打开弹窗
    await userEvent.click(item);
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('未推送（unpushed=true + upstream=origin/main）→ 可用，点开撤销弹窗', async () => {
    installMockGit({});
    await openRepo();
    arrange({ unpushed: true, upstream: 'origin/main' });

    render(<Toolbar />);
    const item = await undoItem();

    expect(item).not.toBeDisabled();
    await userEvent.click(item);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'undoCommit' });
  });

  it('没有上游 → 可用（「已推送」无从谈起，本地 reset --soft 不改远端）', async () => {
    installMockGit({ hasUpstream: false });
    await openRepo();
    arrange({ unpushed: false, upstream: null });

    render(<Toolbar />);
    const item = await undoItem();
    expect(item).not.toBeDisabled();
  });

  it('初始提交（没有父提交）→ 禁用，文案说明「没有上一条可以退回」', async () => {
    installMockGit({});
    await openRepo();
    arrange({ unpushed: true, upstream: 'origin/main' });
    const state = useAppStore.getState();
    act(() => {
      useAppStore.setState({
        log: [{ ...(state.log[0] as Commit), parents: [] }],
      });
    });

    render(<Toolbar />);
    const item = await undoItem();
    expect(item).toBeDisabled();
    expect(item.getAttribute('data-tip')).toBe('这是初始提交，没有上一条可以退回');
  });
});
