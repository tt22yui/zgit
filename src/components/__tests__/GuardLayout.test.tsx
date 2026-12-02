// @vitest-environment jsdom
/**
 * 守卫态外壳（窗口三键常驻 + 「没有仓库」只有一张脸）回归测试。
 *
 * 背景（端到端截图暴露过的缺陷）：
 * 1. **无边框窗口下守卫页没有标题栏**：`probing` / `gitMissing` / `repo === null` 三个分支
 *    只渲染守卫页，没有 `<Titlebar/>`，于是自绘三键（最小化 / 最大化 / 关闭）全都不在，
 *    用户只能 Alt+F4 —— 所以这里对**三种守卫态**逐一断言三键都渲染出来；
 * 2. **「没有仓库」曾经有两张脸**：`repo === null` 时靠「最近仓库是否为空」在首启页与
 *    `NotARepoScreen` 之间二选一，于是**关掉所有标签之后**会落回另一张排版，同一处境两张脸。
 *    现在只剩 `FirstRunScreen` 一张：三张动作卡常驻，出错时自己多挂一条行内提示 ——
 *    这里锁的就是「不管有没有最近仓库，都是这一页」。
 * 3. **错误文案不能自相矛盾**：`NOT_A_REPO` 的 title 与正文不能是同一句；
 *    `PATH_MISSING`（目录被删 / 改名）更不能被说成「不是 Git 仓库」。
 *
 * 说明：这里渲染的是**真实的 `<App/>`**（而不是单个屏幕组件），因为缺陷恰恰在
 * `App` 的分支组装上；`bootstrap` 被替换成 no-op，避免冷启动把 env 改掉。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const winMock = vi.hoisted(() => ({
  minimize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  isMaximized: vi.fn(async () => false),
  onResized: vi.fn(async () => () => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => winMock }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

import App from '../../App';
import { AppError } from '../../lib/err';
import { installMockGit } from '../../test/gitMock';
import type { RecentRepo } from '../../lib/types';
import { useAppStore, type AppStore } from '../../store';

/** 重置 store，并让 `bootstrap` 变成 no-op（真实冷启动会立刻改写 env / repo）。 */
function setState(patch: Partial<AppStore>): void {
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
    lastPickPath: null,
    repoLoading: false,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    theme: 'dark',
    recentRepos: [],
    bootstrap: async () => undefined,
  });
  useAppStore.setState(patch);
}

/**
 * 一条「最近打开过」的记录（v0.3.4）。
 *
 * 它已经**不影响**守卫页长什么样了：`repo === null` 只有 `FirstRunScreen` 一张脸，
 * 有没有最近仓库都一样（v0.3.4 收口）。留着它是因为下面几组用例要覆盖
 * 「关掉所有标签、但最近仓库列表非空」这一真实处境 —— 那正是以前会落回旧空态的那一态。
 */
const RECENT: RecentRepo = {
  path: 'D:/repo/my/alpha',
  name: 'alpha',
  exists: true,
  dirty: null,
  openedAt: '2026-11-10T09:00:00Z',
};

/** 三种自绘窗口控件（无边框窗口下唯一的最小化 / 最大化 / 关闭入口）。 */
function expectWindowControls(): void {
  expect(screen.getByLabelText('最小化')).toBeInTheDocument();
  expect(screen.getByLabelText('最大化')).toBeInTheDocument();
  expect(screen.getByLabelText('关闭')).toBeInTheDocument();
  // 三键必须在 A 区标题栏里（不是散落在页面某处）
  expect(document.querySelector('.titlebar [data-win-controls="1"]')).not.toBeNull();
}

beforeEach(() => {
  installMockGit({});
  winMock.isMaximized.mockImplementation(async () => false);
});

