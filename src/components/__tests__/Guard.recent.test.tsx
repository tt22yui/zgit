// @vitest-environment jsdom
/**
 * 欢迎页「最近打开的项目」（v0.3.17 · 计划第 2 条）。
 *
 * 只验与用户直接相关的那几条（排序 / 截断 / 失效 / 点击走哪条路），几何与配色在
 * `lib/recent.test.ts` 与 `styles.css` 里；页面装配（标题栏、三张动作卡）在
 * `GuardLayout.test.tsx`，这里不重复。
 *
 * 直接渲染 `FirstRunScreen` 而不是整个 `<App/>`：这一组用例关心的是**这一块**
 * 在给定 store 状态下长什么样，不需要启动流程参与。
 *
 * v0.3.17 修：`invoke` 原来一律返回 `undefined`，于是点「最近项目」之后
 * `ipc.open_repo` 也给出 `undefined` → `addTab(undefined)` 里读 `.path` 抛错，
 * 变成一个**没人 await 的 floating rejection**（全量用例全过、但 vitest 退出码是 1）。
 * 现在按命令给返回值：`open_repo` 给一份**形状正确的最小快照**（只填 `addTab` 真正
 * 读到的字段），`list_recent_repos` 给空数组，其余仍是 `undefined`。
 * 没有用 `catch(() => {})` 兜 —— 那会把「打开仓库失败」这条路径一起静音。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * `open_repo` 的返回值（`RepoSnapshot` 的最小可用形状）。
 *
 * 字段按 `addTab()` 真正读到的补齐：`path`（`sameRepo` / 标签键）、`name`（标签名）、
 * `changeCount`（脏点）、`currentBranch` + `headHash`（`defaultFilterOf` 选默认筛选）。
 * 路径与名字由命令参数回填，这样点哪一行都能对上。
 */
const coreMock = vi.hoisted(() => ({
  snapshot: {
    path: 'D:/work/project-0',
    name: 'project-0',
    gitVersion: '2.43.0',
    currentBranch: 'main',
    detached: false,
    headHash: 'abc1234',
    ahead: 0,
    behind: 0,
    hasRemote: false,
    remotes: [] as string[],
    remoteUrls: {} as Record<string, string>,
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args?: { path?: string }) => {
    if (cmd === 'open_repo') {
      const path = args?.path ?? coreMock.snapshot.path;
      const name = path.split(/[\\/]/).filter((part) => part !== '').pop() ?? path;
      return { ...coreMock.snapshot, path, name };
    }
    if (cmd === 'list_recent_repos') {
      return [];
    }
    return undefined;
  }),
}));

import { FirstRunScreen } from '../Guard';
import { TooltipLayer } from '../Tooltip';
import { DEFAULT_PREFS } from '../../lib/prefs';
import type { RecentRepo } from '../../lib/types';
import { useAppStore } from '../../store';

/** 12 条记录，时间从新到旧（r11 最新）。 */
function recents(count: number): RecentRepo[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `D:/work/project-${index}`,
    name: `project-${index}`,
    exists: true,
    dirty: null,
    openedAt: `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00Z`,
  }));
}

/** 重置到「有 git、没有仓库」的稳定初态。 */
function setup(over: { repos?: RecentRepo[]; prefsLimit?: number } = {}): void {
  useAppStore.setState({
    repo: null,
    repoError: null,
    repoLoading: false,
    recentRepos: over.repos ?? [],
    git: { found: true, version: 'git version 2.43.0', exePath: 'C:/Program Files/Git/cmd/git.exe' },
    toasts: [],
    // 点「正常项」会真的走完 `openRepo`（打进 openTabs），所以标签现场也要清干净
    openTabs: [],
    activeTab: null,
    tabMeta: {},
    perRepo: {},
    /*
     * `prefs.recentLimit` 仍然写在偏好里（老 prefs 兼容），但**界面不再读它** ——
     * 条数固定 8（`RECENT_LIMIT_FIXED`）。这里故意留一个和 8 不同的值，
     * 用来证明「设置里的旧值不再影响这一页」。
     */
    prefs: {
      ...DEFAULT_PREFS,
      recentLimit: over.prefsLimit ?? DEFAULT_PREFS.recentLimit,
    },
  });
}

/** 渲染后所有可见行的仓库名（按 DOM 顺序 = 列表顺序）。 */
function rowNames(): string[] {
  return [...document.querySelectorAll('.fr-recent-name')].map((node) => node.textContent ?? '');
}

/** `invoke` 的调用记录（用来断言「走的是既有打开流程」）。 */
async function invokeMock(): Promise<ReturnType<typeof vi.fn>> {
  const core = await import('@tauri-apps/api/core');
  return vi.mocked(core.invoke) as unknown as ReturnType<typeof vi.fn>;
}

beforeEach(() => {
  setup();
  vi.clearAllMocks();
});

describe('最近项目 · 空态', () => {
  it('一条都没有 → 原样保留那句信任说明，不渲染空列表骨架', () => {
    render(<FirstRunScreen error={null} />);
    expect(document.querySelector('.fr-recent')).toBeNull();
    const copy = document.querySelector('.first-run-d');
    expect(copy?.textContent).toContain('没有账号');
    expect(copy?.textContent).toContain('没有云端索引');
  });
});

