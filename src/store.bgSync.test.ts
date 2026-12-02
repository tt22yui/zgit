/**
 * 「后台更新其他分支」（v0.3.1）的 store 行为。
 *
 * 四条出口 + 一条互斥：
 * 1. 成功且 `updatedCount > 0` → toast「已顺带更新 N 个其他分支」+ 落数据（reload）；
 * 2. `updatedCount === 0` → **静默**（不产生第二条 toast）；
 * 3. 失败 → warn「其他分支没能全部更新」，但主干的成功 toast 不会被盖掉；
 * 4. 非当前仓库 → 只 toast 不写数据片（+ 标 stale）；
 * 5. 软互斥：`bgSync` 期间同仓库的写操作被挡下并 toast 原因；`bgSync` **不进** `busy`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, type MockGit } from './test/gitMock';
import type { FileChange } from './lib/types';
import { cloneDefaults } from './lib/prefs';
import { isBusyFor, useAppStore } from './store';

const REPO = 'D:/tmp/fake-repo';
const OTHER = 'D:/tmp/other-repo';

function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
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
    overlay: null,
    menu: null,
    busy: null,
    bgSync: null,
    toasts: [],
    sel: [],
    anchor: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    pendingStage: null,
    committing: false,
  });
}

async function openRepo(): Promise<void> {
  await useAppStore.getState().openRepo(REPO);
}

let mock: MockGit;

beforeEach(() => {
  reset();
});

/** 等后台更新跑完（`bgSync` 回到 null）。 */
async function settle(): Promise<void> {
  await vi.waitFor(() => {
    expect(useAppStore.getState().bgSync).toBeNull();
  });
}

describe('bgSync · 成功路径', () => {
  it('获取更新 → 主干 toast 之后弹「已顺带更新 N 个其他分支」，并清掉 bgSync', async () => {
    mock = installMockGit({});
    await openRepo();

    await useAppStore.getState().syncPull({ allBranches: true });
    await settle();

    const titles = useAppStore.getState().toasts.map((item) => item.title);
    expect(titles[0]).toBe('已经是最新的');
    expect(titles[1]).toBe('已顺带更新 1 个其他分支');
    expect(mock.count('update_all_branches')).toBe(1);
    expect(useAppStore.getState().bgSync).toBeNull();
  });

  it('updatedCount=0 → 静默（只有主干那一条 toast）', async () => {
    mock = installMockGit({
      updateAll: { branches: [], updatedCount: 0, commitCount: 0, skipped: 3 },
    });
    await openRepo();

    await useAppStore.getState().syncPull({ allBranches: true });
    await settle();

    expect(useAppStore.getState().toasts.map((item) => item.title)).toEqual(['已经是最新的']);
  });

  it('副文案只列前两个分支名（很多分支时不铺满一行）', async () => {
    mock = installMockGit({
      updateAll: {
        branches: [
          { name: 'side-a', kind: 'updated', commitCount: 1, detail: null },
          { name: 'side-b', kind: 'updated', commitCount: 2, detail: null },
          { name: 'side-c', kind: 'updated', commitCount: 3, detail: null },
        ],
        updatedCount: 3,
        commitCount: 6,
        skipped: 0,
      },
    });
    await openRepo();

    await useAppStore.getState().syncPull({ allBranches: true });
    await settle();

    const toast = useAppStore.getState().toasts[1];
    expect(toast?.title).toBe('已顺带更新 3 个其他分支');
    expect(toast?.sub).toBe('side-a、side-b 等');
  });
});

describe('bgSync · 失败路径', () => {
  it('后台更新失败 → warn，且主干的成功 toast 还在', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('update_all_branches', 'NO_REMOTE', 'fatal: no remote');

    await useAppStore.getState().syncPull({ allBranches: true });
    await settle();

    const titles = useAppStore.getState().toasts.map((item) => item.title);
    expect(titles).toContain('已经是最新的');
    expect(titles).toContain('其他分支没能全部更新');
    const warn = useAppStore.getState().toasts.find((item) => item.title === '其他分支没能全部更新');
    expect(warn?.sub).toBe('主干已经更新完成，旁支下次再试');
  });

  it('pull 本身失败 → 不进入后台更新', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('pull', 'DIVERGED', 'fatal: Not possible to fast-forward');

    await useAppStore.getState().syncPull({ allBranches: true });

    expect(mock.count('update_all_branches')).toBe(0);
    expect(useAppStore.getState().bgSync).toBeNull();
  });
});