describe('守卫态 · 窗口三键必须常驻（无边框窗口没有系统标题栏）', () => {
  it('probing（启动探测中）也渲染标题栏与三键', () => {
    setState({ env: 'probing' });
    render(<App />);

    expect(screen.getByText('正在检测 Git…')).toBeInTheDocument();
    expectWindowControls();
  });

  it('gitMissing（R-1 未装 git）也渲染标题栏与三键', () => {
    setState({ env: 'gitMissing' });
    render(<App />);

    expect(screen.getByRole('button', { name: '重新检测' })).toBeInTheDocument();
    expectWindowControls();
  });

  /**
   * v0.3.9（计划第 9 条）：这一页以前是**死路** —— 「重新检测」只会再失败一次，
   * 「打开下载页」要求用户自己重装到默认位置。现在多一个出口：直接指一个 git.exe。
   */
  it('gitMissing 页有「设置 Git 路径…」，点了直接打开设置并落在 Git 分组', async () => {
    setState({ env: 'gitMissing' });
    render(<App />);

    const button = screen.getByRole('button', { name: '设置 Git 路径…' });
    button.click();

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toEqual({ kind: 'settings', section: 'git' });
    });
  });

  it('repo === null（没有仓库）也渲染标题栏与三键', () => {
    setState({ repo: null, repoError: null, recentRepos: [RECENT] });
    render(<App />);

    // 「没有仓库」只有一张脸：首启页（`FirstRunScreen`），它自己带 eyebrow
    expect(document.querySelector('.guard-body .first-run')).not.toBeNull();
    expect(screen.getByText('还没有打开仓库')).toBeInTheDocument();
    expectWindowControls();
  });

  it('守卫页外壳是 .app + .guard-body（标题栏占 44px，守卫页不再整屏 fixed 盖住它）', () => {
    setState({ repo: null });
    render(<App />);

    const app = document.querySelector('.app');
    expect(app).not.toBeNull();
    expect(app?.querySelector('.titlebar')).not.toBeNull();
    // 守卫页必须在 .guard-body 内（CSS 靠这个作用域把它从 fixed 收敛成绝对定位）
    expect(document.querySelector('.guard-body .git-missing')).not.toBeNull();
  });
});

