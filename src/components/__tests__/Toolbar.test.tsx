// @vitest-environment jsdom
/**
 * 同步（S-31 / P0-9 / R-5 / R-7 / R-11）组件级测试。
 *
 * 覆盖：
 * 1. `NON_FAST_FORWARD` → 渲染 R-7 弹窗（标题 + 主按钮「先拉取（--ff-only）」+ 可展开 stderr），
 *    并且**绝不出现「已推送」**类成功文案；
 * 2. `ahead=0` 点推送 → 提示「没有需要推送的提交」，不调用 push；
 * 3. `hasRemote=false` → 拉取 / 推送与两个 caret 全禁用 + tooltip「这个仓库没有配置远程地址」；
 * 4. 无 upstream → 推送按钮整颗变「发布分支」（副标题 = 本地分支名、无 ahead 角标）；
 * 5. 「拉取」（v0.2.5）= 只 `pull --ff-only` 当前分支；「获取更新」（同一颗按钮的 caret
 *    菜单里）= 拉取 + 后台顺带更新其他分支：
 *    成功且有旁支更新 → 第二条 toast「已顺带更新 N 个其他分支」；0 更新 → 静默；
 * 6. caret 菜单里的「强制更新」开对应弹窗；推送那颗菜单里是「一键推送」（直接发
 *    `push_all`，提交 + 标签一把推，不碰其他分支）+「撤销提交」（开弹窗）；
 * 7. 「变基更新」（`git pull --rebase`）：菜单行序、点它调的是 `pull_rebase`、
 *    工作区脏时只提醒不发 IPC、冲突（`OPERATION_CONFLICT`）单独一条提示。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit, change, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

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
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 同步按钮组的统一渲染（工具栏 + 弹窗宿主，因为 R-7 的弹窗由 ModalHost 负责）。 */
function renderSync(): void {
  render(
    <>
      <Toolbar />
      <ModalHost />
      {/* v0.1.9：tooltip 是应用级的单例宿主，不渲染它就没有 `.tip` 可断言 */}
      <TooltipLayer />
    </>,
  );
}


/**
 * 按 id 取同步主按钮 / 推送主按钮 / 两个 caret。
 *
 * v0.3.1 之后每个主按钮旁边多了一个 caret，它的可读名字里也带「推送」「获取更新」
 * —— 用 `getByRole(name: /推送/)` 会一次命中两个。这里按 id 取，稳且不必给
 * caret 起一个刻意绕开关键词的怪名字。
 */
