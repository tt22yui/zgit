// @vitest-environment jsdom
/**
 * v0.3 store 会话层（T08 / §5.4 / §5.6）。
 *
 * 覆盖：
 * 1. `openRepo` 建标签并激活；重复打开同一仓库只切标签、不重复 `open_repo`；
 * 2. 切标签保存 / 恢复界面现场（草稿一字不差、视图与开关保持）；
 * 3. `closeTab` 的邻居激活规则 + 只剩 1 张时拒绝；
 * 4. 批量暂存串行调用次数 = 选中数；`discardFiles` 传的 files 与 `sel` 一致；
 * 5. 异步竞态守卫：响应回来时 `activeTab` 已换 → 丢弃。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { CUSTOM_KEY } from './lib/tools';
import { useAppStore } from './store';
import type { TabMeta } from './lib/tabs';
import type { RepoSnapshot } from './lib/types';

let mock: MockGit;

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    menu: null,
    busy: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    toasts: [],
    pendingStage: null,
    committing: false,
    recentRepos: [],
  });
}

async function openA(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/repo-a');
  });
}

async function openB(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/repo-b');
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
});

describe('store · 多仓库会话', () => {
  it('openRepo 建标签并激活；重复打开只切标签', async () => {
    await openA();
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
    expect(mock.count('open_repo')).toBe(1);

    await openB();
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b');

    // 再开 A：只切换，不再调 open_repo
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/repo-a');
    });
    expect(mock.count('open_repo')).toBe(2);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
  });

  it('切标签保存 / 恢复现场：草稿与视图保持；开关跟全局偏好走', async () => {
    await openA();
    act(() => {
      const state = useAppStore.getState();
      state.setMsg('feat: A 的草稿 ✍️');
      state.setView('changes');
      state.setPushAfter(false);
      state.setSideQuery('ota');
    });
    // 偏好是唯一真相：改一次即全局生效（并落盘）
    expect(useAppStore.getState().prefs.pushAfter).toBe(false);

    await openB();
    expect(useAppStore.getState().msg).toBe('');
    expect(useAppStore.getState().view).toBe('history');
    // 新标签也从偏好取（不是硬编码默认值）
    expect(useAppStore.getState().pushAfter).toBe(false);

    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    // switchTab 是同步换值（刷新在后台），立刻就能读到现场
    expect(useAppStore.getState().msg).toBe('feat: A 的草稿 ✍️');
    expect(useAppStore.getState().view).toBe('changes');
    // 快照里同值，但真正来源是偏好（见 tabs.restorePatch 的用例）
    expect(useAppStore.getState().pushAfter).toBe(false);
    expect(useAppStore.getState().sideQ).toBe('ota');
  });

  it('busy 时也能切标签（v0.5：忙碌按仓库隔离，不再拒绝导航）', async () => {
    await openA();
    await openB();
    act(() => {
      useAppStore.setState({ busy: { kind: 'push', label: '推送中', path: 'D:/tmp/repo-b' } });
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
    expect(
      useAppStore.getState().toasts.some((toast) => toast.title.includes('正在执行写操作')),
    ).toBe(false);
  });

  it('closeTab：关闭当前中间标签 → 激活右邻居；只剩 1 张时关掉进空态', async () => {
    await openA();
    await openB();
    act(() => {
      useAppStore.getState().closeTab('D:/tmp/repo-b');
    });
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');

    // 只剩 1 张 → **允许关闭**（CLS-01③：以前这里是个死按钮），关完进空态（§2.3）
    act(() => {
      useAppStore.getState().closeTab('D:/tmp/repo-a');
    });
    const state = useAppStore.getState();
    expect(state.openTabs).toEqual([]);
    expect(state.activeTab).toBeNull();
    expect(state.repo).toBeNull();
    // `repoLoading` 必须 false，否则 Guard 显示的是加载动画而不是起始页
    expect(state.repoLoading).toBe(false);
  });

  it('后端把路径归一化成另一个拼写时，沿用已有标签的原样拼写（activeTab 必在 openTabs 里）', async () => {
    // `D:/tmp/alias-in` 被后端归一化成 **同一仓库的另一个拼写** `D:\tmp\Repo-A`
    //（反斜杠 + 大小写都变了）。
    // 注意：这里的「另一个拼写」是本用例唯一的杀伤力来源——若 alias 直接返回
    // `D:/tmp/repo-a`（与已有标签完全同串），`key = snapshot.path` 与
    // `key = existing` 会算出同一个字符串，把 `addTab` 改回「用新拼写当键」也不会变红
    //（QA 复核实测：那样改完 17 例依旧全绿）。
    mock = installMockGit({
      files: [],
      alias: { 'D:/tmp/alias-in': 'D:\\tmp\\Repo-A' },
    });
    await openA();
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a']);

    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/alias-in');
    });

    const state = useAppStore.getState();
    // 关键不变量：只有一张标签，且 activate 用的就是它在 openTabs 里的原样拼写
    expect(state.openTabs).toEqual(['D:/tmp/repo-a']);
    expect(state.activeTab).toBe('D:/tmp/repo-a');
    expect(state.openTabs).toContain(state.activeTab as string);
    expect(Object.keys(state.perRepo)).toEqual(['D:/tmp/repo-a']);
  });

  it('每个标签的 log 互不串味（切回来仍是各自的提交）', async () => {
    await openA();
    const logA = useAppStore.getState().log.map((item) => item.hash);
    expect(logA.length).toBeGreaterThan(0);

    await openB();
    expect(useAppStore.getState().log.map((item) => item.hash)).toEqual(logA);

    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    expect(useAppStore.getState().log.map((item) => item.hash)).toEqual(logA);
  });
});

describe('store · 批量动作', () => {
  it('stageSelected 走一次批量命令（不是「选中几个就几个 IPC」）', async () => {
    await openA();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
      useAppStore.getState().selectChange('src/b.ts', 'toggle');
      await useAppStore.getState().stageSelected();
    });
    /*
     * 回归红线：逐个调 `stage_file` 时，每个文件背后是一次 `git add` **加一次
     * `git status -uall`** —— 195 个改动的仓库上多选暂存会卡到分钟级。
     */
    expect(mock.count('stage_files')).toBe(1);
    expect(mock.count('stage_file')).toBe(0);
    expect(mock.lastArgs('stage_files')?.['files']).toEqual(['src/a.ts', 'src/b.ts']);
    expect(useAppStore.getState().status?.stagedCount).toBe(2);
  });

  it('discardFiles 传的 files 与 sel 一致（并把 origPath 一起带上）', async () => {
    await openA();
    await act(async () => {
      useAppStore.setState({
        status: {
          changes: [
            { path: 'src/new.ts', origPath: 'src/old.ts', status: 'R', add: 1, del: 1, binary: false, staged: false },
            change('src/b.ts', false),
          ],
          stagedCount: 0,
          unstagedCount: 2,
        },
      });
      useAppStore.getState().selectChange('src/new.ts', 'single');
      await useAppStore.getState().discardFiles(['src/new.ts']);
    });
    expect(mock.lastArgs('restore_files')).toEqual({
      path: 'D:/tmp/repo-a',
      files: ['src/old.ts', 'src/new.ts'],
    });
    expect(useAppStore.getState().sel).toEqual([]);
  });

  it('stashSelected 的消息是 `WIP on <分支>: N 个文件`（目录右键也走这条）', async () => {
    await openA();
    await act(async () => {
      useAppStore.getState().selectChange('src/a.ts', 'single');
      await useAppStore.getState().stashSelected();
    });
    expect(mock.lastArgs('stash_push_paths')).toMatchObject({
      path: 'D:/tmp/repo-a',
      files: ['src/a.ts'],
      // v0.3.0：去掉「选中」二字 —— 目录右键传进来的那批并不是用户选中的
      message: 'WIP on main: 1 个文件',
    });
  });
});

