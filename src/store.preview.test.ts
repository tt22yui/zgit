// @vitest-environment jsdom
/**
 * 预览重取信号（`previewRev`）与预览目标（`previewTarget`）。
 *
 * 两条不变量：
 * 1. **会改文件内容的动作**成功之后 `previewRev` 必须 +1（暂存 / 取消暂存 / 批量 /
 *    放弃 / 提交 / 历史动作…）—— 否则右栏会一直显示旧内容；
 * 2. 单纯的 probe（窗口聚焦的轻量刷新）**不该** +1 —— 那会让正在看的预览闪一下
 *    「正在读取预览…」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

const REPO = 'D:/tmp/fake-repo';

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
    view: 'changes',
    overlay: null,
    menu: null,
    busy: null,
    bgSync: null,
    toasts: [],
    sel: [],
    anchor: null,
    activeFile: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    pendingStage: null,
    committing: false,
  });
}


beforeEach(() => {
  reset();
});

describe('previewTarget', () => {
  it('单选写入（带 staged 标记）；多选与清空都置 null', async () => {
    installMockGit({
      files: [change('a.ts', false), change('b.ts', true, 'M')],
    });
    await useAppStore.getState().openRepo(REPO);

    useAppStore.getState().selectChange('a.ts', 'single');
    expect(useAppStore.getState().previewTarget).toEqual({ path: 'a.ts', staged: false });

    // 已暂存的那个文件 → staged=true（读 index 那份）
    useAppStore.getState().selectChange('b.ts', 'single');
    expect(useAppStore.getState().previewTarget).toEqual({ path: 'b.ts', staged: true });

    // Ctrl 多选 → 退回「多选」语义，不预览
    useAppStore.getState().selectChange('a.ts', 'toggle');
    expect(useAppStore.getState().previewTarget).toBeNull();

    useAppStore.getState().selectChange('a.ts', 'single');
    useAppStore.getState().clearSelection();
    expect(useAppStore.getState().previewTarget).toBeNull();
  });

  it('切到历史视图 → 清空预览目标', async () => {
    installMockGit({ files: [change('a.ts', false)] });
    await useAppStore.getState().openRepo(REPO);
    useAppStore.getState().selectChange('a.ts', 'single');

    useAppStore.getState().setView('history');
    expect(useAppStore.getState().previewTarget).toBeNull();
  });
});

describe('previewRev', () => {
  it('暂存 / 取消暂存 / 批量暂存 / 放弃更改之后都 +1', async () => {
    installMockGit({ files: [change('a.ts', false), change('b.ts', false)] });
    await useAppStore.getState().openRepo(REPO);
    const start = useAppStore.getState().previewRev;

    await useAppStore.getState().stageFile(change('a.ts', false));
    expect(useAppStore.getState().previewRev).toBe(start + 1);

    await useAppStore.getState().unstageFile(change('a.ts', true));
    expect(useAppStore.getState().previewRev).toBe(start + 2);

    await useAppStore.getState().stageAllFiles();
    expect(useAppStore.getState().previewRev).toBe(start + 3);

    await useAppStore.getState().discardFiles(['a.ts']);
    expect(useAppStore.getState().previewRev).toBe(start + 4);
  });

  it('提交与历史动作（走 refreshStatus）之后也 +1', async () => {
    installMockGit({ files: [change('a.ts', true)] });
    await useAppStore.getState().openRepo(REPO);
    useAppStore.setState({ msg: 'feat: 一条提交' });
    const start = useAppStore.getState().previewRev;

    await useAppStore.getState().commitChanges();
    expect(useAppStore.getState().previewRev).toBeGreaterThan(start);

    const afterCommit = useAppStore.getState().previewRev;
    await useAppStore.getState().resetTo('21f0e08aa', 'mixed');
    expect(useAppStore.getState().previewRev).toBeGreaterThan(afterCommit);
  });

  it('单纯 probe（applyStatus）不 +1：不能因为刷新就闪一下预览', async () => {
    installMockGit({ files: [change('a.ts', false)] });
    await useAppStore.getState().openRepo(REPO);
    const before = useAppStore.getState().previewRev;

    await useAppStore.getState().refreshTab(REPO, 'probe');
    expect(useAppStore.getState().previewRev).toBe(before);
  });

  /**
   * QA 补测（口径 1 的延伸）：**切分支**必须 bump。
   *
   * 这条以前没有用例：`checkout` 里的 `bumpPreview()` 是唯一让「预览显示的文件
   * 在新分支上已经不存在」这件事被发现的地方 —— 漏掉它，右栏会一直显示着上一个
   * 分支的旧内容，而路径在新分支上可能根本不存在。
   */
  it('切分支之后 +1（新分支上那个文件可能已经不一样了）', async () => {
    installMockGit({ files: [change('a.ts', false)] });
    await useAppStore.getState().openRepo(REPO);
    const before = useAppStore.getState().previewRev;

    await useAppStore.getState().checkout('side');
    expect(useAppStore.getState().previewRev).toBeGreaterThan(before);
  });

  /** 强制更新 / 撤销提交同样会把工作区或 index 整批换掉 → 也必须 bump。 */
  it('强制更新与撤销提交之后 +1', async () => {
    installMockGit({ files: [change('a.ts', true)] });
    await useAppStore.getState().openRepo(REPO);

    const beforeForce = useAppStore.getState().previewRev;
    await useAppStore.getState().forceUpdate();
    expect(useAppStore.getState().previewRev).toBeGreaterThan(beforeForce);

    const beforeUndo = useAppStore.getState().previewRev;
    await useAppStore.getState().undoLastCommit();
    expect(useAppStore.getState().previewRev).toBeGreaterThan(beforeUndo);
  });
});

