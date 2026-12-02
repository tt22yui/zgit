// @vitest-environment jsdom
/**
 * 「提交入袋」动效的**接线与结果态**（v0.3.17 · 计划第 26 条）。
 *
 * jsdom 没有 WAAPI（`Element.prototype.animate` 不存在），所以这里只能覆盖**降级路径**：
 * 不生成任何卡片，但「提交 → 播报 → 历史首行展开」这条链必须和飞行动画那一支给出
 * 同一套结果（原型也强调过这一点，否则开/关动效会变成两种行为）。
 *
 * 几何与相位在 `hooks/__tests__/commitStuff.test.ts`（纯函数），
 * 皮肤在 `src/commitStuff.css.test.ts`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CommitBox } from '../CommitBox';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

let mock: MockGit;

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    commitDetail: null,
    view: 'changes',
    commit: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: false,
    overlay: null,
    busy: null,
    committing: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    prefs: cloneDefaults(),
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

function submitButton(): HTMLButtonElement {
  return document.querySelector('.btn.primary') as HTMLButtonElement;
}

function messageBox(): HTMLTextAreaElement {
  return document.getElementById('msgBox') as HTMLTextAreaElement;
}

/**
 * 往 document 里塞一行「刚提交的历史行」，模拟 store 刷新后的列表首行。
 *
 * v0.4.4 之后它的用途变窄了：提交不再切视图，所以停在变更页时**真实 DOM 里没有**
 * `.hist-row`（`receipt` 里那段首行展开自然是 no-op）。只有在「行确实存在」的用例
 * （折行降级那两条）才需要人为铺一行，用来证明保留下来的展开路径没坏。
 */
function seedHistoryRow(hash: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'hist-row';
  row.dataset.hash = hash;
  document.body.appendChild(row);
  return row;
}

/**
 * 造一个固定的 `DOMRect`。
 *
 * jsdom 不做布局：所有 `getBoundingClientRect()` 都是 0，而动效的「演得起来」
 * 恰恰要求按钮 / 输入框 / 落点都能量到宽度 —— 不铺这套矩形，`play()` 会直接判定
 * 几何不足并降级，那条「不折行就照旧演」的用例就变成了一句空话。
 */
function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

/** 让某个元素报出一个固定矩形（对象自己的属性，优先级高于原型）。 */
function stubRect(selector: string, rect: DOMRect): void {
  const element = document.querySelector(selector);
  if (element === null) {
    throw new Error(`没有找到 ${selector}（动效的几何桩铺不上）`);
  }
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rect);
}

/**
 * 铺一套「动效演得起来」的台：一行已暂存文件 + 一个「历史」页签。
 *
 * `CommitBox` 自己只渲染提交框，动效要的两处落点来自别处（变更列表 / 视图切换），
 * 所以这里直接往 `document.body` 里塞最小结构 —— 与 `seedHistoryRow` 同一个思路。
 */
function seedAnimationStage(): void {
  const pane = document.createElement('div');
  pane.className = 'chg-pane is-staged';
  const row = document.createElement('div');
  row.className = 'chg-row';
  row.innerHTML =
    '<span class="p">src/a.ts</span><span class="n"><span class="a">+3</span><span class="d">−1</span></span>';
  pane.appendChild(row);
  document.body.appendChild(pane);

  const viewSwitch = document.createElement('div');
  viewSwitch.className = 'view-switch';
  const tab = document.createElement('button');
  tab.className = 'vs-btn';
  tab.type = 'button';
  tab.textContent = '历史';
  viewSwitch.appendChild(tab);
  document.body.appendChild(viewSwitch);
}

/** 给「提交按钮 / 输入框 / 历史页签 / 暂存行」四处置上可量的矩形。 */
function stubStageGeometry(): void {
  stubRect('.btn.primary', domRect(540, 760, 80, 28));
  stubRect('#msgBox', domRect(380, 700, 160, 40));
  stubRect('.view-switch .vs-btn', domRect(300, 60, 60, 40));
  stubRect('.chg-pane.is-staged .chg-row', domRect(500, 300, 360, 28));
}

/**
 * 让「离屏镜像」这个量法在 jsdom 里成立（v0.3.17 · 计划第 26 条收口第二刀）。
 *
 * jsdom 没有排版：输入框的 `clientWidth` 与镜像的 `offsetHeight` 恒为 0，
 * 于是 `measureWrapped` 会一直退到 `scrollHeight / clientHeight` 那套旧口径 ——
 * 那样「76px 档两行」这条用例就测不到真正的分支。这里给两个假象：
 * 1. 内容宽 328（走镜像路径的前提）；
 * 2. `offsetHeight` 只对镜像节点（`.cs-measure`）生效，由用例按文案给出「几行高」。
 *
 * @param heightOf 给定文案，返回它在镜像里量到的高度（单字 = 一行）
 */
