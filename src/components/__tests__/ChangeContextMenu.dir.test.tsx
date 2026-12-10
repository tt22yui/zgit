// @vitest-environment jsdom
/**
 * 目录行右键菜单（v0.3.0）。
 *
 * 目录行在 v0.3.0 之前**没有菜单**（`onContextMenu` 直接 return），这次的契约是：
 *
 * 1. 作用域 = **该目录下所有变更文件**（含子目录），不是「选中的那些」——
 *    目录行永远不进 `sel`，所以菜单要自己按路径前缀展开；
 * 2. 空路径（根行哨兵）表示「整个仓库」，「忽略」对它禁用（把仓库根写进
 *    .gitignore 没有意义）；
 * 3. 「添加至待提交」走的是 `stageSelected(paths)`，只发该目录下的那几个文件；
 * 4. 「打开目录」把**子目录**传给 `open_in_shell`，不是仓库根。
 *
 * 每条都从菜单文案读到具体数量，避免「菜单渲染出来了但算错了范围」这种假绿。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeContextMenu } from '../ChangeContextMenu';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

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
    menu: null,
    overlay: null,
    busy: null,
    sel: [],
    anchor: null,
  });
}

/**
 * 打开一个假仓库，工作区里三个文件分属两个目录：
 *
 * - `src/a.ts`、`src/deep/b.ts`（同目录 + 子目录）
 * - `docs/c.md`（兄弟目录，任何与 `src` 相关的断言都不该把它算进去）
 */
async function openWithDirs(): Promise<MockGit> {
  const mock = installMockGit({
    files: [change('src/a.ts', false), change('src/deep/b.ts', false), change('docs/c.md', false)],
  });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  return mock;
}

function renderDirMenu(path: string, pane?: 'staged' | 'unstaged'): void {
  render(
    <ChangeContextMenu x={10} y={20} path={path} isDir pane={pane} onClose={() => undefined} />,
  );
}

beforeEach(() => {
  reset();
});

describe('目录右键 · 作用域按路径前缀展开', () => {
  it('「src」的菜单只数 src 下的文件（含子目录），不把 docs 算进来', async () => {
    await openWithDirs();
    renderDirMenu('src');

    // src/a.ts + src/deep/b.ts = 2，docs/c.md 不算
    expect(screen.getByText('放弃 2 个文件的更改…')).toBeInTheDocument();
    expect(screen.getByText('添加 2 个文件至「待提交」')).toBeInTheDocument();
    expect(screen.getByText('贮藏 2 个文件上的更改')).toBeInTheDocument();
  });

  it('根行（空路径）= 整个仓库，三个文件全算上', async () => {
    await openWithDirs();
    renderDirMenu('');

    expect(screen.getByText('放弃 3 个文件的更改…')).toBeInTheDocument();
    expect(screen.getByText('添加 3 个文件至「待提交」')).toBeInTheDocument();
  });

  it('根行的「忽略」禁用（忽略仓库根没有意义）', async () => {
    await openWithDirs();
    renderDirMenu('');

    // 子菜单项在父项展开后才进 DOM；这里断父项本身是 disabled
    const ignore = screen.getByText('忽略').closest('button');
    expect(ignore).toBeDisabled();
    expect(ignore?.getAttribute('data-tip')).toBe('请对具体目录操作');
  });
});

describe('目录右键 · 只处理本框的文件（v0.3.1）', () => {
  /*
   * 这条是用户截图里的真实 bug：左侧「已暂存 2」，菜单却说「5 个文件」。
   * `status.changes` 是两个框共用的全量，菜单不按 `staged` 过滤就会跨框统计。
   */
  async function openMixed(): Promise<MockGit> {
    const mock = installMockGit({
      files: [change('src/a.ts', true), change('src/b.ts', true), change('src/c.ts', false)],
    });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    return mock;
  }

  it('已暂存框的根行 → 只数已暂存的 2 个（不是全部 3 个）', async () => {
    await openMixed();
    renderDirMenu('', 'staged');

    expect(screen.getByText('取消暂存 2 个文件')).toBeInTheDocument();
    expect(screen.queryByText('添加 3 个文件至「待提交」')).toBeNull();
  });

  it('未暂存框的根行 → 只数未暂存的 1 个', async () => {
    await openMixed();
    renderDirMenu('', 'unstaged');

    expect(screen.getByText('添加 1 个文件至「待提交」')).toBeInTheDocument();
    expect(screen.queryByText('取消暂存 2 个文件')).toBeNull();
  });

  it('已暂存框里点「取消暂存」→ 只把已暂存的那两个文件放进同一条批量命令', async () => {
    const mock = await openMixed();
    renderDirMenu('src', 'staged');

    await userEvent.click(screen.getByText('取消暂存 2 个文件'));

    await waitFor(() => {
      // v0.3.16：一次 IPC 批量（逐个调 = 每个文件一次 git restore + 一次 status）
      expect(mock.count('unstage_files')).toBe(1);
    });
    expect(mock.count('unstage_file')).toBe(0);
    // 未暂存的那个（src/c.ts）不该出现
    const touched = (mock.lastArgs('unstage_files')?.['files'] as string[] | undefined) ?? [];
    expect(touched).toHaveLength(2);
    expect(touched.some((item) => item.endsWith('c.ts'))).toBe(false);
  });
});