/**
 * 口径 8（QA 补测）：重置**不再做工作区干净检查**。
 *
 * `ResetCommitModal.test.tsx` 只覆盖了「选 Mixed / Hard 分别传什么参数」，仓里那份
 * status 是空的 —— 也就是说「脏工作区会不会被 `runHistoryOp` 的预检挡下」从来没被
 * 真正验过。这里让工作区脏着走一遍两条路径，断言 IPC 真的发出去了。
 */
describe('resetTo · 脏工作区不再被拦（口径 8）', () => {
  it('Mixed：工作区有改动时仍然调用 reset_to，且入参 mode=mixed', async () => {
    const mock = installMockGit({
      files: [change('a.txt', false), change('b.txt', true, 'A')],
    });
    await useAppStore.getState().openRepo(REPO);
    expect(useAppStore.getState().status?.changes.length).toBe(2);

    const outcome = await useAppStore.getState().resetTo('21f0e08aa', 'mixed');

    expect(outcome).toBe('ok');
    expect(mock.count('reset_to')).toBe(1);
    const call = mock.calls.find((item) => item.cmd === 'reset_to');
    expect(call?.args?.['mode']).toBe('mixed');
    // 关键反证：不能再出现「先提交或贮藏」那类脏工作区拦住
    expect(useAppStore.getState().toasts.some((item) => item.title.includes('先提交或贮藏'))).toBe(
      false,
    );
  });

  it('Hard：同样不检查工作区，入参 mode=hard', async () => {
    const mock = installMockGit({ files: [change('a.txt', false)] });
    await useAppStore.getState().openRepo(REPO);

    const outcome = await useAppStore.getState().resetTo('21f0e08aa', 'hard');

    expect(outcome).toBe('ok');
    expect(mock.count('reset_to')).toBe(1);
    expect(mock.calls.find((item) => item.cmd === 'reset_to')?.args?.['mode']).toBe('hard');
  });

  /** 反向对照：**别的**历史动作仍然必须被脏工作区挡住（`allowDirty` 只放行重置）。 */
  it('对照组：脏工作区下「检出提交」仍然被挡在 IPC 之前', async () => {
    const mock = installMockGit({ files: [change('a.txt', false)] });
    await useAppStore.getState().openRepo(REPO);

    const outcome = await useAppStore.getState().checkoutCommit('21f0e08aa');

    expect(outcome).toBe('dirty');
    expect(mock.count('checkout_commit')).toBe(0);
  });
});

describe('chgCollapsed / 树视图开关', () => {
  it('切仓库清空折叠状态；两个框各自独立折叠', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await useAppStore.getState().openRepo(REPO);

    useAppStore.getState().toggleChgDir('unstaged', 'src');
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src']);
    expect(useAppStore.getState().chgCollapsed.staged).toEqual([]);

    useAppStore.getState().toggleChgDir('unstaged', 'src');
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
  });

  it('toggleChgView 写进 prefs 且两个键互不影响', async () => {
    installMockGit({});
    await useAppStore.getState().openRepo(REPO);
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(false);

    useAppStore.getState().toggleChgView('unstaged');
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(true);
    expect(useAppStore.getState().prefs.changeTreeStaged).toBe(false);

    useAppStore.getState().toggleChgView('unstaged');
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(false);
  });
});
