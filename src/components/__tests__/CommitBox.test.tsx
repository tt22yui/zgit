// @vitest-environment jsdom
/**
 * 提交框（S-30 / P0-8 / AC-12 / R-4 / R-6）组件级测试。
 *
 * 覆盖：
 * 1. 禁用规则：已暂存=0 或缺提交信息都禁用，两者齐备才可用；
 * 2. 副文案「将提交 N 个文件 · 另有 M 个未暂存不提交」实时更新（空态整行不渲染）；
 * 3. `Ctrl+Enter` 提交；单独 `Enter` 不提交（换行）；
 * 4. 「提交后立即推送」开关：开 → 提交后自动 push，关 → 不 push；
 * 5. R-6：身份未配置时禁用 + 内联可复制命令 + 「我已配置好，重新检测」；
 * 6. v0.4.4：提交成功后视图**原地不动**（不论是否还有未暂存、是否跟着推送），也不再自动选中新提交。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CommitBox } from '../CommitBox';
import { TooltipLayer } from '../Tooltip';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults, PREF_KEY } from '../../lib/prefs';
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

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/** 提交按钮（文案会在「提交 / 提交中…」之间切换，这里用不带 role 的文案定位）。 */
function submitButton(): HTMLButtonElement {
  const button = screen.getByRole('button', { name: '提交' });
  return button as HTMLButtonElement;
}

function messageBox(): HTMLTextAreaElement {
  const box = document.getElementById('msgBox');
  if (!(box instanceof HTMLTextAreaElement)) {
    throw new Error('提交框 textarea 缺失');
  }
  return box;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('CommitBox · 禁用规则与副文案（AC-12）', () => {
  it('已暂存=0 → 按钮禁用，空态不再挂那行橙字（v0.4.12）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();

    // v0.5：悬停提示改自绘气泡（三段式），断言从原生 `title` 改成气泡里的说明行
    render(
      <>
        <CommitBox />
        <TooltipLayer />
      </>,
    );
    expect(submitButton()).toBeDisabled();
    /*
     * v0.4.12：空态那行「暂存区为空，先暂存文件才能提交」整行删掉 ——
     * 同一句话按钮气泡里已经有了（下面三段断言），空态里再说一遍是重复且像报警。
     */
    expect(screen.queryByText('暂存区为空，先暂存文件才能提交')).toBeNull();
    expect(submitButton().getAttribute('title')).toBeNull();
    fireEvent.mouseOver(submitButton());
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('提交');
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent(
        '暂存区为空，先把要提交的文件暂存起来',
      );
      expect(screen.getByRole('tooltip').querySelector('.ti-c')).toHaveTextContent('git add');
    });
  });

  it('已暂存≥1 但信息为空 → 仍禁用；两者齐备 → 可用', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    render(<CommitBox />);
    expect(submitButton()).toBeDisabled();
    expect(screen.getByText('将提交 1 个文件')).toBeInTheDocument();

    await userEvent.type(messageBox(), 'feat: 增加提交框');
    await waitFor(() => {
      expect(submitButton()).toBeEnabled();
    });
  });

  it('副文案实时反映「另有 M 个未暂存不提交」', async () => {
    mock = installMockGit({
      files: [change('src/a.ts', true), change('src/b.ts', false), change('src/c.ts', false)],
    });
    await openRepo();

    render(<CommitBox />);
    expect(screen.getByText('将提交 1 个文件 · 另有 2 个未暂存不提交')).toBeInTheDocument();
  });
});

