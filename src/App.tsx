/**
 * 主窗口 A~F 六区接线。
 *
 * 区域划分（架构 §A8.2）：
 *   A `header.titlebar`（含仓库标签条） / B `div.toolbar` / C `aside.sidebar` /
 *   D `section.panel` / E `aside.detail` / F `footer.statusbar`
 *
 * 守卫态优先：R-1（未装 git）> 「没有仓库」页 > 正常界面。
 *
 * **守卫态也必须带 A 区标题栏**：窗口是 `decorations: false`（无系统标题栏），
 * 标题栏里的自绘三键是唯一的最小化 / 最大化 / 关闭入口。
 *
 * v0.3.4：冷启动的「探测 / 读仓库」不再各画一张转圈卡片，统一由 `SplashScreen`
 * 盖住标题栏以下的整块区域。它走**覆盖层**而不是条件渲染 —— 交接时界面已经在下面挂好，
 * 启动层 160ms 淡出（`useSplashGate`），不是「先卸载再挂载」的硬切。
 */
import { useEffect, useRef, type CSSProperties, type ReactElement, type ReactNode } from 'react';

import { ChangeList } from './components/ChangeList';
import { ConflictView } from './components/ConflictView';
import { DetailPanel } from './components/DetailPanel';
import { FloatDiff } from './components/FloatDiff';
import { FirstRunScreen, GitMissingScreen } from './components/Guard';
import { HistoryList } from './components/HistoryList';
import { ModalHost } from './components/Modal';
import { PanelHead } from './components/PanelHead';
import { RegionLayer } from './components/RegionLayer';
import { Sidebar } from './components/Sidebar';
import { SplashScreen, useSplashGate } from './components/Splash';
import { StatusBar } from './components/StatusBar';
import { Titlebar } from './components/Titlebar';
import { ToastHost } from './components/Toast';
import { Toolbar } from './components/Toolbar';
import { TooltipLayer } from './components/Tooltip';
import { useCrossWindowPrefs } from './hooks/useCrossWindowPrefs';
import { useFocusRefresh } from './hooks/useFocusRefresh';
import { usePaneResize } from './hooks/usePaneResize';
import { useShortcuts } from './hooks/useShortcuts';
import { useWindowDrag } from './hooks/useWindowDrag';
import { useWindowMaxAttr } from './hooks/useWindowMaxAttr';
import { useSystemTheme } from './hooks/useSystemTheme';
import { useTabSwitchAnim } from './hooks/useTabSwitchAnim';
import { useUpdateProgress } from './hooks/useUpdateProgress';
import { useGitProgress } from './hooks/useGitProgress';
import { useTaskbarProgress } from './hooks/useTaskbarProgress';
import { baseName } from './lib/paths';
import { revealWindow } from './lib/window';
import { attachSessionPersistence, useAppStore, type OnboardTask } from './store';

