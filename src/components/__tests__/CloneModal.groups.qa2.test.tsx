// @vitest-environment jsdom
/**
 * QA 第二轮回归（889e505：P1/P3/P4/P6 修复 + 并入上一轮用例）。
 *
 * 只补**上一轮没覆盖到、或者这一轮修复新开的口子**，不复述既有的 34 条：
 *
 * 1. **P6 正对照的另一半**：工程师给建组输入行配了正对照（`isComposing: false` 的
 *    Enter 必须收下名字），但给「地址 / 父目录」两个输入框只写了「composing 时不提交」。
 *    反过来证明一次，这条网才不是恒真的。
 * 2. **P6 新开的口子**：`isComposing` 的早返回放在了 **Esc 分支之前**，于是组字中按
 *    Esc（输入法取消上屏）不再被那一行拦住，会一路冒到 `useShortcuts` 把整个克隆框关掉。
 *    修前是「收起输入行、弹窗还在」，修后可能变成「弹窗没了、地址也白填」。
 * 3. **P4**：23 组时打开输入行、期间分组涨到 24 → 「确定」必须真的 disabled。
 * 4. **P1 的退路**：0 组 + 回程票带组名，用户在下拉里改回「不分组」→ 下拉消失、
 *    提交后确实不分组、也不登记空组（这是工程师接受的终态，固化成契约）。
 * 5. **P1 硬化**：回程票那条路径在提交**之前** groups 必须还是空（登记推迟到成功之后）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CloneModal } from '../CloneModal';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import { MAX_GROUPS } from '../../lib/tabs';

const SEL_LABEL = '克隆后放进哪个分组';
const NEW_ONLY_EMPTY = '＋ 新建分组并放进去';
const NEW_ONLY_FULL = '＋ 新建分组…';

const URL = 'https://h/a/hello-zgit.git';
const PARENT = 'D:/repo/qa2';
const PATH = `${PARENT}/hello-zgit`;

function reset(groups: string[] = []): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    groups,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    overlay: { kind: 'clone' },
    busy: null,
    toasts: [],
    recentRepos: [],
  });
}

/** 与 `useShortcuts` 同形的 window 监听：Esc 时若还有 overlay 就关掉它 */
function installEscapeCloser(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') {
      return;
    }
    const state = useAppStore.getState();
    if (state.overlay !== null) {
      state.setOverlay(null);
    }
  };
  window.addEventListener('keydown', onKeyDown);
  return () => {
    window.removeEventListener('keydown', onKeyDown);
  };
}

let offEscape: () => void = () => undefined;

beforeEach(() => {
  reset();
  offEscape = installEscapeCloser();
});

afterEach(() => {
  offEscape();
});

async function fillUrlAndDir(): Promise<void> {
  await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, URL);
  await userEvent.type(document.getElementById('cloneDir') as HTMLElement, PARENT);
}

/**
 * 通过界面新建一个分组 —— 「有值、但还没登记进 store.groups」的唯一真实来源
 * （认证失败后不再回填克隆框，`prefill` 回程票已取消）。
 */
async function createGroup(name: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /新建分组/ }));
  await userEvent.type(screen.getByLabelText('新分组名'), name);
  await userEvent.click(screen.getByRole('button', { name: '确定' }));
}

describe('QA2 · P6 正对照（地址 / 父目录两个输入框）', () => {
  it('同一个框、同一次输入：composing 的 Enter 不提交，非 composing 的 Enter 必须提交', async () => {
    const mock = installMockGit({});
    render(<CloneModal />);
    await fillUrlAndDir();

    const dirInput = document.getElementById('cloneDir') as HTMLElement;

    // 组字中：Enter 是「上屏」，不许提交
    fireEvent.keyDown(dirInput, { key: 'Enter', isComposing: true });
    expect(mock.count('clone_repo')).toBe(0);
    expect(document.querySelector('.modal-clone .err')?.textContent).toBe('');
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });

    // 正对照：同一个框、同样的表单内容，isComposing 为 false 时必须真的提交
    await act(async () => {
      fireEvent.keyDown(dirInput, { key: 'Enter', isComposing: false });
    });
    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
  });
});