describe('CommitBox · 提交动作（AC-12）', () => {
  it('Ctrl+Enter 触发 commit，提交信息原样传给后端', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 快捷键提交');
    expect(mock.count('commit')).toBe(0);

    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    expect(mock.lastArgs('commit')).toEqual({ path: 'D:/tmp/fake-repo', message: 'feat: 快捷键提交' });
  });

  it('单独 Enter 不提交（只换行）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    render(<CommitBox />);
    await userEvent.type(messageBox(), '第一行');
    fireEvent.keyDown(messageBox(), { key: 'Enter' });

    expect(mock.count('commit')).toBe(0);
  });

  it('已暂存=0 时点按钮不会发 commit（UI 禁用只是兜底，store 也有守卫）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: xxx');
    await userEvent.click(submitButton());
    expect(mock.count('commit')).toBe(0);
  });

  it('「提交后立即推送」打开时，提交成功后自动 push', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], ahead: 2 });
    await openRepo();

    /*
     * v0.3.9（计划第 10 条）：出厂默认改成了 **关**，所以这里**显式**把开关打开
     * —— 这条用例验的是「打开时会不会自动 push」，不该依赖出厂默认值。
     * 中间保留一次关→开的往返，仍然证明是「开关驱动」而不是恒定行为。
     */
    act(() => {
      useAppStore.getState().setPref('pushAfter', true);
    });
    render(<CommitBox />);
    const toggle = screen.getByRole('switch', { name: /提交后立即推送/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await userEvent.type(messageBox(), 'feat: 提交并推送');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
  });

  it('关掉「提交后立即推送」后不再调用 push', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], ahead: 2 });
    await openRepo();

    /*
     * v0.3.9：出厂默认是关，这条要验「关掉之后不 push」，所以先显式打开再关 ——
     * 否则初始就是关的，点一下反而打开，测的就不是这件事了。
     */
    act(() => {
      useAppStore.getState().setPref('pushAfter', true);
    });
    render(<CommitBox />);
    await userEvent.click(screen.getByRole('switch', { name: /提交后立即推送/ }));
    expect(useAppStore.getState().pushAfter).toBe(false);

    await userEvent.type(messageBox(), 'feat: 只提交');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    expect(mock.count('push')).toBe(0);
  });

  it('提交后仍有未暂存改动 → 留在变更页（视图原地不动）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true), change('src/b.ts', false)] });
    await openRepo();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 部分提交');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      // 提交成功会清空输入框，用它当「这一轮确实落地了」的信号
      expect(useAppStore.getState().msg).toBe('');
    });
    expect(useAppStore.getState().view).toBe('changes');
  });

  /*
   * v0.4.4（用户报的 bug）：**工作区全干净**时提交完不再被拽到历史。
   *
   * 旧行为是「全干净 → `setView('history')` + `selectCommit(新 hash)`」，用户正看着
   * 变更页剩下的内容，视图被换走还得自己点回来。现在一律停在原页签。
   *
   * `commit` 那条断言的口径：`applyLog` 的「选中项离开列表就重选首行」是另一套逻辑，
   * 这里要钉的是**提交动作本身不再 `selectCommit(新提交)`** —— 提交后列表首行是
   * `newcomm1`，而选中项仍是提交前那条老 HEAD（它还在第二行，没「离开列表」）。
   *
   * 断言写成「与提交前**同一个 hash**」而不是只写 `not.toBe('newcomm1')`：后者在
   * 选中项恰好是 `null` 时也会成立（那就成了空转）。所以先钉住基准值是个真实 hash，
   * 再断言它一个字没动 —— 旧实现里 `selectCommit(result.hash)` 会把它改成 `newcomm1`。
   */
  it('提交后工作区全干净 → 仍留在变更页，且不自动选中新提交', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    // 基准：首屏 `applyLog` 已选中列表首行（老 HEAD）
    const selectedBefore = useAppStore.getState().commit;
    expect(selectedBefore, '基准选中项必须是真实 hash，否则「没变」这条断言等于空转').not.toBeNull();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 全部提交');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().msg).toBe('');
    });
    expect(useAppStore.getState().view).toBe('changes');
    // 选中项没被换走（旧实现会在这里变成 `newcomm1`）
    expect(useAppStore.getState().commit).toBe(selectedBefore);
    expect(useAppStore.getState().commit).not.toBe('newcomm1');
  });
});

/**
 * v0.4.4：「提交并推送」这一侧也要钉死（用户报的第二问）。
 *
 * 改动前「提交并推送」**真机上**看起来不跳，但原因很脆：`CommitBox` 只在
 * 「`pushAfter` 打开 **且** 页面里量得到 `#pushBtn`」时才给 `commitChanges` 传
 * `keepView: true`（落点是推送按钮才算 B 支）。而 store 自己的 A 支没有这层保护 ——
 * `pushAfter` 打开却没有远端（`pushSplit` 同样是 null）时，工作区一干净就会被拽到历史，
 * 属于同一类 bug。
 *
 * `keepView` 已随这次改动删除，两条路径现在都由「提交不改视图」这一条规则保证，
 * 所以两个用例都得留着 —— 少了哪条，下一个人给其中一支加回 `setView` 都不会被拦。
 *
 * 注意：这里只渲染 `<CommitBox />`，页面里**没有** `#pushBtn`，所以两条用例的
 * `pushSplit` 都是 null；它们在旧实现下**都会**被切到历史（正好证明这两年用例不是白写的）。
 * 真机「B 支靠 `keepView` 挡住」那半句由 store 的删除保证，不由这两条用例复现。
 */