describe('bgSync · 非当前仓库', () => {
  it('用户已切走 → 只 toast，不写当前仓库的数据片', async () => {
    mock = installMockGit({});
    await openRepo();
    // pull 的 await 之间把激活标签换成别的仓库
    const promise = useAppStore.getState().syncPull({ allBranches: true });
    useAppStore.setState({ activeTab: OTHER });
    await promise;
    await settle();

    const calls = mock.calls.filter((call) => call.cmd === 'update_all_branches');
    expect(calls).toHaveLength(1);
    // 仍然有 toast（用户要知道旁支也更新了）
    expect(useAppStore.getState().toasts.map((item) => item.title)).toContain(
      '已顺带更新 1 个其他分支',
    );
  });
});

describe('bgSync · 软互斥', () => {
  it('bgSync 不进 busy：后台跑着时 busy / isBusyFor 都是空', async () => {
    mock = installMockGit({});
    await openRepo();

    useAppStore.setState({ bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() } });
    // 后台任务必须**不能**把自己写成 busy：否则整条工具栏会被「更新中」锁住
    expect(useAppStore.getState().busy).toBeNull();
    expect(isBusyFor(useAppStore.getState().busy, REPO)).toBe(false);
    expect(useAppStore.getState().bgSync).not.toBeNull();
  });

  it('bgSync 期间同仓库的暂存被挡下并说明原因', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    useAppStore.setState({
      bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() },
    });

    await useAppStore.getState().stageAllFiles();

    const titles = useAppStore.getState().toasts.map((item) => item.title);
    expect(titles).toContain('其他分支正在后台更新');
    expect(mock.count('stage_all')).toBe(0);
    expect(useAppStore.getState().pendingStage).toBeNull();
  });

  it('bgSync 只挡同一个仓库的写操作（别的仓库不受影响）', async () => {
    mock = installMockGit({});
    await openRepo();
    useAppStore.setState({
      bgSync: { kind: 'updateAll', path: OTHER, startedAt: Date.now() },
    });

    await useAppStore.getState().stageAllFiles();
    expect(mock.count('stage_all')).toBe(1);
  });

  /**
   * 规则统一的直接证据（v0.3.1 定稿）：**所有用户可见写操作**被挡时，
   * 给的是同一条 warn，且一次 IPC 都不发。
   *
   * 挑「提交」与「切分支」这两个语义最远的入口，正是为了证明它不是只覆盖
   * 那几个「跟同步沾边」的动作。
   */
  it('提交与切分支被挡时：同一条 warn，且两者 IPC 都是 0 次', async () => {
    mock = installMockGit({ files: [change('a.ts', true)] });
    await openRepo();
    useAppStore.setState({
      msg: 'feat: 一条提交',
      bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() },
    });

    await useAppStore.getState().commitChanges();
    await useAppStore.getState().checkout('side');

    expect(mock.count('commit')).toBe(0);
    expect(mock.count('checkout_branch')).toBe(0);
    const warnTitles = useAppStore
      .getState()
      .toasts.filter((item) => item.kind === 'warn')
      .map((item) => item.title);
    expect(warnTitles).toEqual(['其他分支正在后台更新', '其他分支正在后台更新']);
    // 两次都被挡：`busy` 没被写脏、`committing` 也没被点着
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().committing).toBe(false);
  });
});

/**
 * QA 二轮补测：`bgBlocked()` 从 9 个入口扩到 19 个之后，**新扩的入口一个都没被验过**。
 *
 * 这表用同一套断言把「新挡的写操作」逐个钉住：被挡时 **IPC 零调用**（这是关键 ——
 * 只 toast 不拦住等于没拦）且给出统一的 toast 原因。抽成表是为了避免 10 段复制粘贴
 * 的用例（改一处文案要改 10 个地方）。
 *
 * 表里每一行都跑**两个方向**：没 `bgSync` 时命令计数必须 > 0（反向对照），
 * `bgSync` 期间必须为 0。只有前一个方向能发现「命令名写错」这类错 ——
 * v0.3.1 收口时补进来的 4 个贮藏入口（apply / drop / clear / rename）就是为此，
 * 它们此前连 `gitMock.ts` 的 handler 都没有，反向对照根本写不出来。
 */