function byId(id: string): HTMLElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLElement;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('Toolbar · 推送失败走 R-7 弹窗（严禁「已推送」）', () => {
  it('NON_FAST_FORWARD → 弹窗给出「先拉取（--ff-only）」，且不出现成功文案', async () => {
    mock = installMockGit({ ahead: 3 });
    await openRepo();
    mock.failOnce('push', 'NON_FAST_FORWARD', 'fatal: failed to push some refs (non-fast-forward)');

    renderSync();
    await userEvent.click(byId('pushBtn'));

    await waitFor(() => {
      expect(screen.getByText('远端有你本地没有的提交，推送被拒绝')).toBeInTheDocument();
    });
    // R-7 核心判据：绝不能出现「已推送」
    expect(screen.queryByText(/已推送/)).toBeNull();
    expect(useAppStore.getState().toasts.some((item) => item.kind === 'ok')).toBe(false);
    // 主按钮 + 可展开原始输出
    expect(screen.getByRole('button', { name: '先拉取（--ff-only）' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看详细输出' }));
    expect(screen.getByText(/non-fast-forward/)).toBeInTheDocument();
  });

  /**
   * 标签冲突（同提交、仅标签对象不同）不能被当成 NON_FAST_FORWARD：
   * 标题 / 文案不说「先拉取」，主按钮是「覆盖远端标签」并真的发 `override_tag`。
   */
  it('TAG_EXISTS_SAME_COMMIT → 弹「覆盖远端标签」，点击后调用 override_tag', async () => {
    mock = installMockGit({ ahead: 1, tags: ['v0.2.1'] });
    await openRepo();
    mock.failOnceError('push_all', {
      code: 'TAG_EXISTS_SAME_COMMIT',
      message: '标签 v0.2.1 在本地和远端指向同一个提交 0da02b8，只是标签对象不同',
      detail: "git push\n ! [rejected]        v0.2.1 -> v0.2.1 (already exists)",
      tagConflict: {
        tag: 'v0.2.1',
        remote: 'origin',
        sameCommit: true,
        localCommit: '0da02b8',
        remoteCommit: '0da02b8',
      },
    });

    renderSync();
    await act(async () => {
      await useAppStore.getState().pushAll();
    });

    expect(await screen.findByText('远端已有同名标签，指向同一个提交')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '先拉取（--ff-only）' })).toBeNull();
    expect(screen.getByText(/只是标签对象不同/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '覆盖远端标签' }));
    await waitFor(() => {
      expect(mock.count('override_tag')).toBe(1);
    });
    expect(mock.lastArgs('override_tag')).toMatchObject({ tag: 'v0.2.1', remote: 'origin' });
    await waitFor(() => {
      expect(useAppStore.getState().toasts.some((item) => item.title.includes('已覆盖远端标签'))).toBe(true);
    });
  });

  /**
   * 指向不同提交的同名标签是真正冲突：不给一键覆盖，只引导去终端自己决定。
   */
  it('TAG_EXISTS_OTHER_COMMIT → 不提供「覆盖远端标签」', async () => {
    mock = installMockGit({ tags: ['v0.2.1'] });
    await openRepo();
    mock.failOnceError('push_tag', {
      code: 'TAG_EXISTS_OTHER_COMMIT',
      message: '标签 v0.2.1 在本地指向 bbbbbbb，在远端指向 aaaaaaa',
      detail: "git push\n ! [rejected]        v0.2.1 -> v0.2.1 (already exists)",
      tagConflict: {
        tag: 'v0.2.1',
        remote: 'origin',
        sameCommit: false,
        localCommit: 'bbbbbbb',
        remoteCommit: 'aaaaaaa',
      },
    });

    renderSync();
    await act(async () => {
      await useAppStore.getState().pushTag('v0.2.1');
    });

    expect(await screen.findByText('远端已有同名标签，指向不同的提交')).toBeInTheDocument();
    const modal = document.querySelector('.modal') as HTMLElement;
    expect(within(modal).queryByRole('button', { name: '覆盖远端标签' })).toBeNull();
    expect(within(modal).queryByRole('button', { name: '先拉取（--ff-only）' })).toBeNull();
    expect(within(modal).getByRole('button', { name: '打开终端' })).toBeInTheDocument();
  });

  /**
   * v0.3.4：R-11 的主按钮从「复制仓库地址」换成「登录」。
   *
   * v1.2.5：那层「需要登录这个站点」的中间屏**整个删掉了** —— 推送因认证失败之后
   * 直接弹登录卡，不要再让用户先点一次「登录」。本站是 github.com，所以「或」下面
   * 那颗是 GitHub 按钮（带图标的 device flow 入口），而不是通用的「使用网页授权」。
   * 顺带守一条 store 侧的契约：失败时记下了「等一下要重推哪个仓库」。
   */
  it('AUTH_REQUIRED → 直接弹登录卡（用户名 / 密码 + GitHub 按钮）（R-11）', async () => {
    mock = installMockGit({ ahead: 1 });
    await openRepo();
    mock.failOnce('push', 'AUTH_REQUIRED', 'fatal: Authentication failed');

    renderSync();
    await userEvent.click(byId('pushBtn'));

    // 工具栏上也有一个 icon-only 的「打开终端」，这里只在弹窗范围内断言
    const modal = await waitFor(() => {
      const found = document.querySelector('.modal');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    const inModal = within(modal);
    // 直接是登录卡：没有中间那屏的标题，也没有那颗多余的「登录」按钮
    expect(inModal.queryByText('需要登录这个站点')).toBeNull();
    expect(inModal.getByText('你还未登录')).toBeInTheDocument();
    expect(inModal.queryByRole('button', { name: '登录' })).toBeNull();
    // 探测回来后表单就在（不必再点一次什么）
    expect(await inModal.findByLabelText('用户名')).toBeInTheDocument();
    expect(inModal.getByLabelText('密码')).toBeInTheDocument();
    expect(inModal.getByRole('button', { name: '使用 GitHub 登录' })).toBeInTheDocument();
    // 重试记录：登录成功后据此重跑这次推送
    expect(useAppStore.getState().authRetry).toEqual({
      action: 'push',
      repo: 'D:/tmp/fake-repo',
    });
  });
});

describe('Toolbar · ahead / remote / 首次推送（R-5 / P0-9）', () => {
  it('ahead=0 点推送 → 提示「没有需要推送的提交」，不调用 push', async () => {
    mock = installMockGit({ ahead: 0 });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushBtn'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('没有需要推送的提交');
    });
    expect(mock.count('push')).toBe(0);
    // v0.2.4（方案 B）：0 不再渲染成一个灰角标，而是根本不出现
    expect(document.querySelector('.tl-n')).toBeNull();
  });

  it('hasRemote=false → 拉取 / 推送与两个 caret 全禁用，并按「不可用」上样式', async () => {
    mock = installMockGit({ hasRemote: false });
    await openRepo();

    renderSync();
    const syncAll = byId('syncAllBtn');
    const push = byId('pushBtn');
    const syncCaret = byId('syncMenuBtn');
    const pushCaret = byId('pushMenuBtn');

    expect(syncAll).toBeDisabled();
    expect(push).toBeDisabled();
    expect(syncCaret).toBeDisabled();
    expect(pushCaret).toBeDisabled();
    /*
     * v0.2.6：`data-disabled` 是「视觉上的不可用」，只在真没条件时写 1
     * （忙碌不算 —— 那时候底色要留着，否则按钮会闪一下塌下去）。
     */
    expect(syncAll.parentElement?.getAttribute('data-disabled')).toBe('1');
    expect(push.parentElement?.getAttribute('data-disabled')).toBe('1');
    // v0.1.9：`title` 换成自绘 tooltip，文案在悬停 480ms 后才挂到 `.tip` 上。
    // 用 `fireEvent.mouseOver` 而不是 `userEvent.hover`：userEvent 会跳过 disabled 元素
    // 的指针事件，但这几个按钮恰好是 disabled 的（要验的就是禁用原因）。
    fireEvent.mouseOver(syncAll);
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('这个仓库没有配置远程地址');
    }, { timeout: 2000 });

    fireEvent.mouseOut(syncAll);
    fireEvent.mouseOver(push);
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('这个仓库没有配置远程地址');
    }, { timeout: 2000 });
  });

  it('v0.3：有 upstream 时主文案恒为「推送」，副标题 = 上游名、ahead 内联在文案后面', async () => {
    mock = installMockGit({ ahead: 2, hasUpstream: true });
    await openRepo();

    renderSync();
    const push = byId('pushBtn');
    /*
     * 可读名兜底：按钮里除了 `.tl-main` 主文案还有副标题与 ahead 数字，图标类元素也
     * 没有文本 —— 万一以后 `.tl-main` 改结构，按 id 取到的这颗按钮必须仍能被读屏
     * 念成「推送…」，而不是只剩「origin/main 2」。
     */
    expect(push).toHaveAccessibleName(/推送/);
    expect(push.querySelector('.tl-cap')?.textContent).toBe('origin/main');
    // 可用态不写 data-disabled（底色照常铺）
    expect(push.parentElement?.getAttribute('data-disabled')).toBe('0');
    // v0.2.4（方案 B）：数字是 `.tl-main` 里的内联 span，不再是独立的 `.btn-badge`
    expect(push.querySelector('.tl-main')?.textContent).toBe('推送2');
    expect(push.querySelector('.btn-badge')).toBeNull();
    expect(push.querySelector('.tl-n')?.textContent).toBe('2');
    await userEvent.hover(push);
    await waitFor(() => {
      /*
       * v0.3.18：气泡改成三段式，主行只有「推送」两个字，原来的长句搬到了说明行。
       * 断言 `.ti-t` 而不是整段文本 —— 整段里还夹着「2 个待推送提交」，
       * 用 `toHaveTextContent` 会退化成「有这几个字就算过」。
       */
      const bubble = screen.getByRole('tooltip');
      expect(bubble.querySelector('.ti-t')).toHaveTextContent('推送');
      expect(bubble.querySelector('.ti-d')).toHaveTextContent('2 个待推送提交');
    });
  });

  it('无 upstream → 按钮整颗变「发布分支」，副标题是本地分支名、不显示 ahead 数字', async () => {
    mock = installMockGit({ ahead: 0, hasUpstream: false });
    await openRepo();

    renderSync();
    const push = screen.getByRole('button', { name: /发布分支/ });
    expect(push.querySelector('.tl-cap')?.textContent).toBe('main');
    expect(push.querySelector('.tl-main')?.textContent).toBe('发布分支');
    // 没有上游就没有「领先几个」，0 数字会让人误读成「没东西可推」
    expect(push.querySelector('.tl-n')).toBeNull();
    await userEvent.hover(push);
    await waitFor(() => {
      const bubble = screen.getByRole('tooltip');
      expect(bubble.querySelector('.ti-t')).toHaveTextContent('发布分支');
      expect(bubble.querySelector('.ti-d')).toHaveTextContent('远端还没有 origin/main');
    });
  });

  it('首次推送（ahead=0 但无 upstream）也会真的调用 push，并提示已关联上游', async () => {
    mock = installMockGit({ ahead: 0, hasUpstream: false });
    await openRepo();

    renderSync();
    await userEvent.click(screen.getByRole('button', { name: /发布分支/ }));

    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
  });
});

