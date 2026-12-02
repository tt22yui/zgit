// @vitest-environment jsdom
/**
 * E 区详情面板「文件清单」行右键菜单（v0.3.17，三段式）。
 *
 * 计划第 4 条：变更 / 历史右侧的文件清单加了右键菜单，两项 ——「打开目录」与「打开文件」。
 * 这份用例守的是**接线**（后端命令表另有 Rust 单测）：
 *
 * 1. 右键文件名那一行 → `menu.kind === 'detailFileCtx'`，菜单只有两项且**无分隔线**
 *    （分组留给后续批次，现在不提前做）；
 * 2. 「打开目录」→ `open_in_shell { kind: 'reveal', path: <仓库根/文件>, program: null }`；
 * 3. 「打开文件」→ `kind: 'openFile'`；
 * 4. 多文件时**作用于被右键的那一行**（不是第一行、也不是选中行）；
 * 5. 贮藏详情同样能右键（本组件的三处提前返回里有两处带文件清单）；
 * 6. 两种 kind 都**忽略**设置里配的编辑器（后端 `resolute_kind` 的同一条判据）。
 *
 * 决策点（已与主理人确认口径）：菜单项「打开目录」接的是新 kind `reveal`
 * —— 它在 Windows 上是 `explorer /select,"<path>"`、macOS 上 `open -R`，
 * 即「打开目录并选中这个文件」；Linux 后端退回打开目录，与文案一致。
 * 旧写法「前端 dirname + `openInShell('dir')`」做不到「选中文件」，已被它取代。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DetailPanel } from '../DetailPanel';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { CommitDetail } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';
const HEAD_HASH = '9b43b16aa';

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
    view: 'history',
    commit: null,
    stash: null,
    sel: [],
    anchor: null,
    activeFile: null,
    busy: null,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    menu: null,
    overlay: null,
    toasts: [],
    commitDetail: null,
    stashDetail: null,
    detailLoading: false,
  });
}

/** 打开假仓库并选中 HEAD 提交（详情默认带 1 个文件）。 */
async function openHistory(): Promise<MockGit> {
  const mock = installMockGit({});
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
    useAppStore.getState().setView('history');
    await useAppStore.getState().selectCommit(HEAD_HASH);
  });
  return mock;
}

/**
 * 把提交详情的文件清单换成 `paths`（多文件行）。
 *
 * 为什么不给 `installMockGit` 加一个 `commitFiles` 选项：这一条只是「列表里有几行」，
 * 直接改 store 里那份详情最省事，也不用动别的用例共享的假后端。
 */
function setCommitFiles(paths: readonly string[]): void {
  const detail = useAppStore.getState().commitDetail;
  if (detail === null) {
    throw new Error('详情还没读回来');
  }
  const next: CommitDetail = {
    ...detail,
    files: paths.map((path) => change(path, false) as CommitDetail['files'][number]),
  };
  useAppStore.setState({ commitDetail: next });
}

/** 右键 `.d-files .d-file` 的第 `index` 行。 */
function contextRow(container: HTMLElement, index = 0): void {
  const rows = [...container.querySelectorAll('.d-files .d-file')];
  const row = rows[index];
  if (row === undefined) {
    throw new Error(`没有第 ${index} 个文件行`);
  }
  fireEvent.contextMenu(row, { clientX: 120, clientY: 160 });
}

beforeEach(() => {
  reset();
});

