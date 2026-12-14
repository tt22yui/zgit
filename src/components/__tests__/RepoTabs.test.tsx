// @vitest-environment jsdom
/**
 * A 区仓库标签条（v0.3 A-01 / A-02 / A-06 + v0.9 T-01/T-02/T-03）。
 *
 * 覆盖：
 * - 两区结构：固定区（`.rt-fixed`）不含滚动容器，其余在 `.rt-scroll`（含 `+`）；
 * - 顺序 = `visualOrder`：固定（pin 升序）→ 未分组 → 各分组；
 * - 名称优先别名、tooltip 带完整路径；分组色条只在非固定标签上；
 * - `×` 的渲染规则（v0.3.18：非固定恒显，含只剩 1 张时）与右键不改激活标签；
 * - 右键菜单打开后，弹窗关掉要把焦点还给触发标签。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { RepoTabs } from '../RepoTabs';
import { ModalHost } from '../Modal';
import { TooltipLayer } from '../Tooltip';
import { useAppStore } from '../../store';
import { EMPTY_BRANCHES, defaultUi, type TabMeta, type TabSnapshot } from '../../lib/tabs';
import type { RepoSnapshot } from '../../lib/types';

function repoOf(path: string, name: string): RepoSnapshot {
  return {
    path,
    name,
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: false,
    remotes: [],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function meta(name: string, extra: Partial<TabMeta> = {}): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: true,
    loading: false,
    alias: null,
    group: null,
    pin: null,
    ...extra,
  };
}

/** 非激活标签的最小数据片：这里只关心 `data.repo.ahead`（未推送提交数）。 */
function snapshotOf(path: string, name: string, ahead: number): TabSnapshot {
  const tabMeta = meta(name);
  return {
    ui: defaultUi({ pushAfter: false }),
    meta: tabMeta,
    data: {
      repo: { ...repoOf(path, name), ahead },
      branches: EMPTY_BRANCHES,
      log: [],
      hasMore: false,
      status: null,
      stashList: [],
      remoteTags: null,
      commitDetail: null,
      stashDetail: null,
      lastRefreshAt: 0,
      remoteTagsAt: 0,
    },
  };
}

/**
 * store 里**真实**的 `setOverlay`。
 *
 * 大部分用例把它换成 spy（只断言「点了什么」），但「弹窗关掉后焦点回到标签」这条
 * 必须让弹窗真的挂上，所以要在用例里换回真实实现 —— 换不回就等于弹窗永远不出现。
 */
const realSetOverlay = useAppStore.getState().setOverlay;

const A = 'D:/a';
const B = 'D:/b';
const C = 'D:/c';