describe('Toolbar · 拉取 / 获取更新（v0.2.5 拆分）', () => {
  it('点主按钮「拉取」→ 只 pull 当前分支，不碰其他分支', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncAllBtn'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('已经是最新的');
    });
    expect(mock.count('pull')).toBe(1);
    // v0.2.5：主按钮只拉当前分支，「顺带更新旁支」挪进了菜单
    expect(mock.count('update_all_branches')).toBe(0);
    // 也没有独立的「更新旁支」按钮
    expect(screen.queryByRole('button', { name: /更新旁支/ })).toBeNull();
  });

  it('菜单「获取更新」→ pull 成功 → 后台 update_all_branches 一次 → 弹「已顺带更新…」', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('获取更新'));

    // 第一条：主干的结果；第二条：后台把旁支也更新了
    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('已经是最新的');
    });
    await waitFor(() => {
      expect(useAppStore.getState().toasts[1]?.title).toBe('已顺带更新 1 个其他分支');
    });
    expect(mock.count('pull')).toBe(1);
    expect(mock.count('update_all_branches')).toBe(1);
  });

  it('菜单「获取更新」：旁支一个都没更新 → 不产生第二条 toast（静默）', async () => {
    mock = installMockGit({
      updateAll: { branches: [], updatedCount: 0, commitCount: 0, skipped: 2 },
    });
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('获取更新'));

    await waitFor(() => {
      expect(mock.count('update_all_branches')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().bgSync).toBeNull();
    });
    expect(useAppStore.getState().toasts.map((item) => item.title)).toEqual(['已经是最新的']);
  });

  it('菜单「获取更新」：pull 失败 → 只报失败，不进入后台更新', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce('pull', 'DIVERGED', 'fatal: Not possible to fast-forward');

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('获取更新'));

    await waitFor(() => {
      expect(useAppStore.getState().busy).toBeNull();
    });
    // 关键：失败时**不进入**后台更新（主干都没更新成功，动旁支只会更难解释）
    expect(mock.count('update_all_branches')).toBe(0);
    expect(useAppStore.getState().bgSync).toBeNull();
  });
});