describe('store · 异步竞态守卫（§5.6）', () => {
  it('响应回来时 activeTab 已换 → 丢弃，不写扁平切片', async () => {
    await openA();
    const before = useAppStore.getState().log;

    // 人为制造「仓库是 A、激活标签是 B」的中间态，再触发一次读
    const repoA = useAppStore.getState().repo as RepoSnapshot;
    act(() => {
      useAppStore.setState({ activeTab: 'D:/tmp/other', repo: repoA });
    });
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });

    expect(useAppStore.getState().log).toBe(before);
  });
});

/* ============ busy 按仓库隔离：写操作期间放开导航（v0.5） ============ */

describe('store · 写操作期间的导航（busy 按仓库隔离）', () => {
  /** A 仓库正在「推送中」 */
  const PUSH_A = { kind: 'push' as const, label: '推送中', path: 'D:/tmp/repo-a' };

  it('A 推送中打开 B：能建标签并切到 B（不再被 busy 拦住）', async () => {
    await openA();
    await act(async () => {
      useAppStore.setState({ busy: PUSH_A });
    });

    let error: unknown = 'not-set';
    await act(async () => {
      error = await useAppStore.getState().openRepo('D:/tmp/repo-b');
    });

    expect(error).toBeNull(); // 不再返回 BUSY
    expect(mock.count('open_repo')).toBe(2);
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b']);
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-b');
    // busy 仍是 A 的那次推送（既没被覆盖也没被清掉）
    expect(useAppStore.getState().busy).toEqual(PUSH_A);
  });

  it('A 推送中切标签正常；但关掉**正在写**的那个仓库被 CLS-05 拦下', async () => {
    await openA();
    await openB();
    await act(async () => {
      useAppStore.setState({ busy: { ...PUSH_A, path: 'D:/tmp/repo-b' } });
    });

    // 切标签仍允许（既有不变量不变）
    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    expect(useAppStore.getState().activeTab).toBe('D:/tmp/repo-a');
    expect(
      useAppStore.getState().toasts.some((toast) => toast.title.includes('正在执行写操作')),
    ).toBe(false);

    // 关掉「正在推送」的 b：CLS-05 禁用，标签留着并说明原因
    let closed = true;
    act(() => {
      closed = useAppStore.getState().closeTab('D:/tmp/repo-b');
    });
    expect(closed).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-a', 'D:/tmp/repo-b']);
    expect(useAppStore.getState().toasts.some((toast) => toast.title.includes('完成后再关闭'))).toBe(
      true,
    );

    // 关掉**没有写操作**的 a 仍然可用（busy 按仓库隔离）
    act(() => {
      useAppStore.getState().closeTab('D:/tmp/repo-a');
    });
    expect(useAppStore.getState().openTabs).toEqual(['D:/tmp/repo-b']);
  });

  it('写入口仍然拦截：busy 时 initRepo / discardFiles 被拒', async () => {
    await openA();
    await act(async () => {
      useAppStore.setState({ busy: PUSH_A });
    });

    await act(async () => {
      await useAppStore.getState().initRepo('D:/tmp/empty');
    });
    expect(mock.count('init_repo')).toBe(0);

    await act(async () => {
      await useAppStore.getState().discardFiles(['src/a.ts']);
    });
    expect(mock.count('restore_files')).toBe(0);
    expect(useAppStore.getState().busy).toEqual(PUSH_A); // 没被覆盖成 restore
    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('正在执行写操作，等它结束再试');
  });

  it('写完成时人已切走：目标标签打 stale、toast 带仓库名、数据不乱写到当前仓库', async () => {
    // A 有 ahead=1，push 会成功
    mock = installMockGit({ files: [], ahead: 1 });
    await openA();
    await openB();
    // push 只作用于「当前仓库」→ 先切回 A，再在 push 的 await 期间切到 B
    await act(async () => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });

    await act(async () => {
      const pushPromise = useAppStore.getState().syncPush(); // A 的推送
      useAppStore.getState().switchTab('D:/tmp/repo-b'); // ipc 还没返回就切走
      await pushPromise;
    });

    const state = useAppStore.getState();
    expect(state.activeTab).toBe('D:/tmp/repo-b');
    // A 被标记 stale（数据可能过期）
    expect(state.tabMeta['D:/tmp/repo-a']?.stale).toBe(true);
    // 完成 toast 没丢，标题带仓库名
    const toast = state.toasts.at(-1);
    expect(toast?.title).toContain('· repo-a');
    // 当前仓库 B 的扁平切片没被 A 的结果污染
    expect(state.repo?.path).toBe('D:/tmp/repo-b');
  });

  it('切回 stale 标签：触发一次 refresh_repo 并清掉 stale', async () => {
    mock = installMockGit({ files: [], ahead: 1 });
    await openA();
    await openB();
    await act(async () => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    await act(async () => {
      const pushPromise = useAppStore.getState().syncPush();
      useAppStore.getState().switchTab('D:/tmp/repo-b');
      await pushPromise;
    });
    expect(useAppStore.getState().tabMeta['D:/tmp/repo-a']?.stale).toBe(true);

    const before = mock.count('refresh_repo');
    await act(async () => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    // 等后台收敛
    await vi.waitFor(() => {
      expect(mock.count('refresh_repo')).toBeGreaterThan(before);
      expect(useAppStore.getState().tabMeta['D:/tmp/repo-a']?.stale).toBe(false);
    });
  });
});

/* ==================== P1：忽略的 toast 口径 ==================== */

describe('store · 忽略的 toast（P1）', () => {
  it('ignoreFile：主文案不变，副文案说明「多出一条待提交的删除」', async () => {
    await openA();
    await act(async () => {
      await useAppStore.getState().ignoreFile('src/a.ts');
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已忽略 1 个文件并停止跟踪');
    expect(toast?.sub).toBe('磁盘文件仍在 · 变更列表里会多出一条待提交的删除，提交后才彻底生效');
    expect(toast?.sub).not.toContain('只是不再被 Git 跟踪');
  });

  it('ignoreExts：保留后缀信息，副文案同上', async () => {
    await openA();
    await act(async () => {
      await useAppStore.getState().ignoreExts(['.ts']);
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已忽略 2 个文件并停止跟踪');
    expect(toast?.sub).toContain('后缀为 .ts 的文件');
    expect(toast?.sub).toContain('变更列表里会多出一条待提交的删除，提交后才彻底生效');
  });

  // v0.3.17（计划第 17 条）：忽略**目录**是独立动作 —— 文案说「目录」并报出条数，
  // 传给后端的仍是同一个 `ignore_paths`（目录当一条 `files` 传，不新增 IPC）。
  it('ignoreDir：说「目录」，并报出该目录下退出索引的条数', async () => {
    await openA();
    const before = mock.count('ignore_paths');
    await act(async () => {
      await useAppStore.getState().ignoreDir('src');
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已忽略目录 src/ 并停止跟踪');
    expect(toast?.sub).toContain('2 个文件退出索引');
    expect(toast?.sub).toContain('磁盘文件仍在');
    expect(mock.count('ignore_paths')).toBe(before + 1);
    expect(mock.lastArgs('ignore_paths')?.['files']).toEqual(['src']);
    expect(mock.lastArgs('ignore_paths')?.['exts']).toEqual([]);
  });

  it('ignoreDir：空路径（根行哨兵）不发 IPC', async () => {
    await openA();
    const before = mock.count('ignore_paths');
    await act(async () => {
      await useAppStore.getState().ignoreDir('');
    });
    expect(mock.count('ignore_paths')).toBe(before);
  });
});

describe('store · 推送后刷新日志', () => {
  it('push 会重新拉日志，未推送标记随之清掉', async () => {
    // ahead=1 才会真的走 push；日志里的 unpushed 由后端按 upstream 算
    reset();
    mock = installMockGit({ ahead: 1, files: [change('src/a.ts', false)] });
    await openA();
    expect(useAppStore.getState().log.length).toBeGreaterThan(0);

    // 模拟「推送前」：当前页提交都挂着未推送标记
    act(() => {
      useAppStore.setState({
        log: useAppStore.getState().log.map((commit) => ({ ...commit, unpushed: true })),
      });
    });
    const before = mock.count('get_log');

    await act(async () => {
      await useAppStore.getState().syncPush();
    });

    const after = useAppStore.getState();
    // 关键：push 之后必须再拉一次日志，否则未推送底色会一直挂着
    expect(mock.count('get_log')).toBeGreaterThan(before);
    expect(after.log.every((commit) => commit.unpushed === false)).toBe(true);
  });
});

/* ============ v0.6：远端 tag 集合（侧栏「本地」徽标） ============ */

describe('store · remoteTags', () => {
  it('openRepo 后后台拉一次 get_remote_tags，并写进扁平切片', async () => {
    mock = installMockGit({ files: [], remoteTags: { names: ['v1'], ok: true } });
    await openA();
    // 后台补一次（不 await），轮询到它落到 state 上
    await vi.waitFor(() => {
      expect(useAppStore.getState().remoteTags).toEqual({ names: ['v1'], ok: true });
    });
    expect(mock.count('get_remote_tags')).toBe(1);
  });

  it('remoteTags 进 perRepo 快照：切走再切回同步恢复到 A 的答案', async () => {
    mock = installMockGit({
      files: [],
      remoteTagsByPath: {
        'D:/tmp/repo-a': { names: ['v1'], ok: true },
        'D:/tmp/repo-b': { names: ['b-only'], ok: true },
      },
    });
    await openA();
    await vi.waitFor(() => {
      expect(useAppStore.getState().remoteTags).toEqual({ names: ['v1'], ok: true });
    });

    await openB();
    await vi.waitFor(() => {
      expect(useAppStore.getState().remoteTags).toEqual({ names: ['b-only'], ok: true });
    });

    act(() => {
      useAppStore.getState().switchTab('D:/tmp/repo-a');
    });
    // 同步换值：不用等网络就能读回 A 的快照
    expect(useAppStore.getState().remoteTags).toEqual({ names: ['v1'], ok: true });
  });

  it('get_remote_tags 失败（离线/无 remote）：不写 toast、remoteTags 保持 null', async () => {
    mock = installMockGit({ files: [] });
    mock.failOnce('get_remote_tags', 'GIT_FAILED', 'network unreachable');
    await openA();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(useAppStore.getState().remoteTags).toBeNull();
    expect(
      useAppStore.getState().toasts.some(
        (toast) => toast.title.includes('远端') || toast.sub?.includes('remote'),
      ),
    ).toBe(false);
  });
});

/* ============ 推送所有（工具栏「推送所有」） ============ */

/**
 * `pushAll` = 当前分支的提交 + 全部本地标签，**不碰其他分支**。
 *
 * 后端在 push 之前数提交、之后数标签，合成一句 `message`；前端不重算数量，
 * 只按「有没有推出去东西」决定 ok / info。三条用例分别钉住：
 * 「什么都没有 → info」「有提交有标签 → ok + 数量文案」「失败 → error + 收 busy」。
 */
describe('store · 推送所有（pushAll）', () => {
  it('没有提交也没有标签 → info「没有需要推送的内容」，仍重拉 refs 与远端标签', async () => {
    mock = installMockGit({ files: [], ahead: 0 });
    await openA();
    await vi.waitFor(() => {
      expect(mock.count('get_remote_tags')).toBeGreaterThan(0);
    });
    const refsBefore = mock.count('get_remote_tags');

    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe('info');
    expect(toast?.title).toBe('没有需要推送的内容');
    expect(toast?.sub).toBe('远端已经是最新的');
    expect(mock.count('push_all')).toBe(1);
    // 徽标「仅本地」要立刻失效：推完必须重拉一次远端 tag 集合（与 pushTag 同款）
    expect(mock.count('get_remote_tags')).toBeGreaterThan(refsBefore);
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('有提交有标签 → ok，标题用后端合成的那句（提交数与标签数都在里面）', async () => {
    mock = installMockGit({ ahead: 2, tags: ['v1.0.0', 'v1.1.0'] });
    await openA();

    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe('ok');
    expect(toast?.title).toBe('已推送 2 个提交、2 个标签');
    expect(toast?.sub).toBe('提交和标签都已同步到远端');
    expect(mock.count('push_all')).toBe(1);
    // 不走 syncPush：pushAll 是一条独立命令
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().busy).toBeNull();
  });

  /**
   * 回归（v0.3.2）：推送所有结束后历史没刷新。
   *
   * 与 `syncPush` 的用例同形 —— 后端按 `rev-list <ref> --not <upstream>` 算 `unpushed`，
   * 推完不重拉日志，历史行的「未推送」底色就一直挂着；工具栏「撤销提交」也读这个标记。
   */
  it('pushAll 会重新拉日志，未推送标记随之清掉', async () => {
    mock = installMockGit({ ahead: 1, files: [change('src/a.ts', false)], tags: ['v1.0.0'] });
    await openA();
    expect(useAppStore.getState().log.length).toBeGreaterThan(0);

    // 模拟「推送前」：当前页提交都挂着未推送标记
    act(() => {
      useAppStore.setState({
        log: useAppStore.getState().log.map((commit) => ({ ...commit, unpushed: true })),
      });
    });
    const before = mock.count('get_log');

    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    const after = useAppStore.getState();
    expect(mock.count('get_log')).toBeGreaterThan(before);
    expect(after.log.every((commit) => commit.unpushed === false)).toBe(true);
    // 快照也要重取：首次推送会建 upstream，分支的 ahead / upstream 全变了
    expect(mock.count('refresh_repo')).toBeGreaterThan(0);
    expect(after.busy).toBeNull();
  });

  it('没有配置 remote → 只 warn，一条 IPC 都不发', async () => {
    mock = installMockGit({ hasRemote: false });
    await openA();

    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    expect(mock.count('push_all')).toBe(0);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe('warn');
    expect(toast?.title).toBe('这个仓库没有配置远程地址');
    expect(toast?.sub).toBe('推送需要先添加 remote');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('失败走 failWith：error toast「推送失败」+ busy 归零（不留转圈）', async () => {
    mock = installMockGit({ ahead: 1, tags: ['v1.0.0'] });
    await openA();
    mock.failOnce('push_all', 'GIT_FAILED', 'fatal: could not read from remote repository');

    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe('error');
    expect(toast?.title).toBe('推送失败');
    expect(toast?.sub).toContain('could not read from remote repository');
    expect(useAppStore.getState().busy).toBeNull();
  });
});

/*
 * v0.3.3：拉取结果不能只有一句「已经是最新的」。
 *
 * `commitCount === 0` 有两种含义：真的同步了，和「本地领先、只是远端没有新提交」。
 * 后者说成「已经是最新的」，用户会以为同步完了 —— 实际提交还躺在本地没推上去。
 * 拉取不推送，这件事必须在结果里说出来。
 */
describe('拉取结果文案', () => {
  it('本地领先时要说清还没推送，而不是「已经是最新的」', async () => {
    mock = installMockGit({ ahead: 3 });
    await openA();

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('远端没有新提交，本地还有没推的');
    expect(toast?.sub).toBe('本地 3 个提交还没推送');
  });

  it('真正同步完（ahead 为 0）仍然是「已经是最新的」', async () => {
    mock = installMockGit({ ahead: 0 });
    await openA();

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.title).toBe('已经是最新的');
    expect(toast?.sub).toBe('远端没有新提交');
  });
});

/*
 * v0.3.3：远端被 force push 改写的常驻标记。
 *
 * 这条事实只有在拉取那一瞬间判断得出来（`git pull` 内部的 fetch 会覆盖旧值），
 * 所以后端把它塞进 `SyncOutcome.rewrittenRefs`，前端落到状态栏常驻 ——
 * 不能做成一次性 toast，那种提示会被下一个动作直接冲掉。
 */
describe('远端历史被改写的标记', () => {
  it('拉取发现改写 → 落到 remoteRewrite，并记住是哪个仓库', async () => {
    mock = installMockGit({ ahead: 0, pullRewritten: ['origin/main'] });
    await openA();
    const path = useAppStore.getState().repo?.path ?? '';

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    expect(useAppStore.getState().remoteRewrite).toEqual({ path, refs: ['origin/main'] });
  });

  it('同一仓库下一次正常拉取 → 清掉旧标记', async () => {
    mock = installMockGit({ ahead: 0 });
    await openA();
    const path = useAppStore.getState().repo?.path ?? '';
    act(() => {
      useAppStore.setState({ remoteRewrite: { path, refs: ['origin/main'] } });
    });

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    expect(useAppStore.getState().remoteRewrite).toBeNull();
  });

  it('别的仓库的标记不归这次拉取管', async () => {
    mock = installMockGit({ ahead: 0 });
    await openA();
    act(() => {
      useAppStore.setState({ remoteRewrite: { path: 'D:/tmp/another-repo', refs: ['origin/feat'] } });
    });

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    expect(useAppStore.getState().remoteRewrite).toEqual({
      path: 'D:/tmp/another-repo',
      refs: ['origin/feat'],
    });
  });
});

/* ==================== v0.3.7：同区排序（拖动 / 菜单 / Alt+方向键共用） ==================== */

describe('store · moveTab', () => {
  const A = 'D:/a';
  const B = 'D:/b';
  const C = 'D:/c';

  function meta(name: string, group: string | null = null, pin: number | null = null): TabMeta {
    return { name, dirty: false, changeCount: 0, loaded: true, loading: false, alias: null, group, pin };
  }

  it('未分组区内换位置：只改 openTabs 的相对次序', () => {
    reset();
    useAppStore.setState({ openTabs: [A, B, C] });
    expect(useAppStore.getState().moveTab(B, A, 'before')).toBe(true);
    expect(useAppStore.getState().openTabs).toEqual([B, A, C]);
  });

  it('位置没变就返回 false，不写盘', () => {
    reset();
    useAppStore.setState({ openTabs: [A, B, C] });
    // A 已经在 B 前面，再「移到 B 之前」等于没动
    expect(useAppStore.getState().moveTab(A, B, 'before')).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual([A, B, C]);
  });

  it('组内可以换；跨组 / 跨到未分组一律拒绝（跨区等于改归属，走右键菜单）', () => {
    reset();
    useAppStore.setState({
      openTabs: [A, B, C],
      groups: ['g1'],
      tabMeta: { [A]: meta('a', 'g1'), [B]: meta('b', 'g1'), [C]: meta('c') },
    });
    // 同组内换：允许
    expect(useAppStore.getState().moveTab(A, B, 'after')).toBe(true);
    expect(useAppStore.getState().openTabs).toEqual([B, A, C]);
    // 组内 ↔ 未分组：拒绝
    expect(useAppStore.getState().moveTab(A, C, 'after')).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual([B, A, C]);
  });

  it('固定标签不参与：顺序由 pin 决定，改 openTabs 对它无效，所以直接拒绝', () => {
    reset();
    useAppStore.setState({
      openTabs: [A, B],
      tabMeta: { [A]: meta('a', null, 1), [B]: meta('b', null, 2) },
    });
    expect(useAppStore.getState().moveTab(A, B, 'after')).toBe(false);
    expect(useAppStore.getState().openTabs).toEqual([A, B]);
  });
});

/*
 * `openInShell` 的 toast 文案：`dir` / `term` 也必须有「空路径 → 系统默认」分支。
 *
 * ## 为什么这三条要单独钉
 *
 * editor 那条空路径分支早就有（`用系统默认程序打开项目`），但 `dir` / `term` 当初是
 * 直接 `在 ${toolName(...)}中打开目录`：程序路径为空时后端收到 `null`、起的是系统默认程序，
 * 文案却会写成「在 自定义程序中打开目录」—— 一个现实里不存在的程序名。
 * 这是同一个 Bug 的第三种形态（前两种：显示名回落成 VS Code；迁移层回填假路径）。
 *
 * ## 为什么必须同时断言 `program === null`
 *
 * 文案对了、但 `program` 悄悄从 `null` 变成 `''` 是最危险的错法：后端只认 `null` 走
 * 「系统默认」分支，`''` 可能被当成一个空白路径去 `is_file()`。所以两条一起断言。
 */
describe('store · openInShell 的空程序文案（dir / term）', () => {
  /** 把某一类工具改成「自定义 + 指定路径」（等价于设置里选「自定义…」并粘贴 / 清空路径）。 */
  function setCustomTool(kind: 'dir' | 'term', path: string): void {
    const prefs = useAppStore.getState().prefs;
    if (kind === 'term') {
      useAppStore.setState({ prefs: { ...prefs, shell: CUSTOM_KEY, shellPath: path } });
      return;
    }
    useAppStore.setState({ prefs: { ...prefs, filesMgr: CUSTOM_KEY, filesMgrPath: path } });
  }

  /** 跑一次 `openInShell`，取本次新加的那条 toast 标题（最后一条 = 本次动作的结果）。 */
  async function toastTitleOf(kind: 'dir' | 'term' | 'editor'): Promise<string> {
    const before = useAppStore.getState().toasts.length;
    await act(async () => {
      await useAppStore.getState().openInShell(kind);
    });
    const toasts = useAppStore.getState().toasts;
    expect(toasts.length).toBe(before + 1);
    return toasts[toasts.length - 1]?.title ?? '';
  }

  it('自定义文件管理器 + 空路径 → 「用系统默认程序打开目录」，program 传 null', async () => {
    await openA();
    for (const empty of ['', '   ']) {
      setCustomTool('dir', empty);
      expect(await toastTitleOf('dir')).toBe('用系统默认程序打开目录 · D:/tmp/repo-a');
      expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();
      // 文案里不能出现凭空编出来的程序名
      expect(useAppStore.getState().toasts.slice(-1)[0]?.title).not.toContain('自定义程序');
    }
  });

  it('自定义终端 + 空路径 → 「用系统默认程序打开终端」，program 传 null', async () => {
    await openA();
    for (const empty of ['', '   ']) {
      setCustomTool('term', empty);
      expect(await toastTitleOf('term')).toBe('用系统默认程序打开终端 · D:/tmp/repo-a');
      expect(mock.lastArgs('open_in_shell')?.['program']).toBeNull();
    }
  });

  it('有路径时仍报真实程序名（空路径分支不能把这条吃掉）', async () => {
    await openA();
    setCustomTool('dir', 'D:\\Tools\\TotalCMD\\TOTALCMD64.EXE');
    // 注意：`TOTALCMD64` 与「中打开目录」之间的那道空格问题是既有文案，本次**不动**
    expect(await toastTitleOf('dir')).toBe('在 TOTALCMD64中打开目录 · D:/tmp/repo-a');
    setCustomTool('term', 'D:\\Tools\\Cmder\\Cmder.exe');
    expect(await toastTitleOf('term')).toBe('在项目目录打开 Cmder · D:/tmp/repo-a');
    expect(mock.lastArgs('open_in_shell')?.['program']).toBe('D:\\Tools\\Cmder\\Cmder.exe');
  });

  /*
   * 反向护栏：判据是「**自定义档** + 空路径」，不是「空路径」。
   *
   * 这条防的是修过头的实现（`program.trim() === ''` 就写「用系统默认程序」）：mac 的
   * Finder / 终端预设**默认就是空路径**（`tools.ts` 文件头写明这是设计），一律套用新文案
   * 会让 mac 用户看到的 toast 从「在 Finder中打开目录」退化成一个更含糊的说法。
   * Windows 上没有空路径的 dir / term 预设，所以用两种等价形态来钉这条规则。
   */
  it('预设档即使路径为空也照旧写名字（判据是自定义档，不是空路径）', async () => {
    await openA();
    const prefs = useAppStore.getState().prefs;

    // ① 预设「系统默认程序」：名字本身就说清了，两条分支理应给出同一句话
    useAppStore.setState({ prefs: { ...prefs, editor: 'system', editorPath: '' } });
    expect(await toastTitleOf('editor')).toBe('用系统默认程序打开项目 · D:/tmp/repo-a');

    // ② 预设 + 被清空的路径 → 仍写表里的名字，不套用「系统默认」文案
    useAppStore.setState({ prefs: { ...prefs, filesMgr: 'explorer', filesMgrPath: '' } });
    expect(await toastTitleOf('dir')).toBe('在 Windows 资源管理器中打开目录 · D:/tmp/repo-a');
  });
});
