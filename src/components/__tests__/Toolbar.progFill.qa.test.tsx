// @vitest-environment jsdom
/**
 * QA 独立验收：「进度填充铺满整颗分段按钮」（v0.2.7）。
 *
 * 用户的实际反馈是「进度只盖住了主按钮那半，右端 32px 的 caret 一直是灰的，
 * 看起来像填充被人从中间截断了」。根因是结构性的，不是样式没调好：
 * `.btn-prog` 原本是**主 `<button>` 的子元素**，而 HTML 里 button 的绝对定位
 * 子元素被关在按钮自己的包含块内 —— 它物理上跨不过右侧那个**兄弟节点**（caret）。
 *
 * 修法是把进度层提到同级 `<span class="tool-split">` 里、作为第一个子元素，
 * `inset: 0` 才铺满「主按钮 + caret」的整颗。
 *
 * 本文件只钉**结构**（塞回 button 里立刻红）与**收尾状态**（跑满时 `data-done`）。
 * 视觉细节（浓度、圆角收口、前沿线）jsdom 量不出来，留给真机核对。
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
    // 关键：进度是全局单例，上一个用例的 tick 必须清掉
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

/** 按 id 取按钮（找不到直接抛，免得后面一串 `?.` 把失败静默掉）。 */
function byId(id: string): HTMLButtonElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLButtonElement;
}

/** 按钮所属的那颗分段按钮（`.tool-split`）。 */
function splitOf(button: HTMLElement): HTMLElement {
  const split = button.closest('.tool-split');
  if (split === null) {
    throw new Error('按钮不在 .tool-split 里');
  }
  return split as HTMLElement;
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

/**
 * 直接写 store 的 `progress`：`setProgress()` 会用 `overallPercent()` 重算 overall，
 * 这里要的是**指定 overall**，所以绕过它（与 `Toolbar.rebase.qa.test` 一致）。
 */
function setProgressOverall(kind: 'pull' | 'push', overall: number): void {
  act(() => {
    useAppStore.setState({
      busy: { kind, label: kind === 'pull' ? '拉取中' : '推送中', path: REPO },
      progress: {
        path: REPO,
        kind,
        phase: kind === 'pull' ? '接收对象' : '写入对象',
        percent: overall,
        detail: '',
        overall,
      },
    });
  });
}

beforeEach(() => {
  resetStore();
});

describe('进度层结构：挂在整颗分段按钮上，不在 <button> 里', () => {
  it('拉取：进度层不是 #syncAllBtn 的子孙，而是 .tool-split 的第一个元素子节点', async () => {
    await openRepo();
    setProgressOverall('pull', 45);

    const button = byId('syncAllBtn');
    /*
     * 这条是本次修复的**核心契约**：一旦有人把 `<span class="btn-prog">` 挪回
     * `<button>` 里（看起来更「内聚」，但会让填充永远停在接缝处），这条立刻红。
     */
    expect(button.querySelector('.btn-prog')).toBeNull();

    const split = splitOf(button);
    /*
     * 用 `children` 遍历而不是 `:scope > .btn-prog`：jsdom 对 `:scope` 的支持不稳，
     * `querySelectorAll` 里带 `:scope` 有时静默返回空集 —— 那会让这条断言假绿。
     */
    const childClasses = Array.from(split.children).map((node) => node.className);
    expect(childClasses).toContain('btn-prog');
    // 第一个元素子节点就是进度层：DOM 顺序决定同一 z-index 下的叠放，别靠 z-index 兜
    expect(split.children[0]?.className).toBe('btn-prog');
  });

  it('推送：同一套结构（#pushBtn 里没有 .btn-prog，整颗 split 里有）', async () => {
    await openRepo();
    setProgressOverall('push', 45);

    const button = byId('pushBtn');
    expect(button.querySelector('.btn-prog')).toBeNull();

    const split = splitOf(button);
    const childClasses = Array.from(split.children).map((node) => node.className);
    expect(childClasses).toContain('btn-prog');
    expect(split.children[0]?.className).toBe('btn-prog');
  });

  it('不确定态走同一套结构（不在按钮里）', async () => {
    await openRepo();
    act(() => {
      useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO }, progress: null });
    });

    const button = byId('syncAllBtn');
    expect(button.querySelector('[data-indeterminate="1"]')).toBeNull();
    const split = splitOf(button);
    expect(split.children[0]?.getAttribute('data-indeterminate')).toBe('1');
  });
});

describe('确定态的收尾：overall 跑满时 data-done="1"', () => {
  /*
   * 为什么需要这个标记：填充跨到 caret 区之后，那条 2px 的 `--accent` 前沿亮线
   * 会正好压在 caret 的 10px 圆角弧上 —— 一段直线插在弧里读起来像「没收干净」。
   * 所以跑满时由 CSS 把它隐藏（`.btn-prog[data-done="1"] .btn-prog-fill::after`）。
   *
   * 阈值取 99 而不是 100：overall 是 `overallPercent()` 算出来的浮点叠加，
   * 阶段权重相加不保证落在整 100 上，钉死 100 会导致「明明跑完了线还在」。
   */
  it('overall = 99 / 100 → data-done="1"；overall = 98 → "0"', async () => {
    await openRepo();

    setProgressOverall('pull', 98);
    const split = splitOf(byId('syncAllBtn'));
    expect(split.querySelector<HTMLElement>('.btn-prog')?.dataset.done).toBe('0');

    setProgressOverall('pull', 99);
    expect(split.querySelector<HTMLElement>('.btn-prog')?.dataset.done).toBe('1');

    setProgressOverall('pull', 100);
    expect(split.querySelector<HTMLElement>('.btn-prog')?.dataset.done).toBe('1');
  });

  it('推送按钮同一条规则（一处逻辑两颗按钮共用）', async () => {
    await openRepo();

    setProgressOverall('push', 98);
    let split = splitOf(byId('pushBtn'));
    expect(split.querySelector<HTMLElement>('.btn-prog')?.dataset.done).toBe('0');

    setProgressOverall('push', 100);
    split = splitOf(byId('pushBtn'));
    expect(split.querySelector<HTMLElement>('.btn-prog')?.dataset.done).toBe('1');
  });

  it('填充宽度仍然是 overall（跨阶段不归零），换成整颗容器宽度后语义不变', async () => {
    await openRepo();
    setProgressOverall('pull', 62);

    const split = splitOf(byId('syncAllBtn'));
    const fill = split.querySelector<HTMLElement>('.btn-prog-fill');
    expect(fill?.style.width).toBe('62%');
  });
});