describe('CommitBox · 提交后视图不跳转（v0.4.4）', () => {
  it('提交并推送（pushAfter 打开 + 有远端）：推完之后仍留在变更页', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], ahead: 2 });
    await openRepo();
    act(() => {
      useAppStore.getState().setPref('pushAfter', true);
    });
    // 前置真的生效了：开关是开的、仓库有远端 —— 否则下面「推完」就无从谈起
    expect(useAppStore.getState().pushAfter).toBe(true);
    expect(useAppStore.getState().repo?.hasRemote).toBe(true);

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 提交并推送');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
    /*
     * 必须等到推送**整条链路收尾**再断言视图：`syncPush` 成功末尾才发这条 toast，
     * 而它内部还有一次 `applyRepo`（会触发 `refreshOpState`）。只等 `push` 计数
     * 会在推送半途就断言，那就验不到「推完之后」。
     */
    await waitFor(() => {
      const titles = useAppStore.getState().toasts.map((toast) => toast.title);
      expect(titles.some((title) => title.includes('已推送'))).toBe(true);
    });
    expect(useAppStore.getState().busy).toBeNull();
    expect(useAppStore.getState().view).toBe('changes');
  });

  it('pushAfter 打开但没有远端（走 A 支）：提交后仍留在变更页', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], hasRemote: false });
    await openRepo();
    act(() => {
      useAppStore.getState().setPref('pushAfter', true);
    });
    // 前置：开关开着、但仓库没有远端 → 走的就是 A 支（不是「开关关着」的同义反复）
    expect(useAppStore.getState().pushAfter).toBe(true);
    expect(useAppStore.getState().repo?.hasRemote).toBe(false);

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 想推但没远端');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().msg).toBe('');
    });
    // 没有远端就不会推（`pushAfter && repo.hasRemote` 的既有条件）
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().view).toBe('changes');
  });

  /*
   * 契约层的一条：**`commitChanges` 自己不碰视图**，跟「从哪个页签发起的」无关。
   *
   * 为什么补：这次一并删掉的还有旧分支里的
   * `else if (get().view !== 'changes') setView('changes')` —— 删掉之后，
   * 「在非变更视图下提交」的行为就没有任何用例守着了。真实路径虽然只有一条
   * （游离 HEAD 的二次确认：弹窗回调里 `commitChanges({ confirmedDetached: true })`，
   * 提交框本身只在变更视图渲染），但它照样是 store 的对外契约，不该靠「碰不到」来兜底。
   *
   * 用例故意留一个**未暂存**文件：旧的第三个分支恰好只在「还有未暂存 且 视图不是
   * 变更」时才会把人拽回变更页 —— 少了它，这条用例在旧实现下必红（`history` → `changes`）。
   */
  it('从历史视图发起提交（游离 HEAD 二次确认）也停在历史 —— 提交本身不改视图', async () => {
    mock = installMockGit({
      files: [change('src/a.ts', true), change('src/b.ts', false)],
      detached: true,
    });
    await openRepo();
    act(() => {
      useAppStore.getState().setMsg('feat: 在历史页确认提交');
      useAppStore.getState().setView('history');
    });
    expect(useAppStore.getState().view).toBe('history');

    await act(async () => {
      await useAppStore.getState().commitChanges({ confirmedDetached: true });
    });

    expect(mock.count('commit')).toBe(1);
    expect(useAppStore.getState().view).toBe('history');
  });

  /*
   * 边界（v0.4.4 复核）：**空仓库的第一个提交**（R-3）是「工作区必然全干净」的极端场景，
   * 也是这次 bug 最容易撞上的那条路 —— 旧实现里它同样会被拽到历史。
   *
   * 注意这里 `commit` 会变成新提交，但**不是提交动作干的**：`applyLog` 末尾那条
   * 「列表从空变非空 → 没有选中项就选首行」在自愈（否则历史页会没有选中态）。
   * 钉住这一条，免得以后有人把「空列表首行」也当成「自动选中新提交」一并删掉。
   */
  it('空仓库首个提交：视图仍留在变更页（选中项由 applyLog 自愈，不是提交动作）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], log: [] });
    await openRepo();
    expect(useAppStore.getState().commit, '空仓库开出来时不该有选中项').toBeNull();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 第一个提交');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().log[0]?.hash).toBe('newcomm1');
    });
    expect(useAppStore.getState().view).toBe('changes');
  });
});