describe('没有仓库 · 错误提示只在真的出错时出现', () => {
  /** H2 现在是固定的一句：「从哪个仓库开始？」。错误码的分档搬进了提示标题。 */
  function heading(): string {
    return screen.getByRole('heading', { level: 2 }).textContent ?? '';
  }

  /** 提示标题（按错误码分档的那一行）。 */
  function noticeTitle(): string {
    return document.querySelector('.first-run-err-t')?.textContent ?? '';
  }

  /** 提示正文。 */
  function noticeBody(): string {
    return document.querySelector('.first-run-err-d')?.textContent ?? '';
  }

  it('NOT_A_REPO：正文说明「没有 .git」并指向『新建仓库（git init）』', () => {
    setState({
      repo: null,
      repoError: new AppError('NOT_A_REPO', '这个文件夹不是 Git 仓库'),
      lastPickPath: 'D:/tmp/empty-folder',
    });
    render(<App />);

    // 标题不再随错误码变，否则同一张页面会有四种标题、四种排版高度
    expect(heading()).toBe('从哪个仓库开始？');

    const notice = document.querySelector('.inline-notice');
    expect(notice).not.toBeNull();
    expect(noticeTitle()).toBe('这个文件夹不是 Git 仓库');
    expect(noticeBody()).toContain('没有 .git');
    // v0.1.5：不再引导「在此处初始化仓库」（那颗按钮已删），指向「新建仓库」入口
    expect(noticeBody()).toContain('新建仓库（git init）');
    expect(notice?.textContent).not.toContain('在此处初始化');
    // 核心回归：正文不能是标题的复读
    expect(noticeBody()).not.toBe(noticeTitle());
  });

  it('PATH_MISSING：正文仍走 errorText，不被 NOT_A_REPO 的文案串味', () => {
    setState({
      repo: null,
      repoError: new AppError('PATH_MISSING', '路径不存在或无法读取'),
    });
    render(<App />);

    expect(noticeBody()).toBe('路径不存在或无法读取');
    // 提示整块（标题 + 正文）都不能谎称「不是 Git 仓库」：
    // 目录只是被删 / 改名了，说成「不是仓库」会让用户以为文件夹选错了
    expect(document.querySelector('.inline-notice')?.textContent).not.toContain('不是 Git 仓库');
  });

  it('PATH_MISSING：提示标题分档成「仓库路径不存在」', () => {
    setState({
      repo: null,
      repoError: new AppError('PATH_MISSING', '路径不存在或无法读取'),
    });
    render(<App />);

    expect(noticeTitle()).toBe('仓库路径不存在');
  });

  it('其它「打不开」类错误（GIT_FAILED）落在「无法打开这个仓库」这一档', () => {
    setState({
      repo: null,
      repoError: new AppError('GIT_FAILED', 'git 命令执行失败'),
    });
    render(<App />);

    expect(noticeTitle()).toBe('无法打开这个仓库');
    // 这一档没有专用文案，正文就是 errorText 给的那句
    expect(noticeBody()).toBe('git 命令执行失败');
  });

  it('后端 message 恰好等于分档标题时，正文兜一句别的（构造上的不变量）', () => {
    /*
     * QA 实测反例：`GIT_FAILED` + message「无法打开这个仓库」—— 这一档的正文是后端自由
     * 文本，和标题一字不差就成了复读。不变量现在由 `notice` 的构造保证，
     * 而不是靠三个分档标题碰巧不等于用户能看到的任何 message。
     */
    setState({
      repo: null,
      repoError: new AppError('GIT_FAILED', '无法打开这个仓库'),
    });
    render(<App />);

    expect(noticeTitle()).toBe('无法打开这个仓库');
    expect(noticeBody()).not.toBe(noticeTitle());
    expect(noticeBody().length).toBeGreaterThan(0);
    // 正文容器带 `.in-main`（flex 子项 `min-width: 0`），长路径才会换行而不是溢出
    expect(document.querySelector('.inline-notice .in-main .first-run-err-t')).not.toBeNull();
  });

  it('error === null（用过但当前没开仓库）不渲染任何提示，H2 仍是起始页那句', () => {
    setState({ repo: null, repoError: null, recentRepos: [RECENT] });
    render(<App />);

    expect(heading()).toBe('从哪个仓库开始？');
    expect(document.querySelector('.inline-notice')).toBeNull();
    // 没报错时页面只有一套内容：三张动作卡
    expect(document.querySelectorAll('.first-run-card')).toHaveLength(3);
  });
});

describe('守卫态 · 加载与起始页的分工', () => {
  it('repo 为空但正在打开仓库 → 显示加载动画，而不是「还没有打开仓库」起始页', () => {
    setState({ repo: null, repoError: null, repoLoading: true });
    render(<App />);

    // LoadingScreen 带 role=status（读屏软件会播报「正在打开仓库…」）
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText('正在打开仓库…')).toBeInTheDocument();
    expect(screen.queryByText('还没有打开仓库')).toBeNull();
  });

  it('已有标签但数据片还没到（repoLoading 被 StrictMode 复位）→ 仍然是加载动画', () => {
    // 真实触发路径：StrictMode 下 bootstrap 跑两遍，第二遍把 repoLoading 复位，
    // 但第一遍的 open_repo 还在路上。此时只能靠「有标签 + 没有 repo」判出来。
    setState({ repo: null, repoError: null, repoLoading: false, openTabs: ['D:/repo/my/beta'] });
    render(<App />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText('还没有打开仓库')).toBeNull();
  });

  it('repo 为空且不在加载（有最近仓库）→ 同样是「没有仓库」首启页', () => {
    // 核心行为（v0.3.4 收口）：最近仓库列表非空**不再**把界面切到另一张空态。
    // 关掉所有标签的人手上没有仓库，需要的还是那三件事。
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [RECENT] });
    render(<App />);

    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('.guard-body .first-run')).not.toBeNull();
    expect(screen.getByText('还没有打开仓库')).toBeInTheDocument();
  });
});

