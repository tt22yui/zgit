// @vitest-environment jsdom
/**
 * 拉取 / 推送按钮的「不确定态」进度（感知修复）。
 *
 * 要防的是这条回归：点了拉取之后，凭据助手 → 建连 → 服务端枚举打包这几段
 * 一共可能几十秒，而进度条**必须等第一个 tick 才存在于 DOM**，
 * 所以整段用户只看到一个转圈，以为「点了没反应」。
 *
 * 现在：`busy.kind === 'pull'`（push 同理）且本轮还没有任何 tick 时，
 * 按钮里画一条不确定态滑条（`[data-indeterminate="1"]`）；
 * 首个 tick 到达就换成确定态宽度条，结束时两者都必须消失。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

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
    // 关键：进度也是全局单例，上一个用例的 tick 必须清掉
    progress: null,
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

/** 不确定态标记（画在整颗分段按钮里的那条循环滑条）。 */
function indet(): Element | null {
  return document.querySelector('[data-indeterminate="1"]');
}

/** 确定态的填充块（不确定态下必须不存在，反之亦然）。 */
function fill(): HTMLElement | null {
  return document.querySelector('.btn-prog-fill');
}

async function openRepo(): Promise<void> {
  installMockGit({ hasRemote: true });
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
  });
  render(
    <>
      <Toolbar />
      <TooltipLayer />
    </>,
  );
}

beforeEach(() => {
  resetStore();
});

describe('Toolbar · 拉取按钮的不确定态进度', () => {
  it('busy.kind=pull 且本轮还没有 tick → 画不确定态；首个 tick 到达即换成确定态', async () => {
    await openRepo();

    // 用户点了拉取：busy 已经挂上，但后端一帧都还没发
    act(() => {
      useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO }, progress: null });
    });
    expect(indet()).not.toBeNull();
    // 不确定态不能同时画出确定态的填充块（否则就是「空条 + 滑条」两套并置）
    expect(fill()).toBeNull();

    /*
     * 第一帧到了：服务端枚举阶段（那行没有百分号，后端按 0% 上报）。
     * 条宽必须立刻非 0 —— 否则和「还在等」看不出区别。
     */
    act(() => {
      useAppStore.getState().setProgress({
        kind: 'pull',
        path: REPO,
        phase: '枚举对象',
        percent: 0,
        detail: '',
      });
    });
    expect(indet()).toBeNull();
    const bar = fill();
    expect(bar).not.toBeNull();
    expect(Number.parseFloat(bar?.style.width ?? '0')).toBeGreaterThanOrEqual(3);

    // 结束：清进度 + 放手 busy → 按钮上不留任何痕迹
    act(() => {
      useAppStore.getState().setProgress(null);
      useAppStore.setState({ busy: null });
    });
    expect(indet()).toBeNull();
    expect(fill()).toBeNull();
  });

  it('结束（失败 / 超时）时 busy 被撤掉 → 不确定态收回，不留假进度', async () => {
    await openRepo();

    act(() => {
      useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO }, progress: null });
    });
    expect(indet()).not.toBeNull();

    act(() => {
      useAppStore.setState({ busy: null });
    });
    expect(indet()).toBeNull();
    expect(document.querySelector('.btn-prog')).toBeNull();
  });

  it('切到别的仓库 → 当前工具栏不再画不确定态（忙碌的确实是别的仓库）', async () => {
    await openRepo();

    act(() => {
      useAppStore.setState({
        busy: { kind: 'pull', label: '拉取中', path: 'D:/tmp/other-repo' },
        progress: null,
      });
    });
    expect(indet()).toBeNull();
  });

  it('推送按钮共用同一套判据：busy.kind=push 且无 tick → 不确定态', async () => {
    await openRepo();

    act(() => {
      useAppStore.setState({ busy: { kind: 'push', label: '推送中', path: REPO }, progress: null });
    });
    // 推送那颗按钮里也画出来了（`#pushBtn` 所在的整颗 `.tool-split` 之内）
    const pushBtn = document.querySelector('#pushBtn');
    const pushSplit = pushBtn?.closest('.tool-split') ?? null;
    expect(pushBtn?.querySelector('[data-indeterminate="1"]')).toBeNull();
    expect(pushSplit?.querySelector('[data-indeterminate="1"]')).not.toBeNull();

    act(() => {
      useAppStore.getState().setProgress({
        kind: 'push',
        path: REPO,
        phase: '写入对象',
        percent: 10,
        detail: '1/10',
      });
    });
    expect(pushSplit?.querySelector('[data-indeterminate="1"]')).toBeNull();
    /*
     * v0.2.7：进度层不再挂在 `<button>` 里，而是整颗 `.tool-split` 的第一个子元素
     * （否则 32px 的 caret 区永远填不满）。所以这里必须从 `.tool-split` 上找，
     * 从 `#pushBtn` 里找会永远是 null。
     */
    expect(pushSplit?.querySelector('.btn-prog-fill')).not.toBeNull();
  });
});

/*
 * 忙碌态的两个标记（v0.3.17 收口）：`is-busy` + `aria-busy="true"`。
 *
 * 为什么需要它们：`.btn.primary[disabled]` 这一轮拆成了「空闲禁用 = 中性灰」与
 * 「忙碌 = 实色白字」两条规则，靠的正是 `.is-busy`；读屏软件那边也要能分清
 * 「暂时在跑」与「没条件（没有 remote）」。这两颗主按钮虽然不吃 `.btn.primary`
 * 那条规则（它们是 `.btn.tool-2l`，靠 `.tool-split` 画底色），但语义与钩子必须一致。
 */
describe('Toolbar · 忙碌按钮的 is-busy / aria-busy', () => {
  const pullButton = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>('#syncAllBtn');
  const pushButton = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>('#pushBtn');

  it('忙碌时挂上，空闲 / 结束后撤掉；拉取的忙碌不串到推送那颗上', async () => {
    await openRepo();

    // 空闲：既没有 is-busy，也不报 aria-busy
    expect(pullButton()?.className).not.toContain('is-busy');
    expect(pullButton()?.hasAttribute('aria-busy')).toBe(false);

    act(() => {
      useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO }, progress: null });
    });
    expect(pullButton()?.className).toContain('is-busy');
    expect(pullButton()?.getAttribute('aria-busy')).toBe('true');
    expect(pushButton()?.className).not.toContain('is-busy');
    expect(pushButton()?.hasAttribute('aria-busy')).toBe(false);

    act(() => {
      useAppStore.setState({ busy: { kind: 'push', label: '推送中', path: REPO }, progress: null });
    });
    expect(pushButton()?.className).toContain('is-busy');
    expect(pushButton()?.getAttribute('aria-busy')).toBe('true');
    expect(pullButton()?.className).not.toContain('is-busy');

    // 结束：两个标记一起收回（不留「一直在忙」的读屏播报）
    act(() => {
      useAppStore.setState({ busy: null });
    });
    expect(pullButton()?.hasAttribute('aria-busy')).toBe(false);
    expect(pushButton()?.hasAttribute('aria-busy')).toBe(false);
  });

  it('「没条件」（没有 remote）是禁用但不报忙碌：那是持久态，不是进行中', async () => {
    installMockGit({ hasRemote: false });
    await act(async () => {
      await useAppStore.getState().openRepo(REPO);
    });
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );
    expect(pullButton()?.disabled).toBe(true);
    expect(pullButton()?.className).not.toContain('is-busy');
    expect(pullButton()?.hasAttribute('aria-busy')).toBe(false);
  });
});