export default function App(): ReactElement {
  /*
   * 空白处拖动窗口（v0.2.0）：挂在 `.app` 上而不是每个面板各挂一次 ——
   * 冒泡到根就够，判定规则收敛在 `useWindowDrag` 一处，不会漏面板。
   */
  const windowDrag = useWindowDrag();
  /**
   * 左右两块面板的拖动改宽（v0.4.0）。
   *
   * 宽度以 CSS 变量的形式写在 `.body` 上（`--side-w` / `--detail-w`）：
   * 面板自己的 `width` / `flex-basis` 在样式表里读这两个变量，没内联就落到
   * 出厂值 + 窄屏断点 —— 于是「拖宽」与「响应式」只有一处真相，不会互相覆盖。
   */
  const paneResize = usePaneResize();
  // 最大化 → `data-window-max="1"` → 外壳去掉圆角（透明窗口最大化时四角否则会漏桌面）
  useWindowMaxAttr();
  const env = useAppStore((state) => state.env);
  const repo = useAppStore((state) => state.repo);
  const repoLoading = useAppStore((state) => state.repoLoading);
  // 有标签但还没有数据片 = 正在加载那个标签（见下面 `booting` 的注释）
  const openTabCount = useAppStore((state) => state.openTabs.length);
  const activeTab = useAppStore((state) => state.activeTab);
  /**
   * 切标签时 `.body` 的淡入 + 微缩放（v0.4.0，原型 C 版）。
   *
   * 挂在 `.body` 上而不是标签条：切的是「这个仓库的内容」，标签条与状态栏是外壳。
   * 具体为什么用 WAAPI、为什么首帧不演，见 `hooks/useTabSwitchAnim.ts` 顶部。
   */
  const bodyRef = useRef<HTMLElement | null>(null);
  useTabSwitchAnim(bodyRef, activeTab);
  const repoError = useAppStore((state) => state.repoError);
  const view = useAppStore((state) => state.view);
  const sessionRestored = useAppStore((state) => state.sessionRestored);
  const bootstrap = useAppStore((state) => state.bootstrap);
  const onboard = useAppStore((state) => state.onboard);
  /*
   * 克隆的实时进度（`git:progress` 的 `kind === "clone"` 那条）。
   *
   * 只认 kind，不比 path：克隆时目标仓库还没建出来，事件里的 path 是父目录。
   * 其它 kind 的残留 tick 一律不传 —— 等待层的 `stage` 也会再挡一层。
   */
  const progress = useAppStore((state) => state.progress);
  const cloneProgress = progress !== null && progress.kind === 'clone' ? progress : null;

  // 冷启动：读 localStorage 偏好 → 探测 git（R-1）→ 最近仓库 → 打开第一个（建第一个标签）
  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  /*
   * 首帧提交后**立刻**显示窗口（v0.1.8）。
   *
   * 窗口在 tauri.conf.json 里是 `visible: false`，原来只靠 `main.tsx` 末尾的
   * `revealWindow()` 显示 —— 那条路径的双 rAF 在**隐藏窗口里根本不会触发**
   * （WebView2 不给未显示的窗口跑渲染循环），所以每次启动实际都在等兜底的
   * 400ms 定时器。实测「进程启动 → 窗口可见」稳定在 780ms，其中 400ms 是纯等待。
   *
   * 放在这里是因为：effect 跑的时候 React 已经把这棵树提交到 DOM，
   * show 之后浏览器才绘制 —— 第一帧就是完整界面，不会闪空窗。
   * `main.tsx` 里那条 400ms 保留作兜底（渲染异常时窗口至少还会出现）。
   */
  useEffect(() => {
    revealWindow(0);
  }, []);

  // 标签会话持久化：`openTabs` / `activeTab` 变化后 debounce 落盘（关窗时 flush）
  useEffect(() => attachSessionPersistence(), []);

  // 全局快捷键（`/` `↑↓` `Ctrl+L` `Esc` `F5`）与窗口焦点刷新
  useShortcuts();
  useFocusRefresh();
  // 系统主题订阅（`prefs.theme === 'auto'` 时实时跟随）
  useSystemTheme();
  // 跨窗口同步：对比窗口改了偏好（或 `storage` 被清）时，本窗口跟上
  useCrossWindowPrefs();
  // 更新下载进度：挂在顶层，避免确认弹窗关闭后漏掉最后几条事件
  useUpdateProgress();
  // 「有新版本」不再有后台探测与事件，更新只在「设置 → 关于」里手动查
  // pull / push 的实时进度：后端边跑边 emit，按钮自己承载（不再有独立的进度条）
  useGitProgress();
  // 同一份进度再画一份到任务栏 / Dock 图标上（窗口最小化时只剩它可见）
  useTaskbarProgress();

  /*
   * 「还在启动」的判据（v0.3.4）：探测 git，或者仓库数据还没到。
   *
   * 后一半为什么要有 `openTabCount > 0`：StrictMode 下 bootstrap 跑两遍，
   * 第二遍会把 `repoLoading` 复位，但第一遍的 `open_repo` 还在路上 —— 只看前者
   * 会闪一下起始页。这与原来 `LoadingScreen` 的判据完全一致，只是换了个出口。
   */
  const booting = env === 'probing' || (repo === null && (repoLoading || openTabCount > 0));
  /*
   * 只有**冷启动**等满最短驻留（560ms）：启动时多等两百毫秒换一个完整的品牌帧是划算的。
   * 启动完成后切到「还没加载过的标签」也会 `repoLoading`，那种情况再等就成了拖慢 ——
   * 直接走 160ms 淡出，和普通界面切换一样快。
   */
  const coldStart = env === 'probing' || !sessionRestored;
  const splashPhase = useSplashGate(booting, coldStart);
  /*
   * 启动层要报「在读哪个仓库」：探测阶段还没有仓库；恢复标签时 `repo` 也还没到，
   * 但标签路径已经有了，取它的目录名。
   *
   * 「正在打开」优先用 `onboard.label`：从欢迎页打开时 `repo` 与 `activeTab` 都还是空的，
   * 只有 `onboard` 知道用户点的是哪个仓库。
   */
  const bootRepoName =
    onboard?.kind === 'open' ? onboard.label : (repo?.name ?? (activeTab === null ? null : baseName(activeTab)));

  /*
   * 新增项目的等待层（B 方案全屏仪式）：与冷启动是同一棵树（`SplashScreen`），只换阶段文案。
   *
   * 两条排除，各管一种「不能叠两层」的时序：
   * 1. `onboard.viaBoot`：这次打开是**从欢迎页发起的**（开始时 `repo === null`）。
   *    整段等待由上面那条 `booting` 负责；这里若也开一层，`addTab` 一写 `repo`，
   *    `!(open && repo === null)` 立刻变真 → boot 那层正在 160ms 淡出，新的这层又挂上、
   *    字形从第一帧重播，而 `onboard` 要等 `refreshTab('full')` 跑完才清 ——
   *    等于「淡出 → 同一层又淡入」，比没有等待层更糟。判据因此要看「从哪个入口发起」，
   *    而不是「现在 `repo` 是不是 null」。
   * 2. `open && repo === null`：同一个意思的兜底 —— 没有 `viaBoot` 标记但此刻还在
   *    boot 那层里的打开，同样交给 `booting`。
   *
   * `hold = false`：这是用户自己点出来的，不该为了补一个完整品牌帧多等 560ms。
   */
  const onboardPhase = useSplashGate(
    onboard !== null && onboard.viaBoot !== true && !(onboard.kind === 'open' && repo === null),
    false,
  );
  /*
   * `onboard` 在 store 的 `finally` 里变 null 时，gate 还有一段 `out` 相（160ms 淡出）。
   * 那一帧若直接读 `onboard` 只剩 null，文案会在淡出中途塌回「正在打开仓库…」——
   * 记住最后一次非 null 的值，淡出期间继续用它。
   */
  const lastOnboard = useRef<OnboardTask | null>(null);
  useEffect(() => {
    if (onboard !== null) {
      lastOnboard.current = onboard;
    }
  }, [onboard]);
  const shownOnboard = onboard ?? lastOnboard.current;

  const splash =
    splashPhase === 'hidden' ? null : (
      <SplashScreen
        stage={env === 'probing' ? 'probing' : 'loading'}
        repoName={bootRepoName}
        leaving={splashPhase === 'out'}
      />
    );

  let content: ReactNode;
  if (env === 'probing') {
    // 启动层盖着，这里只留一块画布：不渲染起始页，免得它在底下闪一下
    content = <div className="guard-body" />;
  } else if (env === 'gitMissing') {
    content = (
      <div className="guard-body">
        <GitMissingScreen />
      </div>
    );
  } else if (repo === null) {
    /*
     * `repo === null` 有两种含义：真的没有仓库，还是正在打开。
     * 正在打开时留空画布 —— 启动层正盖在上面，画什么都是白画；
     * 数据到了启动层会淡出，露出来的就是下面这块。
     *
     * 「真的没有仓库」只剩一张脸（v0.3.4 收口）：首启、关掉所有标签、打开失败都是
     * `FirstRunScreen` —— 三张动作卡常驻，出错时它自己多挂一条行内提示。
     * 这里以前还有一层 `firstRun` 判据（要求 `recentRepos.length === 0`），关掉所有标签后
     * 会落到另一张「R-2 空态」；那条判据让用户看不见的账本状态决定了界面的长相，
     * 也就注定了同一种处境会有两张脸。
     */
    content = (
      <div className="guard-body">
        {repoLoading || openTabCount > 0 ? null : <FirstRunScreen error={repoError} />}
      </div>
    );
  } else if (view === 'conflict') {
    /*
     * 冲突解决态：整块接管 B/C/D/E 四区（`docs/archive/03-冲突处理UI.md` §1、§2）。
     * A 区标题栏与 F 区状态栏保留 —— 前者是唯一的最小化/关闭入口，后者承载仓库信息；
     * 工具行、侧栏、列表、详情全部不渲染：合并中间做拉取/切分支会互相打架。
     */
    content = (
      <>
        <ConflictView />
        <StatusBar />
      </>
    );
  } else {
    /*
     * 三栏之间插两条**分隔把手**（v0.4.0）：左右两块面板可拖动改宽，
     * 中间 D 区永远吃剩余宽度。把手是 `.body` 的直接子节点、宽度靠负外边距
     * 抵消，所以不改变任何一栏的布局宽度（见 styles.css `.pane-res`）。
     */
    const paneStyle = {
      ...(paneResize.widths.sidebar === null ? null : { '--side-w': `${paneResize.widths.sidebar}px` }),
      ...(paneResize.widths.detail === null ? null : { '--detail-w': `${paneResize.widths.detail}px` }),
    } as CSSProperties;
    const resizer = (pane: 'sidebar' | 'detail'): ReactElement => (
      <div
        className={`pane-res${paneResize.dragging === pane ? ' is-drag' : ''}`}
        data-pane={pane}
        role="separator"
        aria-orientation="vertical"
        aria-label={pane === 'sidebar' ? '拖动调整左侧栏宽度' : '拖动调整详情面板宽度'}
        tabIndex={0}
        onPointerDown={(event) => {
          /*
           * 只在主键按下时开始拖：右键是菜单、中键是滚动 —— 都不该改布局。
           * 也不 `preventDefault`：让浏览器自己处理焦点，键盘用户按 Tab 到把手后
           * 直接用 ←/→（见 `onKeyDown`）。
           */
          if (event.button !== 0) {
            return;
          }
          paneResize.onPointerDown(pane, event);
        }}
        onDoubleClick={() => {
          paneResize.onDoubleClick(pane);
        }}
        onKeyDown={(event) => {
          paneResize.onKeyDown(pane, event);
        }}
      />
    );
    content = (
      <>
        <Toolbar />
        <main className="body" ref={bodyRef} style={paneStyle}>
          <Sidebar />
          {resizer('sidebar')}
          <section className="panel" data-region="D">
            <PanelHead />
            {view === 'history' ? <HistoryList /> : <ChangeList />}
          </section>
          {resizer('detail')}
          <DetailPanel />
        </main>
        <StatusBar />
      </>
    );
  }

  /** 真正「有仓库、可操作」的界面（对比浮层与区域编号只在它上面出现）。 */
  const live = repo !== null && view !== 'conflict';

  return (
    <>
      <div className="app" onMouseDown={windowDrag}>
        <Titlebar />
        {content}
        {/* 启动层最后渲染：盖住上面的内容，但不盖标题栏（三键必须可点） */}
        {splash}
      </div>

      {/* toast / modal 宿主放在 .app 之外（与原型 index.html 一致） */}
      <ToastHost />
      <ModalHost />
      <TooltipLayer />
      {/*
       * 新增项目的等待层。**必须放在 `ModalHost` 之后**：克隆时它要盖住克隆弹窗，
       * 但弹窗仍保持挂载 —— 失败时（TARGET_NOT_EMPTY / 认证失败 / 其它）那条红字
       * 与「仍然克隆」按钮得有地方落，卸载掉就等于把失败态一起抹了。
       */}
      {onboardPhase === 'hidden' ? null : (
        <div className="onboard-layer">
          <SplashScreen
            stage={
              shownOnboard?.kind === 'clone'
                ? 'cloning'
                : shownOnboard?.kind === 'init'
                  ? 'initializing'
                  : 'loading'
            }
            repoName={shownOnboard?.label ?? null}
            leaving={onboardPhase === 'out'}
            progress={cloneProgress}
          />
        </div>
      )}
      {/* P0-6 降级：独立窗口开不起来时的应用内浮层 */}
      {live ? <FloatDiff /> : null}
      {/* A8.2 区域编号：`Shift+R` 切换，仅开发构建（生产构建里被摇掉） */}
      {import.meta.env.DEV && live ? <RegionLayer /> : null}
    </>
  );
}
