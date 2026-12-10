// @vitest-environment jsdom
/**
 * QA 独立验收：「变基更新」（`git pull --rebase`）前端行为。
 *
 * 与 `Toolbar.test.tsx` 里工程师写的那组用例**刻意不重复**，这里补的是
 * 「漏注册 / 漏映射 / 点了别的东西 / 现场被打扫」这类只靠读代码看不出来的坑：
 *
 * 1. IPC 契约：`pullRebase()` 发出的命令名必须是 `pull_rebase`、入参必须是 `{ path }`
 *    （名字对不上时编译照过，运行时才报 "command not found"）；
 * 2. 菜单几何：位置在「获取更新」之后、分隔线之前，且**只在拉取那颗菜单里**
 *    （推送菜单不许冒出这一项）；
 * 3. 禁用矩阵：无 remote / detached / 忙（`syncDisabled`）三种都点不动，
 *    且按下去**一帧 IPC 都不发**；
 * 4. 点击行为：只调 `pull_rebase`，不调 `pull`、不调 `pull_all`、不开任何 overlay；
 *    忙碌态文案是「变基中」且 kind 是 `pull`（进度要画在拉取按钮上）；
 * 5. 脏工作区：**只有未跟踪文件**时放行（git 本体允许，故预检只算已跟踪的改动）；
 * 6. 冲突：`OPERATION_CONFLICT` → **warn** 级提示 + 原样透出后端的续做指引，
 *    并且**不**自动 abort、不弹通用失败弹窗。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import { pullRebase } from '../../lib/ipc';

const REPO = 'D:/tmp/fake-repo';

function resetStore(): void {
  useAppStore.setState({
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
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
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
    bgSync: null,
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

function renderToolbar(): void {
  render(
    <>
      <Toolbar />
      <ModalHost />
      <TooltipLayer />
    </>,
  );
}

function byId(id: string): HTMLButtonElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLButtonElement;
}

/** 拉取 caret 打开的菜单容器。 */
function syncMenu(): HTMLElement {
  const menu = document.querySelector<HTMLElement>('.menu');
  if (menu === null) {
    throw new Error('菜单没打开');
  }
  return menu;
}

/** 菜单里的一行（按文案定位），返回那个 button。 */
function row(label: string): HTMLButtonElement {
  const hits = Array.from(syncMenu().querySelectorAll<HTMLButtonElement>('.menu-item')).filter(
    (node) => node.querySelector('.mi-main')?.textContent === label,
  );
  if (hits.length !== 1) {
    throw new Error(`「${label}」命中 ${hits.length} 行`);
  }
  return hits[0] as HTMLButtonElement;
}

/** 菜单的行序（分隔线写成 `---`），用来钉位置。 */
function structure(): string[] {
  return Array.from(syncMenu().querySelectorAll<HTMLElement>('.menu-item, .menu-sep')).map((node) =>
    node.classList.contains('menu-sep') ? '---' : (node.querySelector('.mi-main')?.textContent ?? ''),
  );
}

/** 等 toast 出现并返回第一条。 */
async function firstToast(): Promise<{ kind: string; title: string; sub: string }> {
  await waitFor(() => {
    expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
  });
  const toast = useAppStore.getState().toasts[0];
  if (toast === undefined) {
    throw new Error('没有 toast');
  }
  return { kind: toast.kind, title: toast.title, sub: toast.sub ?? '' };
}