describe('详情文件清单 · 右键菜单两项', () => {
  it('右键文件行 → 菜单是「查看历史 / 打开目录 / 打开文件」，无分隔线', async () => {
    await openHistory();
    const { container } = render(<DetailPanel />);

    contextRow(container);

    expect(useAppStore.getState().menu?.kind).toBe('detailFileCtx');
    expect(useAppStore.getState().menu?.path).toBe('src/App.tsx');
    // 坐标原样带过去（浮层自己 clamp，这里只保证「没丢」）
    expect(useAppStore.getState().menu?.x).toBe(120);
    expect(useAppStore.getState().menu?.y).toBe(160);

    const items = [...container.querySelectorAll('.menu-ctx .menu-item')];
    expect(items.map((item) => item.textContent)).toEqual([
      '查看历史',
      '打开目录',
      '打开文件',
    ]);
    // 分组统一在后续批次梳理：现在两项之间**没有**分隔线
    expect(container.querySelector('.menu-ctx .menu-sep')).toBeNull();
  });

  it('「打开目录」→ open_in_shell 收到 reveal + 仓库根拼出的文件路径', async () => {
    const mock = await openHistory();
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));

    expect(mock.count('open_in_shell')).toBe(1);
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: `${REPO}/src/App.tsx`,
      kind: 'reveal',
      program: null,
    });
    // 点完菜单必须关掉（与其它 8 处右键入口一致）
    expect(useAppStore.getState().menu).toBeNull();
  });

  it('「打开文件」→ open_in_shell 收到 openFile', async () => {
    const mock = await openHistory();
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开文件'));

    expect(mock.count('open_in_shell')).toBe(1);
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: `${REPO}/src/App.tsx`,
      kind: 'openFile',
      program: null,
    });
    expect(useAppStore.getState().menu).toBeNull();
  });

  it('多文件行：菜单作用于**被右键的那一行**，不是第一行', async () => {
    const mock = await openHistory();
    setCommitFiles(['src/App.tsx', 'docs/说明.md']);
    const { container } = render(<DetailPanel />);

    contextRow(container, 1);
    expect(useAppStore.getState().menu?.path).toBe('docs/说明.md');

    await userEvent.click(screen.getByText('打开目录'));
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: `${REPO}/docs/说明.md`,
      kind: 'reveal',
    });
  });

  it('单文件行照常（不额外加重、菜单不变）', async () => {
    await openHistory();
    const { container } = render(<DetailPanel />);

    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(1);
    contextRow(container);
    expect(container.querySelectorAll('.menu-ctx .menu-item')).toHaveLength(3);
  });

  it('贮藏详情的文件行同样能右键（两处文件清单都接上了）', async () => {
    const mock = installMockGit({
      stashes: [
        {
          index: 0,
          msg: 'WIP: 试试贮藏',
          branch: 'main',
          base: '9b43b16a',
          ts: '2024-05-01T10:00:00+08:00',
          fileCount: 1,
        },
      ],
    });
    await act(async () => {
      await useAppStore.getState().openRepo(REPO);
      await useAppStore.getState().selectStash(0);
    });
    const { container } = render(<DetailPanel />);

    contextRow(container);
    expect(useAppStore.getState().menu?.path).toBe('src/old.ts');

    await userEvent.click(screen.getByText('打开文件'));
    expect(mock.lastArgs('open_in_shell')).toMatchObject({
      path: `${REPO}/src/old.ts`,
      kind: 'openFile',
      program: null,
    });
  });

  it('两种 kind 都忽略设置里配的编辑器（program 仍是 null）', async () => {
    const mock = await openHistory();
    // 设置里配了一个具体编辑器：旧三种 kind 会把它传下去，文件类 kind 不该传
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, editorPath: 'C:/Tools/notepad.exe' },
    });
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开文件'));
    expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));
    expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();
    expect(mock.count('open_in_shell')).toBe(2);
  });

  it('Esc 关闭菜单（浮层的统一行为，不另写一套）', async () => {
    await openHistory();
    const { container } = render(<DetailPanel />);

    contextRow(container);
    expect(container.querySelector('.menu-ctx')).not.toBeNull();

    await userEvent.keyboard('{Escape}');
    expect(useAppStore.getState().menu).toBeNull();
    expect(container.querySelector('.menu-ctx')).toBeNull();
  });
});

/* ============== v0.3.17：reveal 失败 → 退回「只打开目录」（兜底） ============== */

/**
 * 详情面板列的常常是**历史提交里的**文件：它可能早就被删 / 被改名，工作区里根本不存在。
 * 这时 `reveal`（要求文件存在才能 `/select`）会回 `PATH_MISSING`，正确做法是退回
 * 「只打开目录」，而不是弹一个错误让用户自己去找。
 *
 * 四条边界一起钉住：兜底确实发生（且只一次）、目录算得对、其它错误码不兜底、
 * `openFile` 不兜底（它没有「目录」这个降级目标）。
 */