describe('「没有仓库」页（首启 / 关掉所有标签都是这一张）', () => {
  /** git 已探测成功（首次页要显示版本与 exe 路径）。 */
  const GIT = {
    found: true,
    version: 'git version 2.43.0.windows.1',
    exePath: 'C:/Program Files/Git/cmd/git.exe',
  };

  it('没有任何最近仓库 → 「没有仓库」页（三张动作卡 + 信任说明）', () => {
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [], git: GIT });
    render(<App />);

    expect(screen.getByText('从哪个仓库开始？')).toBeInTheDocument();
    expect(screen.getByText('还没有打开仓库')).toBeInTheDocument();
    // 首次使用说「首次使用」是诚实的，但这一页已经不分首启/非首启了 —— eyebrow 改成
    // 「还没有打开仓库」，因为关掉所有标签之后看到的也是它
    expect(screen.queryByText('首次使用 · 还没有仓库')).toBeNull();
  });

  it('三个动作（克隆 / 打开 / 新建）与标题栏 `+` 菜单同一套，顺序也一致', () => {
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [], git: GIT });
    render(<App />);

    const cards = [...document.querySelectorAll('.first-run-card')];
    expect(cards).toHaveLength(3);
    expect(cards[0]?.textContent).toContain('克隆仓库…');
    expect(cards[1]?.textContent).toContain('打开仓库文件夹…');
    expect(cards[2]?.textContent).toContain('新建仓库（git init）…');
    // 第一次用的人手上通常已经有仓库 → 「打开」是主操作
    expect(cards[1]?.className).toContain('is-primary');
  });

  it('信任说明 + git 版本与路径都摆出来（证明读的是本机 git）', () => {
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [], git: GIT });
    render(<App />);

    expect(document.querySelector('.first-run-d')?.textContent).toContain('没有账号');
    expect(document.querySelector('.first-run-d')?.textContent).toContain('没有云端索引');
    const meta = document.querySelector('.first-run-meta');
    expect(meta?.textContent).toContain('git 2.43.0 已就绪');
    expect(meta?.textContent).toContain('C:/Program Files/Git/cmd/git.exe');
  });

  it('有最近仓库同样出现这一页（判据只看「有没有仓库」，不看最近列表）', () => {
    // 这是本次收口的核心行为：关掉所有标签之后 `recentRepos` 仍然是非空的，
    // 以前这一态会落到另一张空态，于是同一个处境有两张脸。
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [RECENT], git: GIT });
    render(<App />);

    expect(screen.getByText('从哪个仓库开始？')).toBeInTheDocument();
    expect(document.querySelector('.guard-body .first-run')).not.toBeNull();
    expect(document.querySelectorAll('.first-run-card')).toHaveLength(3);
  });

  it('这一页同样在标题栏之下（三键可用，不被整屏盖住）', () => {
    setState({ repo: null, repoError: null, repoLoading: false, recentRepos: [], git: GIT });
    render(<App />);

    expect(document.querySelector('.guard-body .first-run')).not.toBeNull();
    expectWindowControls();
  });
});

describe('守卫态 · 标题栏仓库下拉（顺手补上的入口）', () => {
  it('点标签条 + 按钮能出现「新建仓库（git init）…」与「打开仓库文件夹…」', async () => {
    setState({ repo: null, repoError: null });
    render(<App />);

    const switchButton = screen.getByLabelText('打开其他仓库');
    await userEvent.click(switchButton);

    // 三个动作：守卫页正文里也有一模一样的按钮，所以断言必须收窄到 .menu 内
    const menu = await waitFor(() => {
      const node = document.querySelector('.menu');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(menu.textContent).toContain('克隆仓库…');
    expect(menu.textContent).toContain('打开仓库文件夹…');
    expect(menu.textContent).toContain('新建仓库（git init）…');
    // 精简后不该再出现「最近仓库 / 刷新」（切仓库靠标签条、刷新靠 F5）
    expect(menu.textContent).not.toContain('刷新（F5）');
    expect(menu.querySelector('.dot')).toBeNull();
  });
});