describe('RepoTabs', () => {
  const switchTab = vi.fn();
  const closeTab = vi.fn();
  const setOverlay = vi.fn();

  beforeEach(() => {
    switchTab.mockClear();
    closeTab.mockClear();
    setOverlay.mockClear();
    useAppStore.setState({
      openTabs: [A, B],
      activeTab: A,
      repo: repoOf(A, 'repo-a'),
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
      tabMeta: {
        [A]: meta('repo-a'),
        [B]: meta('repo-b', { dirty: true, changeCount: 3 }),
      },
      groups: [],
      perRepo: {},
      overlay: null,
      busy: null,
      // 只测展示与手势，动作换成 spy（真实动作在 store.tabs.test 里覆盖）
      switchTab,
      closeTab,
      setOverlay,
    });
  });

  it('标签数 ≥ 2 时每张都有 ×，激活标签带 is-on；不再有状态圆点', () => {
    const { container } = render(<RepoTabs />);
    expect(container.querySelectorAll('.rt')).toHaveLength(2);
    expect(container.querySelectorAll('.rt-x')).toHaveLength(2);
    const active = container.querySelector('.rt.is-on');
    expect(active?.getAttribute('data-tab')).toBe('D:/a');
    /*
     * 标签左边那颗 7px 圆点已去掉（clean/dirty/pending 三态）。它不是没用，而是
     * 「7px 的三种颜色」在一排标签里几乎读不出来，反而占着最贵的一段横向空间 ——
     * 脏净状态改由窗口内的变更面板承担。这里钉住「没有回头再加一颗」。
     */
    expect(container.querySelectorAll('.rt-dot')).toHaveLength(0);
  });

  /*
   * 载入态用整块填充（`.rt-veil`）而不是转圈（v0.3.3）。
   *
   * 这条只钉**结构**：填充层挂在正在载入的那张标签里，而且只挂那一张。
   * 观感（浓度 / 前沿亮线 / 循环缓动）在 CSS 里，jsdom 不做布局，靠截图看。
   */
  it('载入中的标签铺一层填充，其余标签没有，旧转圈不许回来', () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b', { loaded: false, loading: true }) },
    });
    const { container } = render(<RepoTabs />);
    expect(container.querySelectorAll('.rt-veil')).toHaveLength(1);
    const loading = container.querySelector('[data-tab="D:/b"]');
    expect(loading?.className).toContain('is-loading');
    expect(loading?.querySelector('.rt-veil')).not.toBeNull();
    expect(container.querySelector('.rt-loading')).toBeNull();
  });

  it('只剩 1 张标签时**仍然**有 ×（v0.3.18：× 是唯一的关闭入口）', () => {
    useAppStore.setState({ openTabs: [A] });
    const { container } = render(<RepoTabs />);
    expect(container.querySelectorAll('.rt')).toHaveLength(1);
    // 旧规则「只剩 1 张就不画 ×」会让用户再也关不掉最后一个仓库（右键的「关闭」已删）
    expect(container.querySelector('.rt-x')).not.toBeNull();
  });

  it('固定标签无 ×（无论几张）', () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a', { pin: 1 }), [B]: meta('repo-b') },
    });
    const { container } = render(<RepoTabs />);
    expect(container.querySelector('[data-tab="D:/a"] .rt-x')).toBeNull();
    // 固定的是 a，非固定的 b 仍有 ×
    expect(container.querySelector('[data-tab="D:/b"] .rt-x')).not.toBeNull();
    expect(container.querySelector('[data-tab="D:/a"] .rt-pin')).not.toBeNull();
  });

  it('点标签切换，点 × 关闭（stopPropagation，不触发切换）', async () => {
    const { container } = render(<RepoTabs />);
    await userEvent.click(screen.getByText('repo-b'));
    expect(switchTab).toHaveBeenCalledWith('D:/b');

    const closeBtn = container.querySelector('[data-tab="D:/b"] .rt-x') as HTMLElement;
    await userEvent.click(closeBtn);
    expect(closeTab).toHaveBeenCalledWith('D:/b');
    expect(switchTab).toHaveBeenCalledTimes(1);
  });

  it('末尾 + 打开仓库菜单', async () => {
    render(<RepoTabs />);
    await userEvent.click(screen.getByLabelText('打开其他仓库'));
    expect(setOverlay).toHaveBeenCalledWith('repoMenu');
  });

  /* ==================== v0.9 · 两区结构与视觉顺序 ==================== */

  it('固定区独立且不含滚动容器；其余标签与 + 都在滚动区', () => {
    useAppStore.setState({
      openTabs: [A, B, C],
      activeTab: A,
      tabMeta: {
        [A]: meta('repo-a'),
        [B]: meta('repo-b', { pin: 2 }),
        [C]: meta('repo-c', { pin: 1 }),
      },
      groups: [],
    });
    const { container } = render(<RepoTabs />);

    const fixedBox = container.querySelector('.rt-fixed');
    const scrollBox = container.querySelector('.rt-scroll');
    expect(fixedBox).not.toBeNull();
    expect(scrollBox).not.toBeNull();

    // 固定区按 pin 升序：c(1) → b(2)；未分组的 a 在滚动区
    expect(
      Array.from(fixedBox?.querySelectorAll('.rt') ?? []).map((el) => el.getAttribute('data-tab')),
    ).toEqual([C, B]);
    expect(
      Array.from(scrollBox?.querySelectorAll('.rt') ?? []).map((el) => el.getAttribute('data-tab')),
    ).toEqual([A]);
    // `+` 在**两区之外**：位置恒定，不会跟着标签滚走（T-02②）
    expect(scrollBox?.querySelector('.rt-add')).toBeNull();
    expect(container.querySelector('.repotabs > .rt-add')).not.toBeNull();
    // 固定区里没有滚动容器
    expect(fixedBox?.querySelector('.rt-scroll')).toBeNull();
  });

  it('顺序 = visualOrder：固定 → 未分组 → 各分组（组按创建序）', () => {
    useAppStore.setState({
      openTabs: [A, B, C],
      activeTab: A,
      // a 在「后端」、b 在「前端」、c 未分组并固定
      tabMeta: {
        [A]: meta('repo-a', { group: '后端' }),
        [B]: meta('repo-b', { group: '前端' }),
        [C]: meta('repo-c', { pin: 1 }),
      },
      groups: ['前端', '后端'],
    });
    const { container } = render(<RepoTabs />);
    const order = Array.from(container.querySelectorAll('.rt')).map((el) =>
      el.getAttribute('data-tab'),
    );
    // 固定 c → 未分组（无）→ 前端 b → 后端 a
    expect(order).toEqual([C, B, A]);
  });

  it('固定标签脱离分组区：不进连块，但 group 归属仍保留（data-group）', () => {
    useAppStore.setState({
      openTabs: [A],
      activeTab: A,
      tabMeta: { [A]: meta('repo-a', { group: '前端', pin: 1 }) },
      groups: ['前端'],
    });
    const { container } = render(<RepoTabs />);
    const tab = container.querySelector(`[data-tab="${A}"]`);
    // zone = fixed → 没有 data-color，也不会被包进 .rt-grp（不参与分组连块）
    expect(tab?.getAttribute('data-zone')).toBe('fixed');
    expect(tab?.getAttribute('data-color')).toBeNull();
    // 但分组归属没有丢（T03 的 tabMeta.group 仍在，取消固定后会回到该组）
    expect(useAppStore.getState().tabMeta[A]?.group).toBe('前端');
  });

  it('分组标签的色号来自 zoneOf（groups 下标 % 6），且被包进 .rt-grp', () => {
    useAppStore.setState({
      openTabs: [A],
      activeTab: A,
      tabMeta: { [A]: meta('repo-a', { group: '文档' }) },
      groups: ['前端', '后端', '文档'],
    });
    const { container } = render(<RepoTabs />);
    const tab = container.querySelector(`[data-tab="${A}"]`);
    expect(tab?.getAttribute('data-zone')).toBe('group');
    expect(tab?.getAttribute('data-color')).toBe('2');
    expect(tab?.getAttribute('data-group')).toBe('文档');
    // 连块容器带同一个色号（`--gc` 由此传下去），标签仍在 `.rt-scroll` 里
    const grp = tab?.closest('.rt-grp');
    expect(grp?.getAttribute('data-group')).toBe('文档');
    expect(grp?.getAttribute('style')).toContain('--gc');
  });

  /* ==================== v0.9 · 别名展示 ==================== */

  it('有别名时显示别名，tooltip 是「别名 + 完整路径」', async () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a', { alias: 'payment-api' }), [B]: meta('repo-b') },
    });
    /*
     * v0.5：`title` 换成自绘三段式气泡 —— 主行是标签上那个名字（一眼看出是哪个仓库），
     * 完整路径退到说明行（塞进主行会把 280px 的气泡撑成两行）。
     */
    const { container } = render(
      <>
        <RepoTabs />
        <TooltipLayer />
      </>,
    );
    const tab = container.querySelector(`[data-tab="${A}"]`) as HTMLElement;
    expect(tab.querySelector('.rt-name')?.textContent).toBe('payment-api');
    expect(tab.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(tab);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('payment-api');
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('D:/a');
    });
    // 无别名时主行就是仓库名（信息量不低于现状：路径仍在说明行）
    const other = container.querySelector(`[data-tab="${B}"]`) as HTMLElement;
    fireEvent.mouseOver(other);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('repo-b');
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent('D:/b');
    });
  });

  it('tooltip 追加未提交文件 / 未推送提交的个数（激活与非激活标签都算）', async () => {
    useAppStore.setState({
      openTabs: [A, B],
      activeTab: A,
      repo: { ...repoOf(A, 'repo-a'), ahead: 2 },
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
      tabMeta: {
        [A]: meta('repo-a', { dirty: true, changeCount: 2 }),
        [B]: meta('repo-b', { dirty: true, changeCount: 3 }),
      },
      // 非激活标签的 ahead 存在自己的数据片里
      perRepo: { [B]: snapshotOf(B, 'repo-b', 1) },
    });
    const { container } = render(
      <>
        <RepoTabs />
        <TooltipLayer />
      </>,
    );

    fireEvent.mouseOver(container.querySelector(`[data-tab="${A}"]`) as HTMLElement);
    await waitFor(() => {
      const desc = screen.getByRole('tooltip').querySelector('.ti-d');
      expect(desc).toHaveTextContent('2 个未提交文件');
      expect(desc).toHaveTextContent('2 个未推送提交');
    });

    fireEvent.mouseOver(container.querySelector(`[data-tab="${B}"]`) as HTMLElement);
    await waitFor(() => {
      const desc = screen.getByRole('tooltip').querySelector('.ti-d');
      expect(desc).toHaveTextContent('3 个未提交文件');
      expect(desc).toHaveTextContent('1 个未推送提交');
    });
  });

  it('干净且已推送的标签：tooltip 只有路径，不出现个数行', async () => {
    useAppStore.setState({
      activeTab: A,
      repo: { ...repoOf(A, 'repo-a'), ahead: 0 },
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b') },
      perRepo: {},
    });
    const { container } = render(
      <>
        <RepoTabs />
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(container.querySelector(`[data-tab="${A}"]`) as HTMLElement);
    await waitFor(() => {
      const desc = screen.getByRole('tooltip').querySelector('.ti-d');
      expect(desc).toHaveTextContent('D:/a');
      expect(desc?.textContent).toBe('D:/a');
    });
  });

  it('未加载标签的 tooltip 追加说明，且仍是 is-pending', async () => {
    useAppStore.setState({
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b', { loaded: false }) },
    });
    const { container } = render(
      <>
        <RepoTabs />
        <TooltipLayer />
      </>,
    );
    const tab = container.querySelector(`[data-tab="${B}"]`) as HTMLElement;
    expect(tab.className).toContain('is-pending');
    expect(tab.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(tab);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent(
        'D:/b（未加载，点击打开）',
      );
    });
    expect(tab.getAttribute('data-loaded')).toBe('0');
  });

  /* ==================== v0.9 · 右键 ==================== */

  it('右键打开菜单，但**不切换**激活标签、不触发加载', () => {
    render(<RepoTabs />);
    const tabB = document.querySelector(`[data-tab="${B}"]`) as HTMLElement;
    fireEvent.contextMenu(tabB, { clientX: 40, clientY: 60 });

    // 注意：子菜单容器也是 `role="menu"`，所以按类名定位顶层菜单
    expect(document.querySelector('.menu-tabctx')).not.toBeNull();
    expect(switchTab).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeTab).toBe(A);
    // v0.3.18：菜单里只剩「放哪 / 是谁」两组，关闭族四项（含「关闭」）已经删掉
    expect(screen.getByRole('button', { name: '设置别名…' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
  });

  it('只剩 1 张标签时靠标签上的 × 关闭（菜单里没有「关闭」了）', () => {
    useAppStore.setState({ openTabs: [A], tabMeta: { [A]: meta('repo-a') } });
    const { container } = render(<RepoTabs />);
    const closeBtn = container.querySelector(`[data-tab="${A}"] .rt-x`) as HTMLElement;
    expect(closeBtn).not.toBeNull();

    fireEvent.contextMenu(container.querySelector(`[data-tab="${A}"]`) as HTMLElement);
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();

    fireEvent.click(closeBtn);
    expect(closeTab).toHaveBeenCalledWith(A);
  });

  it('弹窗（设置别名）关掉后焦点回到触发的那张标签', async () => {
    useAppStore.setState({ setOverlay: realSetOverlay, overlay: null });
    render(
      <>
        <RepoTabs />
        <ModalHost />
      </>,
    );
    const tabA = document.querySelector(`[data-tab="${A}"]`) as HTMLElement;
    fireEvent.contextMenu(tabA, { clientX: 10, clientY: 10 });
    await userEvent.click(screen.getByRole('button', { name: '设置别名…' }));

    // 弹窗开着：输入框拿到焦点
    const input = document.querySelector('.modal-b input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    await userEvent.keyboard('{Escape}');

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    expect(document.activeElement).toBe(tabA);
  });
});

/* ==================== v0.3.3 · 溢出后的横向滚动（A-06：无可见滚动条） ==================== */

describe('RepoTabs · 横向溢出滚动', () => {
  /** jsdom 没有布局：手动把滚动区的 scrollWidth / clientWidth 伪造成「溢出」。 */
  function fakeWidth(el: HTMLElement, scrollWidth: number, clientWidth: number): void {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  }

  beforeEach(() => {
    useAppStore.setState({
      openTabs: [A, B, C],
      activeTab: A,
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b'), [C]: meta('repo-c') },
      groups: [],
    });
  });

  it('溢出时竖向滚轮映射成横向滚动（Windows 鼠标只有竖轮）', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeWidth(strip, 600, 200);
    strip.scrollLeft = 0;

    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(strip.scrollLeft).toBe(120);
  });

  it('没有溢出时不劫持滚轮', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeWidth(strip, 200, 200);
    strip.scrollLeft = 0;

    fireEvent.wheel(strip, { deltaY: 120, deltaX: 0 });
    expect(strip.scrollLeft).toBe(0);
  });

  it('触控板横向手势（带 deltaX）不重复处理', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeWidth(strip, 600, 200);
    strip.scrollLeft = 0;

    fireEvent.wheel(strip, { deltaX: 60, deltaY: 0 });
    expect(strip.scrollLeft).toBe(0);
  });
});