describe('目录右键 · 忽略目录（v0.3.17，计划第 17 条）', () => {
  /*
   * 这一条补的是「菜单里根本没有目录入口」：忽略子项原来只有「该目录并停止跟踪」，
   * 文案看不出作用对象。现在文案带上目录名，作用域与文件行的「该文件 / 该后缀」互不混淆。
   */
  it('「忽略」子项带目录名，点它拿**目录**路径调 ignore_paths（exts 为空）', async () => {
    const mock = await openWithDirs();
    renderDirMenu('src');

    // 子菜单项始终渲染在 DOM 里（收起由 CSS 负责），所以能直接取到并派发点击
    fireEvent.click(screen.getByText('该目录 src/ 并停止跟踪'));

    await waitFor(() => {
      expect(mock.count('ignore_paths')).toBe(1);
    });
    expect(mock.lastArgs('ignore_paths')?.['files']).toEqual(['src']);
    expect(mock.lastArgs('ignore_paths')?.['exts']).toEqual([]);
  });

  it('忽略后该目录下（含子目录）的变更全部消失，兄弟目录 unaffected', async () => {
    await openWithDirs();
    renderDirMenu('src');

    fireEvent.click(screen.getByText('该目录 src/ 并停止跟踪'));

    // src/a.ts + src/deep/b.ts 一起走，docs/c.md 留下
    await waitFor(() => {
      expect(useAppStore.getState().status?.changes.map((item) => item.path)).toEqual([
        'docs/c.md',
      ]);
    });

    const toast = useAppStore.getState().toasts.at(-1);
    // 文案说「目录」而不是「1 个文件」，并报出真实退出索引的条数
    expect(toast?.title).toBe('已忽略目录 src/ 并停止跟踪');
    expect(toast?.sub).toContain('2 个文件退出索引');
    expect(toast?.sub).toContain('磁盘文件仍在');
  });

  it('根行（空路径）的「忽略」父项禁用 → 子项压根不渲染', async () => {
    await openWithDirs();
    renderDirMenu('');

    // 父项被禁用时 `FloatingMenu` 只画一个按钮，不挂子菜单
    expect(screen.queryByText(/该目录 .* 并停止跟踪/)).toBeNull();
  });
});

/** 顶层菜单行 → 文本序列（分隔线记成 `---`，组标题也算一行）。 */
function menuRows(node: HTMLElement): string[] {
  return [...node.children].map((el) => {
    if (el.classList.contains('menu-sep')) {
      return '---';
    }
    // 用行自己的 `.mi-main`：带子菜单的行，`textContent` 会把整串子项文字都吃进去
    return el.querySelector(':scope > .mi-main')?.textContent ?? (el.textContent ?? '');
  });
}

/** 分隔线必须夹在两个菜单行之间 —— 首行 / 末行都不能是线。 */
function expectSepsBetweenRows(node: HTMLElement): void {
  const rows = [...node.children];
  rows.forEach((el, index) => {
    if (!el.classList.contains('menu-sep')) {
      return;
    }
    expect(index).toBeGreaterThan(0);
    expect(index).toBeLessThan(rows.length - 1);
    expect(rows[index - 1]?.classList.contains('menu-sep')).toBe(false);
  });
}