/** overlay 的「名字」：`overlay` 是联合类型，其中几支是裸字符串（如 `'repoMenu'`）。 */
function overlayName(): string {
  const overlay = useAppStore.getState().overlay;
  if (overlay === null) {
    return '';
  }
  return typeof overlay === 'string' ? overlay : overlay.kind;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

/* ==================== 1. IPC 契约 ==================== */

describe('IPC 契约：命令名与入参必须和后端对得上', () => {
  it('pullRebase() 发的是 pull_rebase + { path }', async () => {
    mock = installMockGit({});
    await pullRebase(REPO);
    expect(mock.count('pull_rebase')).toBe(1);
    // 名字写错（比如 pullRebase / pull_rebase_only）时 tsc 照过、运行时才炸
    expect(mock.lastArgs('pull_rebase')).toEqual({ path: REPO });
  });
});

/* ==================== 2. 菜单几何 ==================== */

describe('菜单几何：位置、文案、只在拉取那颗菜单里', () => {
  it('行序是「获取更新 → 合并更新 → 变基更新 → 分隔线 → 强制更新」', async () => {
    mock = installMockGit({});
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));

    // v0.3.7：「合并更新」（pull --no-rebase）排在变基之前 —— 动得越少越靠前
    expect(structure()).toEqual(['获取更新', '合并更新', '变基更新', '---', '强制更新']);
  });

  it('变基更新带图标（否则和纯文字行并排会错位）', async () => {
    mock = installMockGit({});
    await openRepo();
    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));

    expect(row('变基更新').querySelector('svg')).not.toBeNull();
  });

  it('推送那颗菜单里不许出现「变基更新」', async () => {
    mock = installMockGit({});
    await openRepo();
    renderToolbar();
    await userEvent.click(byId('pushMenuBtn'));

    expect(() => row('变基更新')).toThrow();
  });
});

/* ==================== 3. 禁用矩阵 ==================== */

describe('禁用矩阵：三种情况下用不了，且一帧 IPC 都不发', () => {
  it('没有 remote → 连 caret 都是禁用的，菜单根本打不开', async () => {
    mock = installMockGit({ hasRemote: false });
    await openRepo();
    renderToolbar();

    // 与「获取更新 / 强制更新」同一颗 caret：syncDisabled 时整颗 caret 禁用，
    // 所以这一项在无 remote 时连「看得到点不动」都谈不上，是彻底不可达。
    expect(byId('syncMenuBtn').disabled).toBe(true);
    expect(byId('syncAllBtn').disabled).toBe(true);
  });

  it('detached HEAD → 菜单里这一项禁用，且 tooltip 说清原因', async () => {
    mock = installMockGit({ detached: true });
    await openRepo();
    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));

    // detached 时 caret 仍可用（只是拉取动作没有意义），所以菜单打得开
    expect(row('变基更新').disabled).toBe(true);
    expect(row('变基更新').dataset['tip'] ?? '').toContain('detached');
    // 同菜单里的「获取更新」在 detached 下仍是可点的 —— 说明禁用是这一项自己的判断，
    // 不是整颗菜单一起灰（那样就没「变基无法进行」这层语义了）
    expect(row('获取更新').disabled).toBe(false);
  });

  it('正在忙（syncDisabled）→ caret 禁用，菜单打不开', async () => {
    mock = installMockGit({});
    await openRepo();
    act(() => {
      useAppStore.setState({ busy: { kind: 'push', label: '推送中', path: REPO } });
    });
    renderToolbar();

    expect(byId('syncMenuBtn').disabled).toBe(true);
  });

  it('禁用态点下去：不发 IPC、不开弹窗', async () => {
    mock = installMockGit({ detached: true });
    await openRepo();
    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));

    await userEvent.click(row('变基更新'));

    expect(mock.count('pull_rebase')).toBe(0);
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

/* ==================== 4. 点击行为 + 忙碌态 ==================== */