/**
 * 「变基更新」：`git pull --rebase`（拉取 caret 菜单里的第三项，合并更新之后）。
 *
 * 三条断言分别钉住它的三个要害：
 * 1. 菜单里有它，且位置在「获取更新」之后、分隔线之前；
 * 2. 点它走的是 `pull_rebase`（不是 `pull`，也不是开弹窗）；
 * 3. 工作区脏时**只提醒、不发 IPC** —— git 会直接拒绝带未提交改动的变基。
 */
describe('Toolbar · 变基更新（git pull --rebase）', () => {
  it('拉取 caret 菜单里有「变基更新」，行序在分隔线之前', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));

    expect(screen.getByText('变基更新')).toBeInTheDocument();
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const rows = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item, .menu-sep') ?? []);
    const structure = rows.map((row) =>
      row.classList.contains('menu-sep') ? '—— 分隔线 ——' : (row.querySelector('.mi-main')?.textContent ?? ''),
    );
    expect(structure).toEqual(['获取更新', '合并更新', '变基更新', '—— 分隔线 ——', '强制更新']);
  });

  it('点「变基更新」→ 只调 pull_rebase 一次，并弹后端给的文案', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('变基更新'));

    await waitFor(() => {
      expect(mock.count('pull_rebase')).toBe(1);
    });
    // 关键：不是 `pull`（--ff-only 做不到这件事），也不是弹窗式动作
    expect(mock.count('pull')).toBe(0);
    expect(useAppStore.getState().overlay).toBeNull();
    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('已把 1 个本地提交变基到 origin/main');
    });
  });

  it('工作区有未提交改动 → 只 toast「先提交或贮藏」，不发 IPC', async () => {
    mock = installMockGit({ files: [change('src/App.tsx', false)] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('变基更新'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('先提交或贮藏这些改动再变基');
    });
    expect(mock.count('pull_rebase')).toBe(0);
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('冲突（OPERATION_CONFLICT）→ toast 说清「仓库停在半路」，绝不按普通失败处理', async () => {
    mock = installMockGit({});
    await openRepo();
    mock.failOnce(
      'pull_rebase',
      'OPERATION_CONFLICT',
      'CONFLICT (content): Merge conflict in a.txt\nerror: could not apply 1234567',
    );

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('变基更新'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('变基遇到冲突，仓库停在半路');
    });
    expect(useAppStore.getState().busy).toBeNull();
    // 不弹「操作失败」那种模态：冲突需要用户决策，不该只留一条 error toast 了事
    expect(useAppStore.getState().overlay).toBeNull();
  });
});