describe('QA2 · P6 早返回新开的口子：组字中的 Esc', () => {
  it('组字中按 Esc：输入法取消上屏，但不该把整个克隆框关掉', async () => {
    // 先确认这套 window 监听真的会关弹窗（否则下面的断言恒真）
    const sanity = render(<CloneModal />);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useAppStore.getState().overlay).toBeNull();
    sanity.unmount();

    // 重置成开着的克隆框，再走真实路径
    reset();
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_EMPTY }));
    const input = screen.getByLabelText('新分组名');
    await userEvent.type(input, 'zhongwen');

    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });

    // 期望：Esc 被那一行拦住（取消输入，弹窗还在）
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });
  });
});

describe('QA2 · P4：分组涨到上限后「确定」真 disabled', () => {
  it('23 组时打开输入行、期间涨到 24 组 → 「确定」disabled，点不动也不落库', async () => {
    reset(Array.from({ length: MAX_GROUPS - 1 }, (_, index) => `g${index}`));
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: NEW_ONLY_FULL }));
    const input = screen.getByLabelText('新分组名');
    await userEvent.type(input, '实验');

    // 还没到 24，能确定
    expect(screen.getByRole('button', { name: '确定' })).toBeEnabled();

    // 期间别处（标签条）又登记了一个分组 → 到上限
    act(() => {
      useAppStore.setState((state) => ({ groups: [...state.groups, '别处新建的'] }));
    });

    expect(useAppStore.getState().groups).toHaveLength(MAX_GROUPS);
    const confirm = screen.getByRole('button', { name: '确定' });
    expect(confirm).toBeDisabled();

    await userEvent.click(confirm);
    // 输入行没被收掉（点了没反应这件事本身现在是「点不动」）
    expect(screen.getByLabelText('新分组名')).toBeInTheDocument();
  });
});

describe('QA2 · P1 的退路：新建的分组可以改回「不分组」', () => {
  it('0 组 + 新建分组 → 下拉出现；改回「不分组」→ 下拉消失，提交后确实不分组', async () => {
    const mock = installMockGit({});
    reset([]);
    render(<CloneModal />);
    await createGroup('工作');

    const sel = screen.getByRole('button', { name: SEL_LABEL });
    expect(sel).toHaveTextContent('工作');

    await userEvent.click(sel);
    await userEvent.click(screen.getByRole('button', { name: '不分组' }));

    // 用户明确改主意：值清空 + 0 组 → 按「0 组不画空下拉」的规则收起来
    expect(screen.queryByRole('button', { name: SEL_LABEL })).toBeNull();
    expect(screen.getByRole('button', { name: NEW_ONLY_EMPTY })).toBeInTheDocument();

    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    // 真的没进组、也没有留下空分组
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBeNull();
    expect(useAppStore.getState().groups).toEqual([]);
    expect(mock.count('clone_repo')).toBe(1);
    expect(useAppStore.getState().toasts.map((toast) => toast.title)).toEqual([
      '已克隆 hello-zgit',
    ]);
  });
});

describe('QA2 · P1 硬化：新建的分组不提前登记', () => {
  it('0 组 + 新建分组：提交之前 groups 必须还是空', async () => {
    installMockGit({});
    reset([]);
    render(<CloneModal />);
    await createGroup('工作');

    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('工作');
    // 界面上显示了「工作」，但它此刻只是个名字：登记推迟到克隆成功之后
    expect(useAppStore.getState().groups).toEqual([]);
    expect(useAppStore.getState().openTabs).toEqual([]);
    expect(useAppStore.getState().tabMeta).toEqual({});
  });
});

describe('QA2 · P3 收尾：显示收敛成登记拼写，提交也落到同一份', () => {
  it('新建的名字大小写不同 → 按钮显示 Work，提交后 tabMeta.group 也是 Work', async () => {
    const mock = installMockGit({});
    reset(['Work']);
    render(<CloneModal />);
    await createGroup('work');

    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('Work');

    await fillUrlAndDir();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(PATH);
    });
    expect(useAppStore.getState().tabMeta[PATH]?.group).toBe('Work');
    // 没新建第二个组
    expect(useAppStore.getState().groups).toEqual(['Work']);
    expect(mock.count('clone_repo')).toBe(1);
  });
});
