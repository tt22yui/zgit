// @vitest-environment jsdom
/**
 * 克隆弹窗的「分组」字段（v0.3.20，A 版自绘下拉）。
 *
 * 这一屏有四条不能退的契约，正好一个用例钉一条：
 * 1. **0 个分组时不画下拉**，只留「＋ 新建分组并放进去」；点它**就地**展开输入行
 *    （不弹第二个对话框、不关弹窗），空名字时「确定」是禁用的；
 * 2. 有分组时下拉的首项是「不分组」，展开后能看到已登记的分组；
 * 3. 选中的分组必须真的落到 `tabMeta[path].group` 上，**且不能把分组登记两遍**
 *    （走 `installMockGit` 的真克隆链路，只拦最底层的 `invoke`）；
 * 4. 克隆进行中，下拉与建组入口都得停手 —— 这时改分组既没意义也落不了库。
 *
 * 其余既有行为（三条校验文案 / 回显 / 非空确认）在 `CloneModal.test.tsx` 里，别在这里重写。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CloneModal } from '../CloneModal';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** 下拉按钮的读屏名字（`Select` 的 `ariaLabel`）：有没有它 = 画没画下拉 */
const SEL_LABEL = '克隆后放进哪个分组';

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

beforeEach(() => {
  reset();
});

/** 把地址与父目录填好（后面的用例都从「可以提交」的状态起跑） */
async function fillForm(): Promise<void> {
  await userEvent.type(
    document.getElementById('cloneUrl') as HTMLElement,
    'https://h/a/hello-zgit.git',
  );
  await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/repo/clone');
}

describe('CloneModal · 分组：一个分组都没有', () => {
  it('不画下拉，只留「＋ 新建分组并放进去」', () => {
    render(<CloneModal />);
    expect(screen.queryByRole('button', { name: SEL_LABEL })).toBeNull();
    expect(screen.getByRole('button', { name: '＋ 新建分组并放进去' })).toBeInTheDocument();
  });

  it('点入口 → 就地展开输入行；空名字时「确定」禁用，且弹窗没被关掉', async () => {
    render(<CloneModal />);
    expect(screen.queryByLabelText('新分组名')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组并放进去' }));

    const input = screen.getByLabelText('新分组名');
    expect(input).toBeInTheDocument();
    // 就地展开：入口那行被换掉了，而不是在它旁边又多一行
    expect(screen.queryByRole('button', { name: '＋ 新建分组并放进去' })).toBeNull();
    // 空名字不能提交
    expect(screen.getByRole('button', { name: '确定' })).toBeDisabled();
    // 弹窗还开着（「开始克隆」仍在）
    expect(screen.getByRole('button', { name: '开始克隆' })).toBeInTheDocument();

    await userEvent.type(input, '工作');
    expect(screen.getByRole('button', { name: '确定' })).toBeEnabled();
  });

  it('确定后名字先只进本地状态：groups 不被提前登记（克隆失败不该留下空分组）', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组并放进去' }));
    await userEvent.type(screen.getByLabelText('新分组名'), '工作{Enter}');

    // 输入行收起
    expect(screen.queryByLabelText('新分组名')).toBeNull();
    // 有值就画下拉（P1）：0 组但已经选了一个名字时，界面必须显示这个值，
    // 否则用户以为自己在「不分组」，点下去却真进了这一组
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('工作');
    // 关键：store 里的 groups 一个字都没多
    expect(useAppStore.getState().groups).toEqual([]);
  });

  it('输入行里按 Esc 只取消建组，不会把整个克隆框关掉', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组并放进去' }));
    await userEvent.type(screen.getByLabelText('新分组名'), '工作{Escape}');

    expect(screen.queryByLabelText('新分组名')).toBeNull();
    expect(screen.getByRole('button', { name: '＋ 新建分组并放进去' })).toBeInTheDocument();
    // overlay 仍是克隆框（Esc 被那一行拦住，没漏给全局快捷键）
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });
  });

  /*
   * 输入法（微软拼音 / 搜狗）选词时按 Enter，WebView2 仍然给 `key === 'Enter'`
   * （`keyCode` 229），只有 `isComposing` 能区分「上屏」与「提交」。
   * 不拦的后果很具体：拼音还没选字就被当成组名 / 直接触发克隆。
   */
  it('输入法选词的 Enter 不算「确定」：名字留在输入框里，不会拿拼音当组名', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组并放进去' }));
    const input = screen.getByLabelText('新分组名');
    await userEvent.type(input, 'zhongwen');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

    expect(screen.getByLabelText('新分组名')).toBeInTheDocument();
    expect(input).toHaveValue('zhongwen');
    // 也没顺手把弹窗关掉
    expect(useAppStore.getState().overlay).toEqual({ kind: 'clone' });

    // 正对照：同一个输入框、同一次输入，`isComposing: false` 的 Enter 必须真的收下名字
    // （不然这条用例会因为「Enter 根本没生效」而恒真）
    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    expect(screen.queryByLabelText('新分组名')).toBeNull();
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('zhongwen');
  });

  it('输入法选词的 Enter 也不算「开始克隆」（地址 / 父目录那两个输入框同一条判据）', async () => {
    const mock = installMockGit({});
    render(<CloneModal />);
    await fillForm();

    fireEvent.keyDown(document.getElementById('cloneDir') as HTMLElement, {
      key: 'Enter',
      isComposing: true,
    });

    // 没有提交：既没有红字，也没有调后端
    expect(document.querySelector('.err')?.textContent).toBe('');
    expect(mock.count('clone_repo')).toBe(0);
  });
});