describe('点击行为：只走 pull_rebase，进度挂在拉取按钮上', () => {
  it('点它 → 只调 pull_rebase 一次，不调 pull / pull_all，不开 overlay', async () => {
    mock = installMockGit({});
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    await waitFor(() => {
      expect(mock.count('pull_rebase')).toBe(1);
    });
    expect(mock.count('pull')).toBe(0);
    expect(mock.count('pull_all')).toBe(0);
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('忙碌态是 kind=pull + 「变基中」（进度条才会画在拉取按钮上）', async () => {
    mock = installMockGit({});
    await openRepo();

    /*
     * 拖住后端：让**下一次** `pull_rebase` 挂在一个闸门上，好在飞行中观察 busy。
     * 只挡一次（`mockImplementationOnce`），后续命令仍走 installMockGit 的实现。
     */
    const { invokeMock } = await import('../../test/gitMock');
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementationOnce((async () => {
      await gate;
      return { kind: 'pull', updatedCount: 1, commitCount: 0, message: 'ok', upstreamCreated: false };
    }) as never);

    const pending = useAppStore.getState().syncPullRebase();
    await waitFor(() => {
      expect(useAppStore.getState().busy).not.toBeNull();
    });
    expect(useAppStore.getState().busy).toEqual({ kind: 'pull', label: '变基中', path: REPO });

    release!();
    await pending;
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('变基进行中：进度画在「拉取」按钮上（busy.kind 与 progress.kind 都是 pull）', async () => {
    mock = installMockGit({});
    await openRepo();

    /*
     * 后端 `progress_emitter(&app, &path, "pull")` 发的事件 kind 就是 `pull`，
     * 前端 `pullProgress` 的三个条件（busyHere / busy.kind / progress.kind+path）
     * 全都要对上才画 —— 任何一条对不上，进度条就永远不会出现在拉取按钮上。
     */
    act(() => {
      useAppStore.setState({
        busy: { kind: 'pull', label: '变基中', path: REPO },
        progress: { path: REPO, kind: 'pull', phase: '接收对象', percent: 45, detail: '45/100', overall: 45 },
      });
    });
    renderToolbar();

    const pullButton = byId('syncAllBtn');
    /*
     * v0.3.8：进度文案搬到了整颗分段按钮上的覆盖层 `.tool-busy`（主按钮里只留图标，
     * 按钮宽度被钉死，文案不再撑宽它）。判据仍然落在「画在拉取这一颗上」——
     * 从按钮往上找那颗 `.tool-split` 再取文案，而不是放宽成「页面上有这个字符串」。
     */
    const pullSplit = pullButton.closest('.tool-split');
    expect(pullSplit?.querySelector('.tool-busy')?.textContent).toBe('接收对象 45%');
    /*
     * 进度条的宽度走 overall（跨阶段不归零）。
     *
     * v0.2.7：进度层挂在整颗 `.tool-split` 上（含 caret 区），不在 `<button>` 里 ——
     * 所以从按钮往上找那颗 split 再取填充块。
     */
    const fill = pullSplit?.querySelector<HTMLElement>('.btn-prog-fill');
    expect(fill?.style.width).toBe('45%');
    // 没在忙别的事：主按钮里一个字都不剩（文案已被覆盖层取代），也不是「变基中」
    expect(pullButton.textContent).toBe('');
    expect(pullSplit?.querySelector('.tool-busy')?.textContent).not.toContain('变基中');
  });

  it('成功后按后端 message 弹 ok toast，并刷新数据', async () => {
    mock = installMockGit({});
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('ok');
    expect(toast.title).toBe('已把 1 个本地提交变基到 origin/main');
    // 变基换了 hash → 至少要重新拉一次 status / 仓库快照
    expect(mock.count('get_status')).toBeGreaterThan(0);
  });
});

/* ==================== 5. 脏工作区（未跟踪文件放行） ==================== */

describe('工作区预检：只算已跟踪的改动，未跟踪文件放行', () => {
  it('已跟踪文件有改动 → 只提醒，不发 IPC', async () => {
    mock = installMockGit({ files: [change('src/App.tsx', false)] });
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('warn');
    expect(toast.title).toBe('先提交或贮藏这些改动再变基');
    expect(mock.count('pull_rebase')).toBe(0);
    expect(useAppStore.getState().busy).toBeNull();
  });

  /**
   * 只有未跟踪文件时，git 本体放行 `pull --rebase`（实测 exit 0，草稿文件原样保留），
   * 后端 `sync::pull_rebase` 同样放行 —— 所以前端预检**只算已跟踪的改动**。
   *
   * 「未跟踪」的标记是 `status === 'A' && !staged`：porcelain v2 的 `?` 记录解析成
   * `FileChange::new(path, "A", false)`（`parse/porcelain_v2.rs`），而 `git add` 过的新文件
   * `staged = true`，属于「已跟踪的改动」，仍然要拦。
   *
   * 本用例原先钉的是「当前会被拦下（已知差异）」，判据收窄后改为钉「放行并成功」。
   */
  it('只有未跟踪文件 → 放行：发 IPC 并成功', async () => {
    mock = installMockGit({ files: [change('scratch.txt', false, 'A')] });
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    await waitFor(() => {
      expect(mock.count('pull_rebase')).toBe(1);
    });
    const toast = await firstToast();
    expect(toast.kind).toBe('ok');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('已暂存的新文件（A + staged）算已跟踪改动 → 仍然拦下', async () => {
    mock = installMockGit({ files: [change('new-file.ts', true, 'A')] });
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('warn');
    expect(toast.title).toBe('先提交或贮藏这些改动再变基');
    expect(mock.count('pull_rebase')).toBe(0);
  });

  /**
   * 混合场景：未跟踪文件 + 已跟踪改动共存。
   *
   * 判据收窄最容易踩的坑是「filter 写反了 / 用了 some 而不是按条判断」，那样
   * 一个草稿文件就能把一条真实的 `M` 改动一起放过去 —— 于是 git 在真正失败时
   * 才报 `cannot pull with rebase`，用户拿到的提示比预检更差。这条把它钉住。
   */
  it('未跟踪文件 + 已跟踪改动共存 → 仍然拦下（未跟踪不许「带着」脏改动过关）', async () => {
    mock = installMockGit({ files: [change('scratch.txt', false, 'A'), change('src/App.tsx', false)] });
    await openRepo();
    renderToolbar();

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('warn');
    expect(toast.title).toBe('先提交或贮藏这些改动再变基');
    expect(mock.count('pull_rebase')).toBe(0);
  });
});

/* ============ 5b. 成功后副文案要跟「这次到底发生了什么」走 ============ */

describe('成功文案：纯快进 / 重放本地提交 / 无变化 三档各不相同', () => {
  /**
   * 后端三种结局的计数口径（`sync.rs::pull_rebase_with`）：
   * - 纯快进：HEAD 动过 → `updatedCount=1`，`commitCount` = 远端新到的提交数（>0）；
   * - 只重放本地提交：`updatedCount=1`，`commitCount=0`（本地提交是重放，不算「拉来」）；
   * - 已经是最新：两者都是 0。
   *
   * 副文案说错话的代价很具体：纯快进时用户本地一个提交都没有，却被告知
   * 「本地提交已叠到远端最新之上」—— 他会以为自己丢了东西。
   */
  async function runWithOutcome(outcome: {
    updatedCount: number;
    commitCount: number;
    message: string;
  }): Promise<{ kind: string; title: string; sub: string }> {
    const { invokeMock } = await import('../../test/gitMock');
    invokeMock.mockImplementationOnce((async () => ({
      kind: 'pull',
      upstreamCreated: false,
      ...outcome,
    })) as never);
    await useAppStore.getState().syncPullRebase();
    return firstToast();
  }

  it('纯快进（本地无提交）→ 说「远端新提交已拉回」，不许提本地提交', async () => {
    mock = installMockGit({});
    await openRepo();

    const toast = await runWithOutcome({
      updatedCount: 1,
      commitCount: 2,
      message: '已拉取 2 个提交（origin/main）',
    });

    expect(toast.kind).toBe('ok');
    expect(toast.title).toBe('已拉取 2 个提交（origin/main）');
    expect(toast.sub).toBe('远端新提交已拉回，历史保持线性');
    expect(toast.sub).not.toContain('本地提交已叠');
  });

  it('只重放了本地提交（远端没新提交）→ 说「本地提交已叠到远端最新之上」', async () => {
    mock = installMockGit({});
    await openRepo();

    const toast = await runWithOutcome({
      updatedCount: 1,
      commitCount: 0,
      message: '已把 1 个本地提交变基到 origin/main',
    });

    expect(toast.kind).toBe('ok');
    expect(toast.sub).toBe('本地提交已叠到远端最新之上，历史保持线性');
    expect(toast.sub).not.toContain('远端新提交已拉回');
  });

  it('无变化 → info 级 + 「远端没有新提交，本地也没有需要重放的提交」', async () => {
    mock = installMockGit({});
    await openRepo();

    const toast = await runWithOutcome({
      updatedCount: 0,
      commitCount: 0,
      message: '已经是最新的（origin/main）',
    });

    expect(toast.kind).toBe('info');
    expect(toast.title).toBe('已经是最新的（origin/main）');
    expect(toast.sub).toBe('远端没有新提交，本地也没有需要重放的提交');
  });

  it('三档文案两两不同（防止「都走同一个 else」这种退化成一句话的写法）', async () => {
    mock = installMockGit({});
    await openRepo();

    const ff = await runWithOutcome({ updatedCount: 1, commitCount: 2, message: 'ff' });
    resetStore();
    await openRepo();
    const replay = await runWithOutcome({ updatedCount: 1, commitCount: 0, message: 'replay' });
    resetStore();
    await openRepo();
    const none = await runWithOutcome({ updatedCount: 0, commitCount: 0, message: 'none' });

    expect(new Set([ff.sub, replay.sub, none.sub]).size).toBe(3);
  });
});

/* ==================== 6. 冲突 ==================== */

describe('冲突：警告级提示 + 续做指引，绝不按普通失败处理', () => {
  /**
   * 后端真实的 `AppError` 三件套（`code` / `message` / `detail`）。
   *
   * 不用 `mock.failOnce`：它把第三个参数塞进 `detail`，`message` 固定是「模拟失败」，
   * 于是「后端那句话有没有原样送到用户眼前」这条根本验不了 —— 而那正是本功能的关键。
   */
  const BACKEND_CONFLICT = {
    code: 'OPERATION_CONFLICT',
    message:
      '变基遇到冲突：请在终端解决冲突后执行 `git rebase --continue`（要放弃就 `git rebase --abort`）',
    detail: 'error: could not apply 3e61434... feat: 本地改同一行',
  };

  async function failNextInvokeWith(payload: {
    code: string;
    message: string;
    detail?: string;
  }): Promise<void> {
    const { invokeMock } = await import('../../test/gitMock');
    invokeMock.mockImplementationOnce((async () => {
      throw payload;
    }) as never);
  }

  it('OPERATION_CONFLICT → warn toast 透出「怎么继续」，不弹通用失败弹窗', async () => {
    mock = installMockGit({});
    await openRepo();
    await failNextInvokeWith(BACKEND_CONFLICT);

    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('warn');
    expect(toast.title).toBe('变基遇到冲突，仓库停在半路');
    // 冲突现场是用户的：必须把「下一步敲什么」原样告诉他
    expect(toast.sub).toContain('git rebase --continue');
    expect(toast.sub).toContain('git rebase --abort');

    // 冲突要用户决策：不能是模态弹窗
    expect(useAppStore.getState().overlay).toBeNull();
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('冲突后必须刷新现场（否则「变更」页还是旧的，用户无处下手）', async () => {
    mock = installMockGit({});
    await openRepo();
    await failNextInvokeWith(BACKEND_CONFLICT);

    const before = mock.count('get_status');
    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    await firstToast();
    await waitFor(() => {
      expect(mock.count('get_status')).toBeGreaterThan(before);
    });
    // 不自动 abort：后端没有 abort 命令可调，也绝不能去替用户丢现场
    expect(mock.count('rebase_abort')).toBe(0);
  });

  it('后端回 WORKTREE_DIRTY（预检漏过时）→ 同样是 warn，不落到通用失败', async () => {
    mock = installMockGit({});
    await openRepo();
    await failNextInvokeWith({
      code: 'WORKTREE_DIRTY',
      message: '工作区有未提交的改动，先提交或贮藏这些改动再变基',
      detail: 'error: cannot pull with rebase: You have unstaged changes.',
    });

    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    const toast = await firstToast();
    expect(toast.kind).toBe('warn');
    expect(toast.title).toBe('先提交或贮藏这些改动再变基');
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('其它失败（如 AUTH_REQUIRED）仍走通用失败路径，且不是静默', async () => {
    mock = installMockGit({});
    await openRepo();
    await failNextInvokeWith({
      code: 'AUTH_REQUIRED',
      message: '需要登录这个站点',
      detail: 'fatal: could not read Username',
    });

    renderToolbar();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(row('变基更新'));

    await waitFor(() => {
      expect(useAppStore.getState().busy).toBeNull();
    });
    const state = useAppStore.getState();
    const text = [...state.toasts.map((t) => `${t.kind}|${t.title}`), overlayName()]
      .join(' / ')
      .toLowerCase();
    // 只要有反馈即可：具体落在 toast 还是弹窗由既有 failWith 决定，这里只钉「不是静默」
    expect(text.length).toBeGreaterThan(0);
  });
});