function stubMirrorLayout(heightOf: (text: string) => number): void {
  Object.defineProperty(messageBox(), 'clientWidth', { configurable: true, get: () => 328 });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ): number {
    if (!this.classList.contains('cs-measure')) {
      return 0;
    }
    const text = this.textContent ?? '';
    return text === '' ? 0 : heightOf(text);
  });
}

/**
 * 装一个假的 WAAPI（jsdom 没有 `Element.prototype.animate`）。
 *
 * 不装它，`canAnimate()` 为 false，两条路径都会降级 —— 那样「折行不演」与
 * 「不折行照演」就分不出来了。这里只要有个函数，动效内部并不读返回值。
 */
function installWaapi(): () => void {
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: (): unknown => ({ cancel: () => undefined, finish: () => undefined }),
  });
  return () => {
    if (original === undefined) {
      delete (Element.prototype as unknown as Record<string, unknown>)['animate'];
      return;
    }
    Object.defineProperty(Element.prototype, 'animate', original);
  };
}

beforeEach(() => {
  document.querySelectorAll('.hist-row').forEach((node) => node.remove());
  document.querySelectorAll('.chg-pane, .view-switch').forEach((node) => node.remove());
  resetStore();
  vi.restoreAllMocks();
});

describe('提交入袋 · A 支（只提交）', () => {
  /*
   * v0.4.4：提交后**不再切视图**（原「工作区全干净才回历史」已推翻），所以「全干净」
   * 与「还有未暂存」的播报现在是同一条 —— 都带「可在「历史」里查看」，因为用户
   * 无论哪种情况都还站在变更页。
   *
   * 这条用例顺带钉住另一件事：变更视图里**没有** `.hist-row`，所以首行展开那段
   * 自然 no-op（下面两条折行用例是人为塞了一行，才演得起来）。
   */
  it('成功且工作区全干净：播报带「可在「历史」里查看」，视图仍留在变更页', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 入袋');

    fireEvent.click(submitButton());

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      const toasts = useAppStore.getState().toasts;
      const hit = toasts.find((toast) => toast.title.endsWith('个文件已提交到历史'));
      expect(hit, '缺少 A 支的播报').toBeDefined();
      // v0.4.4：全干净也不切视图 → 这句「可在「历史」里查看」是有用的，不能省
      expect(hit?.title).toMatch(/^\d+ 个文件已提交到历史$/);
      expect(hit?.sub).toBe('newcomm1'.slice(0, 7) + ' · 可在「历史」里查看');
      expect(useAppStore.getState().view).toBe('changes');
    });
  });

  it('成功但还有未暂存改动：同一条播报，视图同样不切', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true), change('src/b.ts', false)] });
    await openRepo();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 还有未暂存');
    fireEvent.click(submitButton());

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      const hit = useAppStore.getState().toasts.find((toast) => toast.title.includes('已提交到历史'));
      expect(hit, '缺少「到历史」那条播报').toBeDefined();
      expect(hit?.title).toMatch(/^\d+ 个文件已提交到历史$/);
      expect(hit?.sub).toContain('可在「历史」里查看');
      // 视图不切（v0.4.4），所以这句话对两种情况都有用
      expect(useAppStore.getState().view).toBe('changes');
    });
  });

  it('成功：不再额外弹 store 那条「已提交 N 个文件」（避免两条播报叠在一起）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 只留一条播报');
    fireEvent.click(submitButton());

    await waitFor(() => {
      expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
    });
    const titles = useAppStore.getState().toasts.map((toast) => toast.title);
    expect(titles.some((title) => title.startsWith('已提交 '))).toBe(false);
  });

  it('失败：按钮泛红后收回，且**不**播报「已提交到历史」', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    mock.failOnce('commit', 'GIT_FAILED', '提交被拒绝');
    await openRepo();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 会失败');
    fireEvent.click(submitButton());

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    // 失败那条 toast / 弹窗由既有链路负责，这里只钉「没有成功播报」
    await waitFor(() => {
      const titles = useAppStore.getState().toasts.map((toast) => toast.title);
      expect(titles.some((title) => title.includes('已提交到历史'))).toBe(false);
    });
    // 按钮状态类最终要收干净（不留 is-bad / is-done）
    await waitFor(() => {
      expect(submitButton().className).toBe('btn primary');
    });
  });
});