describe('CommitBox · R-6 身份未配置', () => {
  it('按钮禁用、显示两条内联命令与「我已配置好，重新检测」', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], userConfigured: false });
    await openRepo();

    render(
      <>
        <CommitBox />
        <TooltipLayer />
      </>,
    );
    await userEvent.type(messageBox(), 'feat: 身份缺失');

    expect(submitButton()).toBeDisabled();
    const commands = screen.getByText(/git config --global user\.name/);
    expect(commands).toBeInTheDocument();

    /*
     * v0.5：气泡的命令行要**两条都给**。原来只给 `user.name`，用户照抄完仍会被
     * git 拒绝（缺 `user.email`）—— 这条钉的是「别只补一半」。
     */
    fireEvent.mouseOver(submitButton());
    await waitFor(() => {
      const cmd = screen.getByRole('tooltip').querySelector('.ti-c');
      expect(cmd?.textContent).toContain('user.name');
      expect(cmd?.textContent).toContain('user.email');
      // 分两行给（`.ti-c` 是 pre-wrap），不要挤成一行
      expect(cmd?.textContent).toContain('\n');
    });
    expect(commands).toHaveTextContent('git config --global user.email "you@example.com"');
    expect(screen.getByRole('button', { name: '我已配置好，重新检测' })).toBeInTheDocument();

    // 即便绕过 disabled 直接调 store，也会被守卫挡住（不发 commit）
    await act(async () => {
      await useAppStore.getState().commitChanges();
    });
    expect(mock.count('commit')).toBe(0);
  });
});

describe('CommitBox · R-4 游离 HEAD', () => {
  it('游离 HEAD 下提交先弹确认，确认后才真正 commit', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], detached: true });
    await openRepo();

    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 游离提交');
    fireEvent.keyDown(messageBox(), { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toEqual({ kind: 'detachedCommit' });
    });
    expect(mock.count('commit')).toBe(0);

    await act(async () => {
      await useAppStore.getState().commitChanges({ confirmedDetached: true });
    });
    expect(mock.count('commit')).toBe(1);
  });
});

describe('CommitBox · 「提交后立即推送」写入偏好（问题 1）', () => {
  /**
   * 清掉上一轮留下的偏好，并**显式**把开关打开。
   *
   * v0.3.9（计划第 10 条）：出厂默认是关，与这里要验的行为（「打开 → 落盘 → 冷启动仍为新值」）
   * 相反，所以显式构造 `pushAfter: true`，不再依赖默认值。
   */
  function resetPrefs(): void {
    localStorage.removeItem(PREF_KEY);
    useAppStore.setState({ prefs: { ...cloneDefaults(), pushAfter: true }, pushAfter: true });
  }

  it('点开关 → prefs.pushAfter 跟着变，并当场落盘', async () => {
    resetPrefs();
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    render(<CommitBox />);
    const toggle = screen.getByRole('switch', { name: /提交后立即推送/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // 内存镜像与偏好同步（偏好是唯一真相）
    expect(useAppStore.getState().pushAfter).toBe(false);
    expect(useAppStore.getState().prefs.pushAfter).toBe(false);
    // 真的写进了 localStorage，而不是只改内存
    expect(JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}').pushAfter).toBe(false);
  });

  it('重新 bootstrap 仍取新值（镜像从偏好恢复，不会被旧值盖回去）', async () => {
    resetPrefs();
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();

    render(<CommitBox />);
    await userEvent.click(screen.getByRole('switch', { name: /提交后立即推送/ }));
    expect(useAppStore.getState().prefs.pushAfter).toBe(false);

    // 模拟冷启动：先把内存镜像故意打回旧值，再跑一次 bootstrap
    act(() => {
      useAppStore.setState({ pushAfter: true });
    });
    await act(async () => {
      await useAppStore.getState().bootstrap();
    });

    expect(useAppStore.getState().pushAfter).toBe(false);
  });

  it('出厂默认是「关」（v0.3.9 计划第 10 条）', async () => {
    localStorage.removeItem(PREF_KEY);
    const fresh = cloneDefaults();
    // 不显式构造，直接读出厂值
    expect(fresh.pushAfter).toBe(false);
  });
});