describe('bgSync · 软互斥覆盖的写操作入口（QA 表驱动）', () => {
  type Case = {
    name: string;
    /** 触发动作 */
    run: () => Promise<unknown>;
    /** 该动作本该发出的 IPC 命令名 */
    cmd: string;
    /** 初始工作区改动（默认 1 个未暂存文件；提交需要已暂存的文件） */
    files?: FileChange[];
    /**
     * 反向对照是否要求**恰好一次**（`count === 1`）。
     *
     * 默认只要 `> 0`：像 `syncPull` 这种一次动作会连带刷新好几片数据，
     * 命令计数不是我们的关注点。但「一个按钮只该发一条 git 命令」的入口
     * （ref 编辑 6 个 + 贮藏 4 个）必须钉成 1 —— `> 0` 抓不到「点了发两次」。
     */
    once?: boolean;
  };

  const cases: Case[] = [
    {
      name: '检出分支（checkout）',
      run: () => useAppStore.getState().checkout('side'),
      cmd: 'checkout_branch',
    },
    {
      name: '获取更新的主干部分（syncPull）',
      run: () => useAppStore.getState().syncPull({ allBranches: true }),
      cmd: 'pull',
    },
    {
      name: '放弃更改（discardFiles）',
      run: () => useAppStore.getState().discardFiles(['a.ts']),
      cmd: 'restore_files',
    },
    {
      name: '改提交信息（amendMessage）',
      run: () => useAppStore.getState().amendMessage('9b43b16aa', '改一下信息'),
      cmd: 'amend_message',
    },
    {
      name: '更新单个分支（updateBranch）',
      run: () => useAppStore.getState().updateBranch('side'),
      cmd: 'update_branch',
    },
    {
      name: '贮藏选中文件（stashSelected）',
      // `sel` 为空时 `stashSelected` 会先自己 return（还没轮到 bgBlocked），必须先选中
      run: () => {
        useAppStore.setState({ sel: ['a.ts'] });
        return useAppStore.getState().stashSelected();
      },
      cmd: 'stash_push_paths',
    },
    {
      name: '忽略文件（ignoreFile）',
      run: () => useAppStore.getState().ignoreFile('a.ts'),
      cmd: 'ignore_paths',
    },
    {
      name: '忽略扩展名（ignoreExts）',
      run: () => useAppStore.getState().ignoreExts(['log']),
      cmd: 'ignore_paths',
    },
    {
      // v0.3.17：忽略目录与忽略文件同一个 IPC，软互斥必须一起挡住
      name: '忽略目录（ignoreDir）',
      run: () => useAppStore.getState().ignoreDir('build'),
      cmd: 'ignore_paths',
    },
    {
      name: '检出标签（checkoutTag）',
      run: () => useAppStore.getState().checkoutTag('v1.0.0'),
      cmd: 'checkout_tag',
    },
    {
      name: '检出远端分支（checkoutRemote）',
      run: () => useAppStore.getState().checkoutRemote('origin/main'),
      cmd: 'checkout_remote_branch',
    },
    {
      name: '提交（commitChanges）—— 对照组，此前就在挡',
      run: () => {
        useAppStore.setState({ msg: 'feat: x' });
        return useAppStore.getState().commitChanges();
      },
      cmd: 'commit',
      // 提交要求「暂存区非空」，否则它在 bgBlocked 之后的守卫里就 return 了
      files: [change('a.ts', true)],
    },
    /*
     * v0.3.1 收口：贮藏全系剩下的 4 个入口。
     *
     * 这 4 条此前在 `gitMock.ts` 里**连 handler 都没有**，所以只能验「被挡下（IPC 0 次）」
     * 那一侧 —— 命令名写错（`stash_apply` 写成了 `stash_pop`）也会照样通过。
     * 补上 mock 之后它们才能进这张表，享受下面那组反向对照。
     */
    {
      name: '恢复贮藏（stashApply）',
      run: () => useAppStore.getState().stashApply(0),
      cmd: 'stash_apply',
      once: true,
    },
    {
      name: '删除贮藏（stashDrop）',
      run: () => useAppStore.getState().stashDrop(0),
      cmd: 'stash_drop',
      once: true,
    },
    {
      name: '清空贮藏（stashClear）',
      run: () => useAppStore.getState().stashClear(),
      cmd: 'stash_clear',
      once: true,
    },
    {
      name: '贮藏改名（stashRename）—— 空名会被自己拦掉，所以必须给真名字',
      run: () => useAppStore.getState().stashRename(0, '新名字'),
      cmd: 'stash_rename',
      once: true,
    },
    /*
     * v0.3.1 二轮收口：侧栏 ref 编辑的 6 个写入口。
     *
     * 它们此前都没接 `bgBlocked()`（只有后端 `run_write` 的 BUSY 兜底），
     * 现在统一接上 —— 进这张表才有反向对照，否则「IPC 零调用」可以因为
     * 命令名写错而永远通过（`delete_remote_tag` vs `delete_remote_branch` 就这么错过一次）。
     */
    {
      name: '推送标签（pushTag）',
      run: () => useAppStore.getState().pushTag('v1.0.0'),
      cmd: 'push_tag',
      once: true,
    },
    {
      // 工具栏「推送所有」= 提交 + 标签一起推，同样要吃掉这道闸
      name: '推送所有（pushAll）',
      run: () => useAppStore.getState().pushAll(),
      cmd: 'push_all',
      once: true,
    },
    {
      name: '删除本地标签（deleteTag）',
      run: () => useAppStore.getState().deleteTag('v1.0.0'),
      cmd: 'delete_tag',
      once: true,
    },
    {
      name: '删除远端标签（deleteRemoteTag）',
      run: () => useAppStore.getState().deleteRemoteTag('v1.0.0'),
      cmd: 'delete_remote_tag',
      once: true,
    },
    {
      name: '重命名分支（renameBranch）',
      run: () => useAppStore.getState().renameBranch('main', 'trunk'),
      cmd: 'rename_branch',
      once: true,
    },
    {
      name: '删除分支（deleteBranch）',
      run: () => useAppStore.getState().deleteBranch('side'),
      cmd: 'delete_branch',
      once: true,
    },
    {
      name: '在提交上打标签（createTagAt）',
      run: () => useAppStore.getState().createTagAt('v2.0.0', '9b43b16aa'),
      cmd: 'create_tag',
      once: true,
    },
  ];

  /*
   * 反向对照（必须有）：上面那组的「IPC 零调用」只有在**没被挡时确实会调用**的前提下
   * 才有意义 —— 否则命令名写错（比如把 `stash_push_paths` 写成 `stash_push`）会让
   * 那一行永远通过。这组证明每条命令名都是真的会被发出去的。
   */
  for (const item of cases) {
    it(`反向对照：没有 bgSync 时「${item.name}」真的会发出 ${item.cmd}`, async () => {
      mock = installMockGit({ files: item.files ?? [change('a.ts', false)], hasUpstream: true });
      await openRepo();
      useAppStore.setState({ bgSync: null, toasts: [], sel: [] });

      await item.run();

      const sent = mock.count(item.cmd);
      if (item.once === true) {
        expect(
          sent,
          `${item.name} 在没被挡时应当**恰好**发出 1 次 ${item.cmd}（0 = 空转，>1 = 重复发）`,
        ).toBe(1);
      } else {
        expect(
          sent,
          `${item.name} 在没被挡时应当发出 ${item.cmd}（为 0 说明这个用例是空转的）`,
        ).toBeGreaterThan(0);
      }
    });
  }

  for (const item of cases) {
    it(`bgSync 期间「${item.name}」被挡下：IPC 零调用 + 给出原因`, async () => {
      mock = installMockGit({ files: item.files ?? [change('a.ts', false)], hasUpstream: true });
      await openRepo();
      // 先清掉打开仓库产生的 toast（否则「有 toast」这条会被误判为通过）
      useAppStore.setState({ toasts: [] });
      useAppStore.setState({
        bgSync: { kind: 'updateAll', path: REPO, startedAt: Date.now() },
      });

      await item.run();

      const titles = useAppStore.getState().toasts.map((toast) => toast.title);
      expect(mock.count(item.cmd), `${item.name} 不该发出 ${item.cmd}`).toBe(0);
      expect(titles).toContain('其他分支正在后台更新');
      // 后台标记本身不能被这些动作清掉（它不是 busy）
      expect(useAppStore.getState().bgSync).not.toBeNull();
      expect(useAppStore.getState().busy).toBeNull();
    });
  }
});