describe('变更右键 · 分组（v0.3.17，计划第 8 条）', () => {
  /*
   * 口径：① 第一组永远是「查看与复制」；② 中间组是这个菜单的主用途；
   * ③ 不可逆的放弃单独成组、置底、danger；④ 组序「看得多 → 改得多 → 改坏」。
   */
  it('目录行三组：查看与复制 → 批量改动 / 忽略 → 放弃（danger 置底）', async () => {
    await openWithDirs();
    renderDirMenu('src');

    const node = document.querySelector('.menu-ctx') as HTMLElement;
    expect(menuRows(node)).toEqual([
      '打开目录',
      '复制路径',
      '---',
      '添加 2 个文件至「待提交」',
      '忽略',
      '贮藏 2 个文件上的更改',
      '---',
      '放弃 2 个文件的更改…',
    ]);
    // 恰好两条线 = 三组；且都不在首尾
    expect(node.querySelectorAll('.menu-sep')).toHaveLength(2);
    expectSepsBetweenRows(node);
    // 唯一一处红色在最后一行
    const last = [...node.children].at(-1) as HTMLElement;
    expect(last.getAttribute('data-danger')).toBe('1');
  });

  it('文件行三组：查看与打开 → 主用途 → 放弃（danger 置底）', async () => {
    const mock = installMockGit({ files: [change('src/a.ts', false)] });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    useAppStore.setState({ sel: ['src/a.ts'] });
    render(<ChangeContextMenu x={10} y={20} path="src/a.ts" onClose={() => undefined} />);

    const node = document.querySelector('.menu-ctx') as HTMLElement;
    expect(menuRows(node)).toEqual([
      '打开目录',
      '打开文件',
      '---',
      '添加 1 个选中文件至「待提交」',
      '忽略',
      '贮藏 1 个选中文件的更改',
      '---',
      '放弃 1 个选中文件的更改…',
    ]);
    expect(node.querySelectorAll('.menu-sep')).toHaveLength(2);
    expectSepsBetweenRows(node);
    expect(([...node.children].at(-1) as HTMLElement).getAttribute('data-danger')).toBe('1');
    // 只是排线，不发任何写命令
    expect(mock.count('ignore_paths')).toBe(0);
  });

  it('文件行「打开目录 / 打开文件」→ open_in_shell 拿到的是父目录 / 文件本身', async () => {
    const mock = installMockGit({ files: [change('src/a.ts', false)] });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    useAppStore.setState({ sel: ['src/a.ts'] });

    const first = render(
      <ChangeContextMenu x={10} y={20} path="src/a.ts" onClose={() => undefined} />,
    );
    await userEvent.click(screen.getByText('打开目录'));
    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(1);
    });
    expect(String(mock.lastArgs('open_in_shell')?.['path'] ?? '')).toMatch(/fake-repo[\\/]src$/);
    expect(mock.lastArgs('open_in_shell')?.['kind']).toBe('dir');
    first.unmount();

    render(<ChangeContextMenu x={10} y={20} path="src/a.ts" onClose={() => undefined} />);
    await userEvent.click(screen.getByText('打开文件'));
    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(2);
    });
    // 目标仍是**文件**（后端 `openFile` 按文件判存在性）
    expect(String(mock.lastArgs('open_in_shell')?.['path'] ?? '')).toMatch(/fake-repo[\\/]src[\\/]a\.ts$/);
    expect(mock.lastArgs('open_in_shell')?.['kind']).toBe('openFile');
  });

  it('根下文件（`a.ts`）的「打开目录」退化成仓库根，不是空串', async () => {
    const mock = installMockGit({ files: [change('a.ts', false)] });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    useAppStore.setState({ sel: ['a.ts'] });
    render(<ChangeContextMenu x={10} y={20} path="a.ts" onClose={() => undefined} />);

    expect(screen.getByText('打开目录').closest('button')?.getAttribute('data-tip')).toBe(
      '在文件管理器中打开仓库根目录',
    );

    await userEvent.click(screen.getByText('打开目录'));
    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(1);
    });
    expect(String(mock.lastArgs('open_in_shell')?.['path'] ?? '')).toMatch(/fake-repo$/);
  });
});

describe('目录右键 · 动作只影响该目录', () => {
  it('点「添加 2 个文件至「待提交」」→ 只把该目录下两个文件放进同一条批量命令', async () => {
    const mock = await openWithDirs();
    renderDirMenu('src');

    await userEvent.click(screen.getByText('添加 2 个文件至「待提交」'));

    await waitFor(() => {
      expect(mock.count('stage_files')).toBe(1);
    });
    expect(mock.count('stage_file')).toBe(0);
    const staged = (mock.lastArgs('stage_files')?.['files'] as string[] | undefined) ?? [];
    // 参数是文件相对路径，且都落在 src/ 下
    expect(staged).toHaveLength(2);
    for (const filePath of staged) {
      expect(filePath).toMatch(/^src\//);
    }
  });

  it('「打开目录」传的是子目录，不是仓库根', async () => {
    const mock = await openWithDirs();
    renderDirMenu('src');

    await userEvent.click(screen.getByText('打开目录'));

    await waitFor(() => {
      expect(mock.count('open_in_shell')).toBe(1);
    });
    // 拼出来是「仓库路径/src」，而不是原样的仓库路径
    expect(String(mock.lastArgs('open_in_shell')?.['path'] ?? '')).toMatch(/fake-repo[\\/]src$/);
  });
});