describe('Toolbar · 合并更新（git pull --no-rebase）', () => {
  it('拉取 caret 菜单里有「合并更新」，排在「获取更新」之后、「变基更新」之前', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));

    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const order = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? []).map(
      (row) => row.querySelector('.mi-main')?.textContent ?? '',
    );
    // 「动得越少越靠前」：获取更新（纯快进）→ 合并（hash 不变）→ 变基（改写 hash）
    expect(order).toEqual(['获取更新', '合并更新', '变基更新', '强制更新']);
  });

  it('点「合并更新」→ 只调 pull_merge 一次，并弹后端给的文案', async () => {
    mock = installMockGit({});
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('合并更新'));

    await waitFor(() => {
      expect(mock.count('pull_merge')).toBe(1);
    });
    // 关键：不是 `pull`（--ff-only 做不到），也不是 `pull_rebase`（那是另一种解法）
    expect(mock.count('pull')).toBe(0);
    expect(mock.count('pull_rebase')).toBe(0);
    expect(useAppStore.getState().overlay).toBeNull();
    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe(
        '已合并 2 个提交（origin/main），生成了一条合并提交',
      );
    });
  });

  /**
   * 这一条是**与变基故意相反**的地方：变基有一点未提交改动就整体拒绝，合并只管
   * 「这次要动的那些文件」。所以前端不能照抄变基那道预检 —— 抄了就等于把一个本来
   * 能成功的操作挡在门外。
   */
  it('工作区有未提交改动也照样发 IPC（合并与变基在这点上故意不同）', async () => {
    mock = installMockGit({ files: [change('src/App.tsx', false)] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('合并更新'));

    await waitFor(() => {
      expect(mock.count('pull_merge')).toBe(1);
    });
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('冲突（OPERATION_CONFLICT）→ 把后端那句「怎么收尾」原样给用户，不弹通用失败框', async () => {
    mock = installMockGit({});
    await openRepo();
    // 后端 `sync::merge_failure` 的原话：合并没有 --continue，解决完直接 commit
    const { invokeMock } = await import('../../test/gitMock');
    invokeMock.mockImplementationOnce((async () => {
      throw {
        code: 'OPERATION_CONFLICT',
        message: '合并遇到冲突：解决冲突后执行 `git commit` 完成合并（要放弃就 `git merge --abort`）',
        detail: 'CONFLICT (content): Merge conflict in a.txt',
      };
    }) as never);

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(screen.getByText('合并更新'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('合并遇到冲突，仓库停在半路');
    });
    expect(useAppStore.getState().toasts[0]?.sub).toContain('git commit');
    expect(useAppStore.getState().toasts[0]?.sub).toContain('git merge --abort');
    expect(useAppStore.getState().overlay).toBeNull();
    expect(useAppStore.getState().busy).toBeNull();
  });
});

describe('Toolbar · caret 菜单（v0.3.1）', () => {
  it('拉取 caret → 「获取更新」+「强制更新」，不含「撤销提交」', async () => {
    mock = installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('syncMenuBtn'));
    expect(screen.getByText('获取更新')).toBeInTheDocument();
    expect(screen.getByText('强制更新')).toBeInTheDocument();
    // 拉取那颗菜单里永远不该出现撤销项（它属于推送）
    expect(screen.queryByText('撤销提交')).toBeNull();

    await userEvent.click(screen.getByText('强制更新'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'forceUpdate' });
  });

  it('推送 caret → 「一键推送」+「撤销提交」，不含「强制更新」', async () => {
    // HEAD 标成「未推送」→ 撤销项可用（已推送的情况由 SyncSplitModals 单独钉）
    mock = installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0', 'v1.1.0'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushMenuBtn'));
    expect(screen.getByText('一键推送')).toBeInTheDocument();
    expect(screen.getByText('撤销提交')).toBeInTheDocument();
    // 推送那颗菜单里永远不该出现「强制更新」（它属于获取更新）
    expect(screen.queryByText('强制更新')).toBeNull();

    await userEvent.click(screen.getByText('撤销提交'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'undoCommit' });
  });

  /**
   * 「一键推送」是**动作**而不是弹窗 —— 点它直接发 `push_all`
   * （一次把当前分支的提交 + 本地全部标签推上去），且只发一次。
   */
  it('推送 caret → 点「一键推送」调用 push_all 一次，并给成功 toast', async () => {
    mock = installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0', 'v1.1.0'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushMenuBtn'));
    await userEvent.click(screen.getByText('一键推送'));

    await waitFor(() => {
      expect(mock.count('push_all')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('已推送 1 个提交、2 个标签');
    });
    // 不是弹窗式动作：不该开任何 overlay
    expect(useAppStore.getState().overlay).toBeNull();
  });

  /**
   * v0.2.3：**没有标签也能用**。
   *
   * 这条原来是反过来的（没标签 → 禁用）。改成「一键推送」之后，它同时承担推提交，
   * 所以禁用条件只剩「没有 remote / 正在忙」—— 否则一个还没打过 tag 的仓库永远
   * 用不了这个入口，恰好是最需要「一把推干净」的场景。
   */
  it('本地没有标签 → 「一键推送」仍然可用（它还要推提交）', async () => {
    mock = installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushMenuBtn'));
    const item = screen.getByText('一键推送').closest('button');
    expect(item).not.toBeDisabled();
    expect(item?.getAttribute('data-tip')).toBe(
      '一键推送 · 当前分支的提交 + 全部本地标签（不碰其他分支）',
    );
  });

  /**
   * 菜单的**结构与行序**。
   *
   * `labels()` 断言只扫 `.mi-main`，证明不了两件事：
   * 1. 两项之间那条分隔线还在（分隔线不是 `.mi-main`，少了它断言照样绿）；
   * 2. 推送这颗菜单里没有混进获取更新那颗的「强制更新」（反向也要看一眼）。
   */
  it('推送菜单 =「一键推送」→ 分隔线 →「强制推送」「撤销提交」，且不混入「强制更新」', async () => {
    mock = installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushMenuBtn'));
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const rows = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item, .menu-sep') ?? []);
    const structure = rows.map((row) =>
      row.classList.contains('menu-sep') ? '—— 分隔线 ——' : (row.querySelector('.mi-main')?.textContent ?? ''),
    );
    /*
     * v0.3.18：「强制推送」与「撤销提交」同属危险项（都是 `data-danger="1"`、都是琥珀色），
     * 以前在两者之间还插过一条分隔线，读起来像「两个不同类别的危险操作」——
     * 分隔线的语义是「这一组不是上一组那一类」，而这两项恰恰是同一类。
     * 现在只有一条线，落在「常规 / 危险」的边界上，与拉取菜单同构
     * （`Toolbar.tsx` 里既有注释：「常规动作在前、危险动作在后，中间一条分隔线隔开」）。
     */
    expect(structure).toEqual([
      '一键推送',
      '—— 分隔线 ——',
      '强制推送',
      '撤销提交',
    ]);
    expect(menu?.textContent).not.toContain('强制更新');

    // 反向：获取更新那颗仍是单一项，没被「一键推送」串过去
    await userEvent.click(byId('syncMenuBtn'));
    const syncMenu = document.querySelector<HTMLElement>('.menu.menu-tool');
    expect(syncMenu?.textContent).toContain('强制更新');
    expect(syncMenu?.textContent).not.toContain('一键推送');
  });

  /**
   * 「只发一条命令」。
   *
   * 现成那条用例只数了 `push_all`，没验 `push` 一次都没发 —— 万一有人把
   * `pushAll` 顺手接到了 `syncPush` 上（或者两个都调），数 `push_all` 依然是 1。
   * 这里把反面也钉住，顺带钉住成功 toast 的三个字段（kind / 主 / 副）。
   */
  it('点「一键推送」绝不发 push，成功 toast 是 ok + 数量文案', async () => {
    mock = installMockGit({ ahead: 2, unpushed: ['9b43b16aa'], tags: ['v1.0.0', 'v1.1.0'] });
    await openRepo();

    renderSync();
    await userEvent.click(byId('pushMenuBtn'));
    await userEvent.click(screen.getByText('一键推送'));

    await waitFor(() => {
      expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
    });
    expect(mock.count('push_all')).toBe(1);
    expect(mock.count('push')).toBe(0);
    const toast = useAppStore.getState().toasts[0];
    expect(toast?.kind).toBe('ok');
    expect(toast?.title).toBe('已推送 2 个提交、2 个标签');
    expect(toast?.sub).toBe('提交和标签都已同步到远端');
  });
});

