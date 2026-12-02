// @vitest-environment jsdom
/**
 * D 区变更列表的组件级测试（AC-2 / AC-7 / AC-8）。
 *
 * 覆盖：
 * 1. 点行右侧「暂存」→ 真的调用 `stage_file` 且入参正确，行从「未暂存」框移到「已暂存」框；
 * 2. 双击行等效于点按钮；
 * 3. 组头「全部暂存」→ 调用 `stage_all` 并刷新两个框的计数；
 * 4. 两框 0/0 常驻 + 空态文案逐字对齐 PRD AC-7（含提交框始终渲染）。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/** 重置 store 的数据片（保留 actions）。 */
function resetStore(): void {
  useAppStore.setState({
    // v0.3：多仓库会话字段也要清（否则上一个用例的标签会被「打开或激活」直接复用）
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    git: null,
    recentRepos: [],
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    view: 'changes',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    busy: null,
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
  });
}

/** 打开假仓库并切到变更页（走 store 真实链路，一次把 refs/log/status 填满）。 */
async function openChanges(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/** 取某一行的 DOM（`data-path` 是行上唯一的稳定标记）。 */
function rowOf(container: HTMLElement, path: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-path="${path}"]`);
  if (row === null) {
    throw new Error(`没找到行 ${path}`);
  }
  return row;
}

/** 取某个框（未暂存 / 已暂存）的 DOM。 */
function paneOf(container: HTMLElement, cls: 'is-unstaged' | 'is-staged'): HTMLElement {
  const pane = container.querySelector<HTMLElement>(`.chg-pane.${cls}`);
  if (pane === null) {
    throw new Error(`没找到 ${cls} 框`);
  }
  return pane;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('ChangeList · 暂存区真实动作（AC-2 / AC-8）', () => {
  it('点「暂存」调用 stage_file（入参正确），行从「未暂存」移到「已暂存」', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    expect(paneOf(container, 'is-unstaged')).toHaveTextContent('2');

    await userEvent.click(screen.getByLabelText('暂存 src/a.ts'));

    expect(mock.lastArgs('stage_file')).toEqual({ path: 'D:/tmp/fake-repo', filePath: 'src/a.ts' });
    await waitFor(() => {
      expect(paneOf(container, 'is-staged')).toHaveTextContent('1');
    });
    expect(paneOf(container, 'is-unstaged')).toHaveTextContent('1');
    // 移动后的行按钮变成「取消暂存」
    expect(screen.getByLabelText('取消暂存 src/a.ts')).toBeInTheDocument();
    // 只调一次 status 类命令，不整树重拉（A6 最小重拉：不得额外调用 get_log / get_refs）
    expect(mock.count('get_log')).toBe(1);
    expect(mock.count('get_refs')).toBe(1);
  });

  it('双击行打开比对，且**不改**暂存状态（v0.3 D-08）', async () => {
    mock = installMockGit({ files: [change('src/double.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.dblClick(rowOf(container, 'src/double.ts'));

    await waitFor(() => {
      expect(mock.count('open_diff_window')).toBe(1);
    });
    expect(mock.count('stage_file')).toBe(0);
    expect(mock.lastArgs('open_diff_window')).toMatchObject({
      req: expect.objectContaining({ path: 'src/double.ts', source: 'worktreeUnstaged' }),
    });
  });

  it('单击只选中，不弹比对（220ms 延迟 hack 已删）', async () => {
    mock = installMockGit({ files: [change('src/one.ts', false), change('src/two.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.click(rowOf(container, 'src/one.ts'));

    expect(useAppStore.getState().sel).toEqual(['src/one.ts']);
    expect(container.querySelector('[data-path="src/one.ts"]')?.className).toContain('is-sel');
    expect(mock.count('open_diff_window')).toBe(0);
  });

  it('Ctrl+单击 加减选，Shift+单击 连选（D-08）', async () => {
    mock = installMockGit({
      files: [change('src/a.ts', false), change('src/b.ts', false), change('src/c.ts', false)],
    });
    await openChanges();

    const { container } = render(<ChangeList />);
    // 修饰键必须用 fireEvent 传（userEvent 的 click 选项不接收 ctrlKey/shiftKey）
    await fireEvent.click(rowOf(container, 'src/a.ts'));
    await fireEvent.click(rowOf(container, 'src/c.ts'), { ctrlKey: true });
    expect(useAppStore.getState().sel).toEqual(['src/a.ts', 'src/c.ts']);
    // Ctrl 再点一次 → 取消选中
    await fireEvent.click(rowOf(container, 'src/c.ts'), { ctrlKey: true });
    expect(useAppStore.getState().sel).toEqual(['src/a.ts']);
    // 回到 a 作锚点，再 Shift 连选到 c（闭区间，按渲染顺序）
    await fireEvent.click(rowOf(container, 'src/a.ts'));
    await fireEvent.click(rowOf(container, 'src/c.ts'), { shiftKey: true });
    expect(useAppStore.getState().sel).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('右键先切选中再开 4 项菜单，文案随「是否全已暂存」切换（D-09）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', true)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    const row = rowOf(container, 'src/b.ts');
    await userEvent.pointer({ keys: '[MouseRight]', target: row });

    await waitFor(() => {
      expect(container.querySelector('.menu-ctx')).not.toBeNull();
    });
    expect(useAppStore.getState().sel).toEqual(['src/b.ts']);
    const menu = container.querySelector('.menu-ctx') as HTMLElement;
    expect(menu.textContent).toContain('放弃 1 个选中文件的更改…');
    expect(menu.textContent).toContain('贮藏 1 个选中文件的更改');
    // b.ts 已暂存 → 第三项是「取消暂存」
    expect(menu.textContent).toContain('取消暂存 1 个选中文件');
    expect(menu.textContent).toContain('忽略');
    // v0.3.17：三条作用域都带上名字，一眼分得清（该文件 / 该目录 / 该后缀）
    expect(menu.textContent).toContain('该文件 b.ts 并停止跟踪');
    expect(menu.textContent).toContain('该目录 src/ 并停止跟踪');
    expect(menu.textContent).toContain('后缀为 .ts 的文件并停止跟踪');
  });

  it('文件行「忽略该目录」→ 拿它所在的那一层目录调 ignore_paths（v0.3.17）', async () => {
    mock = installMockGit({
      files: [change('src/deep/a.ts', false), change('src/b.ts', false)],
    });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.pointer({ keys: '[MouseRight]', target: rowOf(container, 'src/deep/a.ts') });

    await waitFor(() => {
      expect(container.querySelector('.menu-ctx')).not.toBeNull();
    });
    // 子菜单项始终在 DOM 里（CSS 负责收起），文案要写清是哪一层
    fireEvent.click(screen.getByText('该目录 deep/ 并停止跟踪'));

    await waitFor(() => {
      expect(mock.count('ignore_paths')).toBe(1);
    });
    // 传目录本身（不是文件路径、也不是仓库根），exts 必须为空
    expect(mock.lastArgs('ignore_paths')?.['files']).toEqual(['src/deep']);
    expect(mock.lastArgs('ignore_paths')?.['exts']).toEqual([]);
  });

  it('组头「全部暂存」调用 stage_all，并把两框计数改成 0 / 2', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.click(screen.getByRole('button', { name: '全部暂存' }));

    expect(mock.count('stage_all')).toBe(1);
    await waitFor(() => {
      expect(paneOf(container, 'is-staged')).toHaveTextContent('2');
    });
    expect(paneOf(container, 'is-unstaged')).toHaveTextContent('0');
    // 按钮文案切换成「全部取消暂存」
    expect(screen.getByRole('button', { name: '全部取消暂存' })).toBeInTheDocument();
  });

  it('「全部取消暂存」调用 unstage_all', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.click(screen.getByRole('button', { name: '全部取消暂存' }));

    expect(mock.count('unstage_all')).toBe(1);
    await waitFor(() => {
      expect(paneOf(container, 'is-unstaged')).toHaveTextContent('1');
    });
  });

  it('暂存失败时用 toast 提示，不改动列表（失败不改数据）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();
    mock.failOnce('stage_file', 'GIT_FAILED', 'fatal: unable to index file');

    const { container } = render(<ChangeList />);
    await userEvent.click(screen.getByLabelText('暂存 src/a.ts'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts).toHaveLength(1);
    });
    expect(useAppStore.getState().toasts[0]?.kind).toBe('error');
    expect(paneOf(container, 'is-unstaged')).toHaveTextContent('1');
    expect(paneOf(container, 'is-staged')).toHaveTextContent('0');
  });
});

describe('ChangeList · 状态徽标是图示而不是字母（问题 3）', () => {
  it('五种状态各渲染一个 svg、没有文本节点；data-status / aria-label 正确', async () => {
    mock = installMockGit({
      files: [
        change('src/a.ts', false, 'A'),
        change('src/m.ts', false, 'M'),
        change('src/d.ts', false, 'D'),
        change('src/r.ts', false, 'R'),
        change('src/u.ts', false, 'U'),
      ],
    });
    await openChanges();

    const { container } = render(<ChangeList />);
    for (const [path, status, label] of [
      ['src/a.ts', 'A', '新增'],
      ['src/m.ts', 'M', '修改'],
      ['src/d.ts', 'D', '删除'],
      ['src/r.ts', 'R', '重命名'],
      ['src/u.ts', 'U', '冲突'],
    ] as const) {
      const badge = rowOf(container, path).querySelector('.st');
      expect(badge, `${path} 没有状态徽标`).not.toBeNull();
      expect(badge?.getAttribute('data-status')).toBe(status);
      expect(badge?.getAttribute('aria-label')).toBe(label);
      expect(badge?.querySelectorAll('svg')).toHaveLength(1);
      // 方块里只剩图形，不能再出现状态字母文本
      expect(badge?.textContent).toBe('');
    }
  });
});

describe('ChangeList · 两框常驻与空态文案（AC-7）', () => {
  it('工作区干净时两框仍然渲染，空态文案逐字对齐 PRD；提交框已搬去 E 区，D 区不再渲染', async () => {
    mock = installMockGit({ files: [] });
    await openChanges();

    const { container } = render(<ChangeList />);

    expect(paneOf(container, 'is-unstaged')).toBeInTheDocument();
    expect(paneOf(container, 'is-staged')).toBeInTheDocument();
    expect(screen.getByText('未暂存')).toBeInTheDocument();
    expect(screen.getByText('已暂存')).toBeInTheDocument();
    expect(screen.getByText('工作区干净 · 在编辑器里改点东西，这里就会出现')).toBeInTheDocument();
    expect(screen.getByText('提交前先把文件暂存进来')).toBeInTheDocument();
    /*
     * v0.2.1：提交框从 D 区底部搬到 E 区（`DetailPanel` 变更分支顶部），
     * 所以这里从「常驻断言」反过来钉：D 区里不该再有 `.commit-box`。
     * 两框因此变高，不做补偿（用户明确只要位置变化）。
     */
    expect(container.querySelector('.commit-box')).toBeNull();
  });

  it('有改动但暂存区为空时，暂存框给的是「把上面的文件暂存进来」文案', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    expect(
      within(paneOf(container, 'is-staged')).getByText(
        '暂存区还没有文件 · 把上面的文件暂存进来（悬停行右侧，或右键菜单）',
      ),
    ).toBeInTheDocument(    );
  });

  it('工作区状态还没读回来时不显示「工作区干净」，显示正在读取（v0.8）', async () => {
    // 模拟"仓库已打开、status 还在路上"：这正是启动时列表闪空态的那一瞬间
    mock = installMockGit({ files: [] });
    await openChanges();
    act(() => {
      useAppStore.setState({ status: null, statusLoading: true });
    });

    const { container } = render(<ChangeList />);
    expect(screen.queryByText('工作区干净 · 在编辑器里改点东西，这里就会出现')).toBeNull();
    expect(container.querySelectorAll('.chg-empty.is-loading')).toHaveLength(2);
    expect(screen.getAllByText('正在读取工作区状态…')).toHaveLength(2);
  });

  it('行数超过虚拟化阈值时仍然全部渲染（首帧量不到尺寸就退回全量，不能出现空列表）', async () => {
    const files = Array.from({ length: 130 }, (_unused, index) => change(`src/f${index}.ts`, false));
    mock = installMockGit({ files });
    await openChanges();

    const { container } = render(<ChangeList />);
    /*
     * v0.4.11：130 个文件已经超过「文件过多」阈值（50）→ 自动切树 + 全部收起。
     * 这条用例要的是「虚拟器量不到尺寸时退回全量渲染」，所以先点「全部展开」把 130 行放出来。
     */
    fireEvent.click(screen.getAllByLabelText(/全部展开/)[0] as Element);

    // jsdom 没有任何尺寸度量 → virtualizer 给出 0 个可见项 → 走兜底的全量渲染。
    // 真机上这里会切成虚拟列表，但"一行都不能少"这条底线由该用例守住。
    expect(container.querySelectorAll('.chg-row[data-path^="src/f"]')).toHaveLength(130);
  });

  it('写操作只压暗正在写的那一行（不再整片列表一起变灰）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openChanges();

    const { container } = render(<ChangeList />);
    act(() => {
      useAppStore.setState({ pendingStage: 'src/a.ts' });
    });
    expect(rowOf(container, 'src/a.ts').className).toContain('is-busy');
    expect(rowOf(container, 'src/b.ts').className).not.toContain('is-busy');
  });
});