describe('详情文件清单 · reveal 的 dir 兜底', () => {
  /** 取 `open_in_shell` 的全部入参（按调用顺序）。 */
  function shellCalls(mock: MockGit): Array<Record<string, unknown>> {
    return mock.calls
      .filter((call) => call.cmd === 'open_in_shell')
      .map((call) => call.args ?? {});
  }

  it('文件不在工作区（PATH_MISSING）→ 用 dirName + dir 重试一次「只打开目录」', async () => {
    const mock = await openHistory();
    mock.failOnce('open_in_shell', 'PATH_MISSING');
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));

    const calls = shellCalls(mock);
    expect(calls).toHaveLength(2);
    // 第一次是本意（reveal 选中这个文件），第二次是降级（打开它所在的目录）
    expect(calls[0]).toMatchObject({ path: `${REPO}/src/App.tsx`, kind: 'reveal' });
    /*
     * 降级那次走的是既有 `dir` kind —— 它**尊重设置里选的文件管理器**（默认是
     * 系统 explorer，所以这里与 `prefs.filesMgrPath` 对齐，而不是写死 null）。
     * `reveal` 自己则忽略该设置（`/select,` 只有 explorer 认）。
     */
    const dirProgram = useAppStore.getState().prefs.filesMgrPath.trim();
    expect(calls[1]).toMatchObject({
      path: `${REPO}/src`,
      kind: 'dir',
      program: dirProgram === '' ? null : dirProgram,
    });
    // 降级成功是 INFO 且说清「没选中」，不是错误
    expect(useAppStore.getState().toasts[0]?.kind).toBe('info');
    expect(useAppStore.getState().toasts[0]?.title).toBe('已打开目录');
    expect(useAppStore.getState().toasts[0]?.sub).toContain(`${REPO}/src`);
    expect(useAppStore.getState().toasts[0]?.sub).toContain('不在工作区');
  });

  it('文件在仓库根时兜底打开仓库根（相对目录为空串，不拼出 `/`）', async () => {
    const mock = await openHistory();
    setCommitFiles(['README.md']);
    mock.failOnce('open_in_shell', 'PATH_MISSING');
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));

    expect(shellCalls(mock)[1]).toMatchObject({ path: REPO, kind: 'dir' });
  });

  it('兜底也失败 → 只报第二个错误，不再重试第三次', async () => {
    const mock = await openHistory();
    mock.failTimes('open_in_shell', 2, 'PATH_MISSING');
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));

    expect(shellCalls(mock)).toHaveLength(2);
    const toast = useAppStore.getState().toasts[0];
    expect(toast?.kind).toBe('error');
    // 只报第二个动作的失败，不把两次的错误拼成一句黑话
    expect(toast?.title).toBe('打开目录失败');
  });

  it('其它错误码（比如 explorer 起不来）不兜底：目录打得开也说明不了这件事', async () => {
    const mock = await openHistory();
    mock.failOnce('open_in_shell', 'GIT_FAILED');
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开目录'));

    expect(shellCalls(mock)).toHaveLength(1);
    expect(useAppStore.getState().toasts[0]?.kind).toBe('error');
    expect(useAppStore.getState().toasts[0]?.title).toBe('本机打开失败');
  });

  it('openFile 的 PATH_MISSING 不兜底（它没有「打开目录」这个降级目标）', async () => {
    const mock = await openHistory();
    mock.failOnce('open_in_shell', 'PATH_MISSING');
    const { container } = render(<DetailPanel />);

    contextRow(container);
    await userEvent.click(screen.getByText('打开文件'));

    expect(shellCalls(mock)).toHaveLength(1);
    expect(useAppStore.getState().toasts[0]?.kind).toBe('error');
    expect(useAppStore.getState().toasts[0]?.title).toBe('本机打开失败');
  });
});