/* ============ v0.5：忙碌指示只作用于「当前仓库」 ============ */

describe('Toolbar · 写操作期间切到别的仓库', () => {
  /*
   * v0.3.1：忙碌文案去掉了句尾省略号（`推送中…` → `推送中`，store 里 `busy.label` 同步改了）。
   * 两条链路都验一遍：拉取主按钮读 `busy.label ?? '拉取中'`（store 写的字面量），
   * 推送主按钮读 Toolbar 自己的 `pushBusyLabel` —— 现在两处渲染出来都不带省略号。
   * 夹具跟着 store 的定稿写法走，不再保留旧值（旧值的兼容性由 `lib/tabs.test.ts` 那组守）。
   *
   * v0.3.8：忙碌指示的**载体换了**。原来断言主按钮里的图标挂着 `.spin`（无限旋转），
   * 用户明确要求「去掉拉取 / 推送图标的旋转动画」，`.spin` 那条规则也一并删除；
   * 现在忙碌态是整颗 `.tool-split` 上的一层文案覆盖 `.tool-busy`（主按钮内只留图标）。
   * 所以这里的两条 `.spin` 断言翻成「覆盖层在不在 + 文案对不对」—— 判据仍然落在
   * **同一个仓库作用域**上（切走就该没有），没有放宽。
   */
  it('A 推送中切到 B：工具栏无忙碌文案、按钮可用；切回 A 恢复「推送中」', async () => {
    mock = installMockGit({ ahead: 3 });
    await openRepo(); // 只有一个仓库，path 即 D:/tmp/fake-repo
    const path = 'D:/tmp/fake-repo';

    // A 正在推送；人切到了另一个仓库 B
    await act(async () => {
      useAppStore.setState({
        busy: { kind: 'push', label: '推送中', path },
        activeTab: 'D:/tmp/other-repo',
      });
    });

    const { container, rerender } = render(<Toolbar />);
    const pushBtn = byId('pushBtn');
    const syncBtn = byId('syncAllBtn');
    // 不在目标仓库 → 按钮可用、没有「推送中」、也没有那层忙碌文案
    expect(pushBtn).not.toBeDisabled();
    expect(syncBtn).not.toBeDisabled();
    expect(pushBtn.closest('.tool-split')?.querySelector('.tool-busy')).toBeNull();
    expect(container.textContent).not.toContain('推送中');

    // 切回 A → 忙碌指示恢复
    await act(async () => {
      useAppStore.setState({ activeTab: path });
    });
    rerender(<Toolbar />);
    const pushBtnBack = byId('pushBtn');
    expect(pushBtnBack).toBeDisabled();
    const busyLayer = pushBtnBack.closest('.tool-split')?.querySelector('.tool-busy') ?? null;
    expect(busyLayer?.textContent).toBe('推送中');
    // 主按钮里不再有文字（只留图标）—— 文案已经完全搬到覆盖层
    expect(pushBtnBack.querySelector('.tl')).toBeNull();
    expect(container.textContent).toContain('推送中');
  });
});