describe('提交入袋 · B 支（提交并推送）', () => {
  it('pushAfter 打开时不弹「已提交到历史」—— 推送链路自己会报结果', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)], ahead: 0 });
    await openRepo();
    useAppStore.setState({ pushAfter: true });
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 连推');
    fireEvent.click(submitButton());

    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    await waitFor(() => {
      const titles = useAppStore.getState().toasts.map((toast) => toast.title);
      expect(titles.some((title) => title.includes('已提交到历史'))).toBe(false);
      // store 那条（`quiet` 关掉的就是它）也不能冒出来
      expect(titles.some((title) => title.startsWith('已提交 '))).toBe(false);
    });
    // v0.4.4：提交一律不改视图 —— 「提交并推送」这一支也一样停在变更页
    expect(useAppStore.getState().view).toBe('changes');
  });
});

describe('提交入袋 · 降级与边界', () => {
  it('reduced-motion：不生成卡片层（`.commit-fx`），但结果照旧', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      render(<CommitBox />);
      await userEvent.type(messageBox(), 'feat: 关掉动效');
      fireEvent.click(submitButton());
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
      expect(document.querySelector('.commit-fx')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it('提交进行中再点一次不会重复提交（动效占着按钮时忽略第二次点击）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 连点');
    const button = submitButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(mock.count('commit')).toBe(1);
    });
    // 再等一拍，确认没有第二次
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.count('commit')).toBe(1);
  });
});

/*
 * 折行时不演（v0.3.17 · 计划第 26 条的收口）。
 *
 * 单行文案时只要右缘 ≤547px，「压进输入框右下角」这条路径就成立；文案在框里折成
 * 两行时输入框右缘会到 ~624px，卡片左缘的物理上限只有 572px —— 任何压入路径都会
 * 切到第二行。按 C14③「拿不到完整几何就不演」处理：折行就完全不建卡片层，
 * 但**结果一个字都不能少**（提交、toast、历史首行展开）。
 *
 * 这两条用例都必须装 WAAPI + 矩形桩，否则两条路径会一起降级、彼此分不出来。
 */