describe('最近项目 · 条数与顺序', () => {
  it('1~5 条全显示，按最近打开时间倒序', () => {
    setup({ repos: recents(3) });
    render(<FirstRunScreen error={null} />);
    expect(rowNames()).toEqual(['project-2', 'project-1', 'project-0']);
    // 列表替换掉了空态那句说明（C12：替换，不是叠在下面）
    expect(document.querySelector('.first-run-d')).toBeNull();
  });

  it('12 条 + 固定 8 条 → 只显示 8 条，并标出总数（用户不会以为记录被删）', () => {
    setup({ repos: recents(12) });
    render(<FirstRunScreen error={null} />);
    expect(rowNames()).toHaveLength(8);
    expect(rowNames()[0]).toBe('project-11');
    expect(document.querySelector('.fr-recent-n')?.textContent).toBe('8 / 12');
  });

  it('条数固定 8 条，不受 prefs.recentLimit 影响（设置项已删）', () => {
    // 老 prefs 里留着 3 / 10 这两个值也不能改变这一页 —— 界面只认 `RECENT_LIMIT_FIXED`
    for (const prefsLimit of [3, 10]) {
      setup({ repos: recents(12), prefsLimit });
      const view = render(<FirstRunScreen error={null} />);
      expect(rowNames(), `prefs.recentLimit=${prefsLimit}`).toHaveLength(8);
      view.unmount();
    }
  });

  it('不足 8 条 → 有几条显示几条，且不报「N / 更多」', () => {
    setup({ repos: recents(3) });
    render(<FirstRunScreen error={null} />);
    expect(rowNames()).toHaveLength(3);
    // 全部都显示了就不给「3 / 3」这种冗余信息
    expect(document.querySelector('.fr-recent-n')?.textContent).toBe('3');
  });

  it('每条都给出完整路径（次要色那一行）与最近时间；气泡是全路径', async () => {
    setup({ repos: recents(1) });
    // v0.5：悬停提示改自绘气泡，断言从原生 `title` 改成气泡主行
    render(
      <>
        <FirstRunScreen error={null} />
        <TooltipLayer />
      </>,
    );
    expect(document.querySelector('.fr-recent-path')?.textContent).toBe('D:/work/project-0');
    const row = document.querySelector('.fr-recent-row') as HTMLElement;
    expect(row.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(row);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        'D:/work/project-0',
      );
    });
    expect(document.querySelector('.fr-recent-when')?.textContent).not.toBe('');
  });
});

describe('最近项目 · 点击', () => {
  it('正常项 → 走既有打开流程：`open_repo` 带上该路径，并把标签建出来', async () => {
    setup({ repos: recents(2) });
    render(<FirstRunScreen error={null} />);
    const invoke = await invokeMock();
    fireEvent.click(document.querySelectorAll('.fr-recent-row')[1] as HTMLElement);

    /*
     * 打开流程的契约在 docs/14 §3.4.1 变了：**先探测再打开**。
     *
     * 所以这里钉两条，而不是只钉 `open_repo`：
     * ① 第一条 IPC 必须是 `probe_vcs` 且带对路径 —— 谁把探测挪到后面，这条会立刻红；
     * ② 探测结果不是 svn 时仍走原来的 `open_repo`，路径一字不差。
     *
     * `waitFor` 是必须的（不是为了让测试通过）：`openRepo` 多了一次 `await probeVcs`，
     * `open_repo` 因此在**之后**的微任务里才发出。原来那条同步断言之所以成立，
     * 靠的正是「open_repo 是函数体里第一个 await」——顺序一变，同步断言就必然读不到。
     */
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('open_repo', { path: 'D:/work/project-0' });
    });
    expect(invoke).toHaveBeenNthCalledWith(1, 'probe_vcs', { path: 'D:/work/project-0' });
    /*
     * 断言到「标签真的建出来了」为止，而不只是「发了那条 IPC」——
     * 这样这条用例同时守住 mock 的形状：`open_repo` 返回 `undefined` 时
     * `addTab` 会在读 `.path` 处抛错，标签永远建不出来（那次异常就是之前
     * 那个 Unhandled Rejection 的来源）。
     */
    await waitFor(() => {
      expect(useAppStore.getState().openTabs).toEqual(['D:/work/project-0']);
    });
    expect(useAppStore.getState().tabMeta['D:/work/project-0']?.name).toBe('project-0');
  });

  it('失效项：仍然显示、标「已失效」，点击给 toast 且**不**调 `open_repo`', async () => {
    const dead: RecentRepo = {
      path: 'D:/work/gone',
      name: 'gone',
      exists: false,
      dirty: null,
      openedAt: '2026-11-12T09:00:00Z',
    };
    setup({ repos: [dead, recents(1)[0] as RecentRepo] });
    render(
      <>
        <FirstRunScreen error={null} />
        <TooltipLayer />
      </>,
    );

    // 记录必须还在：静默消失会被读成「应用弄丢了我的记录」
    expect(rowNames()).toEqual(['gone', 'project-0']);
    const deadRow = document.querySelectorAll('.fr-recent-row')[0] as HTMLElement;
    expect(deadRow.className).toContain('is-dead');
    expect(deadRow.textContent).toContain('已失效');
    // v0.5：原因改由自绘气泡承载
    expect(deadRow.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(deadRow);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        '目录不存在：D:/work/gone',
      );
    });

    const invoke = await invokeMock();
    fireEvent.click(deadRow);
    expect(invoke).not.toHaveBeenCalledWith('open_repo', expect.anything());

    const toasts = useAppStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe('warn');
    expect(toasts[0]?.title).toContain('gone');
    expect(toasts[0]?.sub).toBe('D:/work/gone');

    // 欢迎页不崩、也不被换成报错：那一页还在原位
    expect(document.querySelector('.first-run')).not.toBeNull();
    expect(screen.getByText('从哪个仓库开始？')).toBeInTheDocument();
  });
});