describe('CloneModal · 分组：已有分组', () => {
  it('下拉存在、当前显示「不分组」，展开后能看到已有分组', async () => {
    reset(['工作', '存档']);
    render(<CloneModal />);

    const sel = screen.getByRole('button', { name: SEL_LABEL });
    expect(sel).toHaveTextContent('不分组');

    await userEvent.click(sel);

    const list = screen.getByRole('listbox');
    const labels = Array.from(list.querySelectorAll('.menu-item')).map(
      (node) => node.querySelector('.mi-main')?.textContent,
    );
    expect(labels).toEqual(['不分组', '工作', '存档']);
    // 分组项带色标（9px 圆角方块），「不分组」留一个同尺寸的空槽 —— 文字才对齐
    expect(list.querySelectorAll('.mi-swatch')).toHaveLength(3);
    expect(list.querySelectorAll('.mi-swatch.is-empty')).toHaveLength(1);
  });

  it('选「工作」→ 开始克隆 → 新标签落进该分组，且分组没被登记两遍', async () => {
    const mock = installMockGit({});
    reset(['工作', '存档']);
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: SEL_LABEL }));
    await userEvent.click(screen.getByRole('button', { name: '工作' }));
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('工作');

    await fillForm();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    await waitFor(() => {
      expect(mock.count('clone_repo')).toBe(1);
    });
    const path = 'D:/repo/clone/hello-zgit';
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(path);
    });
    expect(useAppStore.getState().tabMeta[path]?.group).toBe('工作');
    // 已经登记过的组名不该再 push 一份（大小写 / 空格走的是同一条匹配）
    expect(useAppStore.getState().groups).toEqual(['工作', '存档']);
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('就地新建分组 → 下拉值变成新组名 → 克隆成功后组被登记到末尾', async () => {
    const mock = installMockGit({});
    reset(['工作']);
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组…' }));
    await userEvent.type(screen.getByLabelText('新分组名'), '实验');
    await userEvent.click(screen.getByRole('button', { name: '确定' }));

    // 还没落库，但下拉要立刻显示它（否则看起来像「建组没成功」）
    expect(screen.getByRole('button', { name: SEL_LABEL })).toHaveTextContent('实验');

    await fillForm();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    const path = 'D:/repo/clone/hello-zgit';
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(path);
    });
    expect(useAppStore.getState().groups).toEqual(['工作', '实验']);
    expect(useAppStore.getState().tabMeta[path]?.group).toBe('实验');
    expect(mock.count('clone_repo')).toBe(1);
  });

  it('克隆进行中 → 下拉与建组入口都禁用', () => {
    reset(['工作']);
    useAppStore.setState({ busy: { kind: 'clone', label: '克隆中…', path: '' } });
    render(<CloneModal />);

    expect(screen.getByRole('button', { name: SEL_LABEL })).toBeDisabled();
    expect(screen.getByRole('button', { name: '＋ 新建分组…' })).toBeDisabled();
  });

  it('名字打了但没点「确定」就直接克隆 → 仍然按这个名字进组（不能静默丢掉）', async () => {
    reset([]);
    installMockGit({});
    render(<CloneModal />);

    await userEvent.click(screen.getByRole('button', { name: '＋ 新建分组并放进去' }));
    await userEvent.type(screen.getByLabelText('新分组名'), '实验');

    await fillForm();
    await userEvent.click(screen.getByRole('button', { name: '开始克隆' }));

    const path = 'D:/repo/clone/hello-zgit';
    await waitFor(() => {
      expect(useAppStore.getState().activeTab).toBe(path);
    });
    expect(useAppStore.getState().tabMeta[path]?.group).toBe('实验');
    expect(useAppStore.getState().groups).toEqual(['实验']);
  });
});