describe('提交入袋 · 文案折行时不演', () => {
  it('折行 → 不建卡片层，但提交只调一次、toast 照出、历史行照落定', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 一段一定会在输入框里折成两行的长文案');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      // 折行：滚动内容比可视区高（两行文案）
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 90 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 42 });
      const row = seedHistoryRow('newcomm1');

      fireEvent.click(submitButton());

      // 起手那一刻就没有卡片层（不是「演到一半撤掉」）
      expect(document.querySelector('.commit-fx')).toBeNull();

      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
      await waitFor(() => {
        const hit = useAppStore
          .getState()
          .toasts.find((toast) => toast.title.endsWith('个文件已提交到历史'));
        expect(hit, '折行降级也要有结果播报').toBeDefined();
      });
      await waitFor(() => {
        expect(row.className).toContain('is-new');
      });
      // 结果都到了，也没有迟到地补出一层卡片
      expect(document.querySelector('.commit-fx')).toBeNull();
      expect(mock.count('commit')).toBe(1);
    } finally {
      restore();
    }
  });

  it('不折行 → 动效照旧（建出 `.commit-fx`），降级判定不误伤正常路径', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 单行文案');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      // 单行：滚动内容不高于可视区 → `scrollHeight === clientHeight`
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 42 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 42 });

      fireEvent.click(submitButton());

      expect(document.querySelector('.commit-fx'), '不折行时必须照旧演').not.toBeNull();
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
    } finally {
      restore();
    }
  });

  /*
   * 下面四条走的是**离屏镜像**那条主路径（v0.3.17 收口第二刀）。
   *
   * 为什么必须补：提交框的输入框是固定高 —— `.detail` 下 76px（≈4 行）、窄窗 52px
   * （≈2 行）。`scrollHeight > clientHeight` 只在「撑出可视区」时成立，所以
   * 76px 档里**两行文案放得下、一点都不溢出**，旧口径（纯函数那条）会给「没折行」，
   * 动效照演、卡片照样切到第二行 —— 第 26 条那个上限等于没修。
   * 「76px 档两行」那条用例在只吃旧口径的实现下**必红**。
   */
  it('76px 档：文案两行但不溢出，靠镜像量出行数 → 照样不演（旧口径会演）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 这一段文案在 76px 的输入框里折成两行，但一点也不溢出');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      // 76px 档：两行文案放得下 → scrollHeight 与 clientHeight 相等，旧口径判「没折行」
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 76 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 76 });
      // 镜像：单字一行（18.75），整段两行（37.5）
      stubMirrorLayout((text) => (text.length <= 1 ? 18.75 : 37.5));
      const row = seedHistoryRow('newcomm1');

      fireEvent.click(submitButton());

      expect(document.querySelector('.commit-fx'), '76px 档的两行也要判成折行').toBeNull();
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
      await waitFor(() => {
        const hit = useAppStore
          .getState()
          .toasts.find((toast) => toast.title.endsWith('个文件已提交到历史'));
        expect(hit, '不演也要有结果播报').toBeDefined();
      });
      await waitFor(() => {
        expect(row.className).toContain('is-new');
      });
    } finally {
      restore();
    }
  });

  it('镜像量到一行（整段高度 = 单字高度）→ 动效照旧', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 一行就写完了');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 76 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 76 });
      stubMirrorLayout(() => 18.75);

      fireEvent.click(submitButton());

      expect(document.querySelector('.commit-fx'), '一行文案必须照旧演').not.toBeNull();
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
    } finally {
      restore();
    }
  });

  it('镜像量不出来（offsetHeight 为 0）→ 退回 scrollHeight / clientHeight 那套（溢出即折行）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 文案长到撑出可视区');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 90 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 42 });
      // 镜像量不到（字体没落地 / jsdom）：两边都是 0 → 一定要退回旧口径，而不是判成「没折行」
      stubMirrorLayout(() => 0);

      fireEvent.click(submitButton());

      expect(document.querySelector('.commit-fx')).toBeNull();
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
    } finally {
      restore();
    }
  });

  it('镜像量不出来且没溢出 → 照演（降级别把动效一起掐掉）', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    seedAnimationStage();
    render(<CommitBox />);
    await userEvent.type(messageBox(), 'feat: 一行');
    const restore = installWaapi();
    try {
      stubStageGeometry();
      Object.defineProperty(messageBox(), 'scrollHeight', { configurable: true, get: () => 76 });
      Object.defineProperty(messageBox(), 'clientHeight', { configurable: true, get: () => 76 });
      stubMirrorLayout(() => 0);

      fireEvent.click(submitButton());

      expect(document.querySelector('.commit-fx')).not.toBeNull();
      await waitFor(() => {
        expect(mock.count('commit')).toBe(1);
      });
    } finally {
      restore();
    }
  });
});

/*
 * 主按钮的两种禁用（v0.3.17 收口）：`.btn.primary[disabled]` 不再一刀切实心蓝。
 *
 * 「提交中…」（忙，几秒）要保住实色底 + 反白字；「暂存区为空 / 输入为空」（没条件）
 * 得是中性面片，否则纯蓝看着像一颗能点的主 CTA。分流靠 `is-busy` + `aria-busy`。
 */
describe('提交按钮 · 忙碌与空闲禁用的区分', () => {
  it('同一次提交里：空闲禁用不挂 is-busy，忙碌才挂 is-busy + aria-busy', async () => {
    mock = installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    render(<CommitBox />);

    // 1) 输入为空 → 禁用，但这是「没条件」，不是「在忙」
    const idle = submitButton();
    expect(idle.disabled).toBe(true);
    expect(idle.className).not.toContain('is-busy');
    expect(idle.hasAttribute('aria-busy')).toBe(false);

    // 2) 填好文案 → 可用（禁用态整段让位）
    await userEvent.type(messageBox(), 'feat: 忙不忙');
    expect(submitButton().disabled).toBe(false);
    expect(submitButton().className).not.toContain('is-busy');

    // 3) 提交进行中 → 文案变「提交中…」，挂 is-busy + aria-busy（此时要实色白字）
    act(() => {
      useAppStore.setState({ committing: true });
    });
    const busy = submitButton();
    expect(busy.disabled).toBe(true);
    expect(busy.textContent).toBe('提交中…');
    expect(busy.className).toContain('is-busy');
    expect(busy.getAttribute('aria-busy')).toBe('true');

    // 4) 结束后回到常态：类与属性一起撤掉（不留「一直在忙」的播报）
    act(() => {
      useAppStore.setState({ committing: false });
    });
    expect(submitButton().className).toBe('btn primary');
    expect(submitButton().hasAttribute('aria-busy')).toBe(false);
  });
});