/* ==================== v1.2.10 · 溢出渐隐（方案 C 动态双侧） ==================== */

describe('RepoTabs · 溢出渐隐的两侧 class', () => {
  function fakeMetrics(el: HTMLElement, scrollWidth: number, clientWidth: number): void {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  }

  beforeEach(() => {
    useAppStore.setState({
      openTabs: [A, B, C],
      activeTab: A,
      tabMeta: { [A]: meta('repo-a'), [B]: meta('repo-b'), [C]: meta('repo-c') },
      groups: [],
    });
  });

  it('停在最左：只有右侧还有被藏住的标签 → 只挂 can-right', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeMetrics(strip, 600, 200);
    strip.scrollLeft = 0;

    fireEvent.scroll(strip);

    expect(strip.classList.contains('can-left')).toBe(false);
    expect(strip.classList.contains('can-right')).toBe(true);
  });

  it('滚到中段：两侧都有被藏住的标签 → can-left / can-right 同时挂上', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeMetrics(strip, 600, 200);
    strip.scrollLeft = 150;

    fireEvent.scroll(strip);

    expect(strip.classList.contains('can-left')).toBe(true);
    expect(strip.classList.contains('can-right')).toBe(true);
  });

  it('滚到最右：右侧到头恢复清晰，只剩左侧渐隐', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeMetrics(strip, 600, 200);
    strip.scrollLeft = 400; // scrollWidth - clientWidth = 400

    fireEvent.scroll(strip);

    expect(strip.classList.contains('can-left')).toBe(true);
    expect(strip.classList.contains('can-right')).toBe(false);
  });

  it('没有溢出（或窗口变宽把内容放下）→ 两侧都不渐隐', () => {
    const { container } = render(<RepoTabs />);
    const strip = container.querySelector('.rt-scroll') as HTMLElement;
    fakeMetrics(strip, 200, 200);
    strip.scrollLeft = 0;

    fireEvent(window, new Event('resize'));

    expect(strip.classList.contains('can-left')).toBe(false);
    expect(strip.classList.contains('can-right')).toBe(false);
  });
});
