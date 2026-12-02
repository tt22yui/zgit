/**
 * B 区：工具行（v0.3 B-01~B-06 / v0.3.1 同步区重构）。
 *
 * 三列栅格 `1fr auto 1fr`：
 * - 左：`BranchPick`（两行分支控件；v0.3.8 起不再在它右边挂 `↑↓` 计数）；
 * - 中：`ViewSwitch` + 分隔线 + 3 个两行按钮（拉取 / 推送 + 两个 split 菜单）；
 * - 右：3 个纯图标（目录 / 终端 / 编辑器），文案随设置里的程序名变化。
 *
 * v0.4.5 只动**文案**：caret 菜单第一项「更新全部」→「获取更新」（fetch 是把远端
 * 对象与 `origin/*` 取回本地、**不合并**，与主按钮「拉取」= pull（取回 + 合并）分开说；
 * 行为 / 位置 / 图标 / 图标槽全不动）。
 *
 * v0.2.5 的一处结构变化：
 * **主按钮从「更新全部」改回「拉取」**（只 `pull --ff-only` 当前分支）；
 * 「拉取当前分支 + 后台顺带更新其他分支」那整套挪进拉取按钮的 caret 菜单，
 * 仍叫「更新全部」（v0.4.5 起叫「获取更新」）。理由：日常动作是「把我这条分支拉到最新」，不该顺带改别的
 * 分支的 ref；整理其他分支是偶发动作，进菜单更合适。
 *
 * v0.3.1 的两处结构变化：
 * 1. **「更新旁支」并进「更新全部」**（v0.4.5 起叫「获取更新」）：用户要的是「把仓库更新到最新」，不该先点一颗
 *    再点另一颗。现在它 = `pull --ff-only` 当前分支 + 后台顺带更新其他分支；
 * 2. **两颗按钮各挂一个 caret**（`.tool-split`，**不嵌套 button**，v0.2.0 起 22px、
 *    v0.2.1 起 24px 宽；v0.9 去掉了左缘那道 1px 接缝，靠 hover / 展开底色区分）：
 *    强制更新 / 撤销提交都是「偶发但致命」的动作，塞进主按钮的点击行为里
 *    会让人误触，藏进右键菜单又没人找得到。
 *
 * 关键文案（R-1 / X-01）：
 * - 三个按钮的副标题（`.tl-cap`）**只有相对时间**，不带「上次获取」前缀；
 *   完整时间只进 `title`（`上次获取于 <fullTime>`）；
 * - 推送副标题 = `upstream ?? '无上游'`，角标 = ahead（0 灰显）；
 * - **无上游时整颗按钮换成「发布分支」**（参照同类客户端）：副标题 = 本地分支名、
 *   不显示 ahead 角标，点击仍是 `git push -u <remote> <branch>`，成功后自动变回「推送」。
 */
import { useCallback, useRef, useState, type ReactElement } from 'react';

import {
  PUSH_STUFF_CAP,
  usePushStuff,
  type PushStuffCard,
} from '../hooks/usePushStuff';
import { useClickAnim } from '../hooks/useClickAnim';
import { useAllStuff } from '../hooks/useAllStuff';
import { usePullStuff } from '../hooks/usePullStuff';
import { fetchRelative, fullTime } from '../lib/time';
import { progOf, toolList } from '../lib/tools';
/* v0.3.18：推送按钮的「写什么 / 点下去干什么」由这个纯函数决定（带单测） */
import { FORCE_PUSH_BLOCKED_STATES, derivePushUi, forcePushBlockedReason } from '../lib/pushUi';
import { isBusyFor, sameRepo, useAppStore, type PullOutcome } from '../store';
import {
  IconCaret,
  IconCode,
  IconFolder,
  IconForcedUpdate,
  IconForcePush,
  IconMerge,
  IconPull,
  IconPush,
  IconPushAll,
  IconRebase,
  IconRefresh,
  IconTerminal,
  IconUndo,
  IconUpdateAll,
} from './Icons';
import { BranchPick } from './BranchPick';
import { FloatingMenu, type MenuItem } from './FloatingMenu';
import { tip, tipIcon } from './Tooltip';
import { ViewSwitch } from './ViewSwitch';

/** 远程相关按钮的统一 tooltip（无 remote 时）。 */
const REMOTE_HINT = '这个仓库没有配置远程地址';

/** caret 菜单的锚点矩形（与 `Select` 同款做法：贴着按钮左下角弹）。 */
type AnchorRect = { left: number; top: number; width: number; height: number };

export function Toolbar(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  /* docs/14 §3.3 白名单 11~13：SVN 模式只换文案 / 不渲染 caret / 短路动效。
     Git 侧的代码一个字都不动 —— 三处都是 `isSvn` 前置的真分支。 */
  const isSvn = repo?.vcs === 'svn';
  const svnUpdatedAt = useAppStore((state) => state.svnUpdatedAt);
  /*
   * SVN 下两颗按钮的可用判据与 Git 完全不同（docs/14 §4 M1）：
   * - 更新：svn 没有 remote，`pullDisabled`（依赖 hasRemote）恒真 → 恒禁用。改为只看 busy。
   * - 提交：svn 没有 upstream，`pushUi.disabled` 也恒真。判据换成
   *   「影子清单非空 + 提交信息非空」，与 D-3 同一份派生（`CommitBox` 的 canCommit 同口径）。
   */
  const svnStageCount = useAppStore((state) => state.svnStage.length);
  const svnCommitMsg = useAppStore((state) => state.msg);
  const svnSubmitDisabled = svnStageCount === 0 || svnCommitMsg.trim() === '';
  const branches = useAppStore((state) => state.branches);
  const log = useAppStore((state) => state.log);
  const filter = useAppStore((state) => state.filter);
  const busy = useAppStore((state) => state.busy);
  /*
   * 点击动画（v0.3.2）：只管「点完之后那一下」，与按下态互不替代。
   * 四颗图标的时长按各自的 `--dur-*` 给，多留 20ms 让最后一帧画完再摘类。
   */
  const playClickAnim = useClickAnim();
  const progress = useAppStore((state) => state.progress);
  const activeTab = useAppStore((state) => state.activeTab);
  // 忙碌指示只作用于**当前仓库**：A 在推送时切到 B，B 的工具栏必须回到可用态
  const busyHere = isBusyFor(busy, activeTab);
  /*
   * 这个按钮该不该画进度：三个条件缺一不可。
   * 1) `busyHere` —— 忙碌的确实是当前仓库（切走就自动不画）
   * 2) `busy.kind` 对得上 —— 拉取的进度不会画到推送按钮上
   * 3) 事件里的 `path` 也对得上 —— 防止上一轮操作的残留 tick 串到这一轮
   */
  const pullProgress =
    busyHere &&
    busy?.kind === 'pull' &&
    progress?.kind === 'pull' &&
    sameRepo(progress.path, activeTab)
      ? progress
      : null;
  const pushProgress =
    busyHere &&
    busy?.kind === 'push' &&
    progress?.kind === 'push' &&
    sameRepo(progress.path, activeTab)
      ? progress
      : null;
  /*
   * 这一轮**还没有任何 tick**：`busy` 已经挂上（用户已经点了、按钮已经变忙），
   * 但后端一帧都还没发。这段时间最长（凭据助手 → 建连 → 服务端枚举/打包），
   * 却一个百分比都没有 —— 画不确定态的滑条，至少让「点了有反应」当场可见。
   *
   * 判据故意写成 `xxxProgress === null &&`：`busy` 撤掉（成功/失败/超时）、
   * 切到别的仓库（`busyHere` 变 false）、`path` 对不上，全都自动收回，
   * 不会把假进度留在按钮上。push 同理，一处逻辑两颗按钮共用。
   */
  const pullBusy = busyHere && busy?.kind === 'pull';
  const pushBusy = busyHere && busy?.kind === 'push';
  const pullIndeterminate = pullProgress === null && pullBusy;
  const pushIndeterminate = pushProgress === null && pushBusy;
  /*
   * 忙碌文案（v0.3.8）：拉取 / 推送两颗按钮在忙碌时**只留图标**，文案搬到
   * `.tool-busy` 这一层覆盖在整颗 `.tool-split` 上（见下方 JSX 与 `styles.css`）。
   *
   * 为什么不把它继续留在主按钮里：进度文案（「接收对象 100%」）比「拉取」宽 60~70px，
   * 会把右侧 32px 的 caret 一路挤走、整行跟着抖；而按钮宽度一旦与文案解耦，
   * 文案就可以放心地盖到箭头区上去，不必再挤在一个只有几十像素的格子里。
   */
  const pullBusyText =
    pullProgress !== null ? `${pullProgress.phase} ${pullProgress.percent}%` : (busy?.label ?? '拉取中');
  const prefs = useAppStore((state) => state.prefs);
  const syncPull = useAppStore((state) => state.syncPull);
  // SVN：B 区「提交」走 `commitChanges`（与 D-3 同一入口），不走 `syncPush`
  const commitChanges = useAppStore((state) => state.commitChanges);
  const syncPullRebase = useAppStore((state) => state.syncPullRebase);
  const syncPullMerge = useAppStore((state) => state.syncPullMerge);
  const syncPush = useAppStore((state) => state.syncPush);
  const pushAll = useAppStore((state) => state.pushAll);
  /* v0.3.18：推送上下文（按钮文案 / 可点性 / 强推可用性全由它决定） */
  const pushCtx = useAppStore((state) => state.pushCtx);
  const pushCtxPath = useAppStore((state) => state.pushCtxPath);
  const loadPushCtx = useAppStore((state) => state.loadPushCtx);
  const setUpstream = useAppStore((state) => state.setUpstream);
  /*
   * 推送动效（v0.3.10）：点击后把待推送的提交收成一摞塞进按钮，再交给真实进度。
   * 动效只借这颗按钮和它的几何，**不改任何 store 状态** —— 推送该什么时候发、
   * 发成什么样，仍然由 `syncPush` 说了算。
   */
  const stuff = usePushStuff();
  const setOverlay = useAppStore((state) => state.setOverlay);
  const openInShell = useAppStore((state) => state.openInShell);
  const refreshActiveTab = useAppStore((state) => state.refreshActiveTab);

  /** 哪个 caret 的菜单开着（`sync` = 拉取那颗，`push` = 推送那颗） */
  const [menu, setMenu] = useState<{ which: 'sync' | 'push'; rect: AnchorRect } | null>(null);
  const syncCaretRef = useRef<HTMLButtonElement | null>(null);
  const pushCaretRef = useRef<HTMLButtonElement | null>(null);
  const pushSplitRef = useRef<HTMLSpanElement | null>(null);
  /* v0.3.17（计划第 27 条）：拉取动效要的句柄与落点 */
  const pullBtnRef = useRef<HTMLButtonElement | null>(null);
  const pullSplitRef = useRef<HTMLSpanElement | null>(null);
  const pullStuff = usePullStuff();
  /* v0.3.17（计划第 28 条）：获取更新 / 推送所有的一对多动效 */
  const allStuff = useAllStuff();
  const pushBtnRef = useRef<HTMLButtonElement | null>(null);

  const current = branches.local.find((branch) => branch.isCurrent) ?? branches.local[0] ?? null;
  const ahead = current?.ahead ?? 0;
  /**
   * 相对上游**落后**多少条：拉取按钮上那个角标的来源。
   *
   * 与 `ahead` 同一个出处（`Branch.behind`，后端按 `rev-list --count HEAD..@{u}` 算），
   * 不另发 IPC —— 分支列表每次刷新都带着它。
   */
  const behind = current?.behind ?? 0;
  const hasRemote = repo?.hasRemote ?? false;
  /*
   * v0.3.18：这颗按钮写什么、点下去做什么，全部交给 `derivePushUi`（纯函数，有单测）。
   *
   * 之前是三个 `? :` 现算：「有 remote + 没有 upstream → 发布分支，否则推送」。
   * 那套算法分不清三种真实局面 —— 远端被删了、只缺关联、真的没有远端分支 ——
   * 于是「把本地新分支推上去」和「给已有分支补个关联」被塞进同一个动作里。
   *
   * `pushCtx` 只在**属于当前仓库**时才用：切标签之后上一份上下文还挂在 store 里，
   * 拿它渲染会让 B 仓库的按钮写着 A 仓库的上游名。
   */
  const pushCtxHere = sameRepo(pushCtxPath, repo?.path ?? '') ? pushCtx : null;
  const pushUi = derivePushUi(pushCtxHere, branches);
  const noUpstream = hasRemote && current !== null && current.upstream === null;
  /*
   * 忙碌态文案（v0.3.1 去掉句尾省略号）：`发布中…` / `推送中…` → `发布中` / `推送中`。
   * 拉取那颗主按钮同口径（回落串改成 `拉取中`）。范围只到这条「拉取 / 推送」线，
   * 全站其它进行中文案（「提交中…」「克隆中…」「处理中…」）不动 —— 用户只点了这里。
   */
  const pushBusyLabel = pushUi.main === '发布分支' ? '发布中' : '推送中';
  /** 推送按钮的忙碌文案（口径同 `pullBusyText`：有 tick 就是阶段 + 百分比，否则是动作词） */
  const pushBusyText =
    pushProgress !== null ? `${pushProgress.phase} ${pushProgress.percent}%` : pushBusyLabel;
  /*
   * 动效进行中（`stuff.active`）：按钮上的数字由动效逐张递减，忙碌文案与进度层
   * 先让位 —— 否则 `syncPush` 一挂上 busy，按钮当场变成「推送中」，
   * 卡片还在天上飞，两套叙述互相打脸。等整摞塞进去（active 变 false）再由
   * 真实的进度层接管，衔接点正好是「东西已经进去了、开始传」。
   */
  const stuffing = stuff.active;
  /*
   * v0.3.18：角标数字的口径变了 —— **`pushUi.count` 说了算**，`ahead` 只在动效期间才用。
   *
   * `ahead` 来自分支列表（`Branch.ahead`，相对 `@{u}` 算的），而 `pushUi.count` 来自
   * `push_context` 的 `ahead`。两者在正常仓库里一致，但「发布分支 / 关联远端」这些状态
   * 的 `count` 是 `null`（数字没有意义），此时必须**不渲染**数字位；
   * 反过来 `ahead` 还没跟上时（刚推完、refs 未刷新）也不该闪一个 0 出来。
   */
  const shownCount = stuffing ? (stuff.shown ?? pushUi.count ?? ahead) : (pushUi.count ?? 0);
  const hideTl = pushBusy && !stuffing;
  const showPushProgress = pushProgress !== null && !stuffing;
  const showPushIndeterminate = pushIndeterminate && !stuffing;
  const idle = !busyHere && repo !== null;
  /**
   * 可点击性：忙、没 remote、没仓库，三种都点不了。
   *
   * 但**视觉上的「不可用」只在真没条件时成立**（v0.2.6）：
   * 忙碌是 1~3 秒的暂时态，底色跟着消失会让按钮「塌」一下，一闪一闪的。
   * 所以 `data-disabled` 只跟 `!hasRemote` 走，忙碌只由内容变淡 + 转圈表达。
   * （`repo === null` 时 `hasRemote` 也是 false，落在同一条路径上。）
   */
  const detached = repo?.detached ?? false;
  /**
   * v0.3.3：detached 时只禁**拉取主按钮**，不禁 caret。
   *
   * 两个变量必须分开：caret 打开的是「获取更新 / 变基更新 / 强制更新」三项，
   * 其中「变基更新」「强制更新」自己就能判断 detached 并给出各自的 title —— 那是
   * 「这一项为什么不能点」的语义，整颗 caret 一起灰掉就把它抹平了（既有 QA 契约
   * `Toolbar.rebase.qa` 也锁着这条）。真正该禁的是「点一下就发 pull」的那颗主按钮：
   * 游离 HEAD 上它必然失败，而旁边那颗变基按钮早就禁了。
   */
  const syncDisabled = !idle || !hasRemote;
  const pullDisabled = syncDisabled || detached;
  const unavailable = !hasRemote;
  /**
   * 拉取按钮上的「待拉取条数」角标 —— 口径与推送那颗的 `pushUi.count` 对齐：
   *
   * - 没有 remote / 游离 HEAD / 这条分支没有上游 → 数字没有意义，不渲染（0）；
   * - `behind === 0`（已是最新）→ 不渲染，右侧只留箭头一个元素；
   * - 忙碌时整段 `.tl` 本来就不渲染（见 JSX 里的 `pullBusy ? null : …`），这里不用再判。
   *
   * ⚠️ 必须写在 `detached` 之后：它依赖 `detached`（`const` 不会提升）。
   */
  const pullCount =
    hasRemote && !detached && current?.upstream != null && behind > 0 ? behind : 0;

  const relative = fetchRelative(repo?.lastFetchAt ?? null);
  const lastFetchTitle =
    repo?.lastFetchAt === null || repo?.lastFetchAt === undefined
      ? '从未获取过（点「拉取」会先获取）'
      : `上次获取于 ${fullTime(repo.lastFetchAt)}`;

  /*
   * SVN 模式下两颗按钮的第二行（`.tl-cap`）—— 一律显示**相对时间**（v0.4.11）。
   *
   * 上一版写的是 `r102`（工作副本 BASE）和 `^/trunk`（相对 URL）：前者是**节点**的
   * BASE，提交一个文件后根目录的 BASE 根本不动，看着像「没生效」；后者是内部表示法。
   * 两个都是给开发看的东西，不是给用户看的，换成和 Git 拉取按钮同一套说法：
   *   - 更新 → 本次会话最后一次 `svn update` 的时间（没更新过就是「尚未更新」）；
   *   - 提交 → 最新一条历史的时间（工作副本里最近一次落地是什么时候）。
   * `fetchRelative` 的「从未获取」在 svn 里语义不对，逐处换成各自的中性说法。
   */
  const svnRel = (iso: string | null | undefined, empty: string): string => {
    const text = fetchRelative(iso ?? null);
    return text === '从未获取' ? empty : text;
  };
  const svnUpdateCap = svnRel(repo === null ? null : svnUpdatedAt[repo.path], '尚未更新');
  const svnCommitCap = svnRel(log[0]?.ts, '暂无提交');

  /* ---------------------- 撤销提交的可用性 ---------------------- */

  const headCommit = log[0] ?? null;
  /** 初始提交（没有父提交）→ 没有「上一条」可以退回 */
  const noParent = headCommit !== null && headCommit.parents.length === 0;
  /**
   * HEAD 是否**已经推送**：撤销会改写当前分支的远端历史，本版本不支持。
   *
   * 判据用日志里 HEAD 那条的 `unpushed` 标记（后端按 `rev-list <ref> --not <upstream>`
   * 算的），它是唯一权威的「这条提交在不在上游」；没有上游时谈不上「已推送」。
   *
   * ⚠️ 必须写成 `current !== null && current.upstream !== null`：
   * `current?.upstream !== null` 在 `current === null` 时左边是 `undefined`，
   * `undefined !== null` 为 **true** —— 标签刚恢复、`branches.local` 还没回来时
   * 会把「撤销提交」误判成「已推送」并灰掉（QA 复现过）。
   */
  const headPushed =
    headCommit !== null && current !== null && current.upstream !== null && !headCommit.unpushed;
  const undoDisabled = busyHere || detached || noParent || headPushed || !hasRemote;
  const undoTitle = !hasRemote
    ? REMOTE_HINT
    : detached
      ? '当前不在任何分支上（detached HEAD），无法撤销提交'
      : noParent
        ? '这是初始提交，没有上一条可以退回'
        : headPushed
          ? '这条提交已经推送，撤销会改写远端历史，本版本不支持'
          : '把最近一次提交撤回，改动退回「已暂存」框（工作区文件不动，远端不受影响）';

  /**
   * 「获取更新」（v0.2.5）：从主按钮挪进菜单 —— 拉取当前分支 + **后台**顺带把其他
   * 本地分支快进到各自上游。
   *
   * 为什么拆出来：主按钮改回「拉取」之后，日常动作是「把这条分支拉到最新」，
   * 不该顺带改别的分支的 ref；那是偶发的整理动作，放菜单里。
   * 位置在「强制更新」之上，中间隔一条分隔线（危险动作永远在后）。
   */
  const syncAllItem: MenuItem = {
    key: 'syncAll',
    label: '获取更新',
    icon: <IconUpdateAll />,
    disabled: syncDisabled,
    title: hasRemote
      ? '拉取当前分支，并在后台顺带把其他本地分支快进到各自上游'
      : REMOTE_HINT,
  };
  /**
   * 「变基更新」：`git pull --rebase` —— 把本地提交**重放到**远端最新之上，历史保持线性。
   *
   * 为什么单列一项而不是并进主按钮：`--ff-only` 在本地有提交时做不到（会回「已分叉」），
   * 变基解决的正是这个局面，但代价是本地提交的 hash 全变。改写历史的事不能藏在
   * 一次普通的「拉取」点击里，得让用户在菜单里明确选一次。
   *
   * 位置在「获取更新」之后、分隔线之前：它不是危险动作（不会丢提交），
   * 但也不该抢日常拉取的位置；分隔线之后仍然只留「强制更新」那种会丢东西的。
   */
  const rebaseItem: MenuItem = {
    key: 'rebase',
    label: '变基更新',
    icon: <IconRebase />,
    disabled: syncDisabled || detached,
    title: detached
      ? '当前不在任何分支上（detached HEAD），无法变基'
      : hasRemote
        ? '拉取远端最新，并把本地提交重放到它之上（历史保持线性，本地提交的 hash 会变）'
        : REMOTE_HINT,
  };
  /**
   * 「合并更新」：`git pull --no-rebase` —— 真合并，本地提交的 hash 一个都不变。
   *
   * 为什么它必须存在（而不是只留变基）：变基把本地提交重放到远端之上，hash 全变；
   * 合并保留两边历史、多一条合并提交。两者是同一个局面（本地和远端都有新提交）
   * 下代价不同的两条路，只有变基那一条时，用户想要「hash 不变」就只能去终端。
   *
   * 位置在「变基更新」**之前**：按「动得越少越靠前」排 —— 获取更新（纯快进）
   * → 合并（多一条记录，hash 不变）→ 变基（改写 hash）→ 分隔线 → 强制更新（丢东西）。
   */
  const mergeItem: MenuItem = {
    key: 'merge',
    label: '合并更新',
    icon: <IconMerge />,
    disabled: syncDisabled || detached,
    title: detached
      ? '当前不在任何分支上（detached HEAD），无法合并'
      : hasRemote
        ? '拉取远端最新并合并到本地：能快进就快进，否则生成一条合并提交（本地提交的 hash 不变）'
        : REMOTE_HINT,
  };
  const forceItem: MenuItem = {
    key: 'force',
    // v0.3.1：`强制更新…` → `强制更新`（这条 menu 线的文案不带句尾省略号，见 `pushBusyLabel` 注释）
    label: '强制更新',
    // 图标只负责「扫一眼分得出是哪一项」，语义仍由文案 + 危险色承担
    icon: <IconForcedUpdate />,
    danger: true,
    disabled: syncDisabled || detached,
    title: detached
      ? '当前不在任何分支上（detached HEAD），无法强制更新'
      : hasRemote
        ? '用远端覆盖本地：未推送的提交、暂存区、未提交的改动全部丢弃（未跟踪文件保留）'
        : REMOTE_HINT,
  };
  const undoItem: MenuItem = {
    key: 'undo',
    // v0.3.1：`撤销提交…` → `撤销提交`（同 `forceItem`，与 Q2 的忙碌文案一条口径）
    label: '撤销提交',
    icon: <IconUndo />,
    danger: true,
    disabled: undoDisabled,
    title: undoTitle,
  };
  /**
   * 「强制推送」（v0.3.18）：`git push --force-with-lease=<ref>:<expect>`，用本地覆盖远端。
   *
   * 与「强制更新」是镜像方向，所以文案、图标、位置都成对：那一条在拉取菜单的最下面，
   * 这一条在推送菜单里「推送所有」之后、分隔线之下 —— 两边都是「常规在前、危险在后」。
   *
   * 五态不可用（`newBranch` / `upstreamDeleted` 明显不需要覆盖；`needsLink` 只需关联；
   * 另两种根本推不了）。判据来自 `FORCE_PUSH_BLOCKED_STATES`，不在这里另写一遍 ——
   * 菜单的可点性与主按钮的文案必须由同一张表决定，否则「按钮说发布分支、菜单却让强推」。
   *
   * `ctx` 还没拿到（首帧 / 上一个仓库的）时**禁用**：`--force-with-lease` 需要一个
   * 用户确认过的远端 hash，没有上下文就没有那个 hash，点进去也只会看到「没有远端快照」。
   */
  const forcePushItem: MenuItem = {
    key: 'forcePush',
    label: '强制推送',
    icon: <IconForcePush />,
    danger: true,
    disabled:
      !hasRemote ||
      busyHere ||
      pushCtxHere === null ||
      FORCE_PUSH_BLOCKED_STATES.includes(pushCtxHere.state),
    title: !hasRemote
      ? REMOTE_HINT
      : busyHere
        ? '有操作正在进行'
        : pushCtxHere === null
          ? '正在读取远端状态，稍等一下'
          : forcePushBlockedReason(pushCtxHere.state),
  };
  /**
   * 「推送所有」：当前分支的提交 + 全部本地标签（**不碰其他分支**）。
   *
   * 它取代了 v0.2.1 的「推送标签…」—— 那条只推标签，用户点完还得再点一次主按钮
   * 才把提交送上去，而这两件事在「我要把这次发版同步出去」时是同一个动作。
   *
   * 为什么放在 caret 里而不是并进主按钮的点击：主按钮是「只推提交」的高频动作，
   * 把标签塞进它的副作用里，会让一次普通推送意外带上标签（推上去就删不掉了）。
   * 位置仍是常规动作在前、危险动作（撤销）在后，中间一条分隔线隔开。
   *
   * 不再要求「本地有标签」才可用：没有标签也照样能推提交，只是数量文案里不含标签。
   */
  const pushAllItem: MenuItem = {
    key: 'pushAll',
    label: '推送所有',
    icon: <IconPushAll />,
    disabled: !hasRemote || busyHere,
    title: !hasRemote
      ? REMOTE_HINT
      : busyHere
        ? '有操作正在进行'
        : '推送当前分支的提交 + 全部本地标签（不推其他分支）',
  };
  /**
   * 每个 caret 只挂**自己**那一组（v0.3.1 定稿口径）。
   *
   * 之前两个箭头共用一份两项菜单，结果「强制更新」出现在推送按钮下、
   * 「撤销提交」出现在拉取按钮下 —— 功能错位，用户会以为点错了。
   * 现在：拉取 →「获取更新」+「合并更新」+「变基更新」+ 分隔线 +「强制更新」；
   * 推送 →「推送所有」+ 分隔线 +「强制推送」+ 分隔线 +「撤销提交」。
   * 两边都是「常规动作在前、危险动作在后」，结构对称。
   */
  const syncMenuItems: MenuItem[] = [
    syncAllItem,
    mergeItem,
    rebaseItem,
    { key: 'sep-sync', label: '', sep: true },
    forceItem,
  ];
  const pushMenuItems: MenuItem[] = [
    pushAllItem,
    { key: 'sep-push', label: '', sep: true },
    forcePushItem,
    undoItem,
  ];
  const menuItems: MenuItem[] = menu?.which === 'push' ? pushMenuItems : syncMenuItems;

  const openMenu = useCallback(
    (which: 'sync' | 'push'): void => {
      const node = which === 'sync' ? syncCaretRef.current : pushCaretRef.current;
      if (node === null) {
        return;
      }
      if (menu !== null && menu.which === which) {
        setMenu(null);
        return;
      }
      /*
       * 锚**整颗按钮**（`.tool-split`），不是那 24px 的 caret（v0.2.3）。
       *
       * 锚在 caret 上时，菜单左缘从箭头下方开始，比按钮左缘整整右移一颗主按钮的宽度；
       * 打开时窗口一窄还会被 clamp 再往左推，菜单就彻底飘到按钮外面去 ——
       * 用户看到的就是「下拉没和按钮对齐」。左缘对齐按钮左缘，才是「从这颗按钮下展开」。
       *
       * top / height 两个锚点完全一致（caret 用 `align-self: stretch` 与主按钮同高），
       * 所以这里换锚点只影响水平方向，菜单贴着按钮下沿 4px 的观感不变。
       */
      const split = node.closest('.tool-split');
      const box = (split ?? node).getBoundingClientRect();
      // v0.3.18：打开推送菜单时顺手刷一次上下文 —— 「强制推送」的可点性靠它，
      // 而用户可能在菜单外做了一堆事（同事推了新提交、自己在终端拉了）才回来点这里。
      if (which === 'push') {
        void loadPushCtx();
      }
      setMenu({
        which,
        rect: { left: box.left, top: box.top, width: box.width, height: box.height },
      });
    },
    [menu, loadPushCtx],
  );

  /**
   * 点击推送：先量出待推送的提交在列表里的位置，再让动效与 `syncPush` 并行。
   *
   * v0.4.8 起只剩**两条**前置判断（都不再是「演不演」，而是「画几张」）：
   *
   * 1. 列表看的就是当前分支 —— 侧栏筛到别的 ref 时，日志里的 `unpushed` 是按那个 ref
   *    算的，拿它当「这次要推的东西」会推错对象。此时不取卡片（退化成只演捆）。
   * 2. 每张卡都要能在 DOM 里找到自己的行，且**完整落在 `.hist-scroll` 视口里** ——
   *    滚走一半的行会被裁掉，可它的 rect 仍然有效，拿它当起点，卡片会从工具行的
   *    位置凭空冒出来。落选的行直接跳过，不再像旧实现那样「少一行就整段放弃」。
   *
   * 于是「画几张」由可见性决定，不需要条数上限；`PUSH_STUFF_CAP` 只是防御脏数据。
   * 一条都取不到时仍会演「只出一捆」的降级版，保证点下去有回执。
   *
   * v0.3.17（计划第 29 条）：按钮上沿那条槽口亮线删掉了 —— 用户明确说过不要，
   * 「东西进去了」改由「整颗按钮泛蓝亮一下 + 轻沉」承担，落点回到**主按钮中心**，
   * 不再需要槽口这个第二参照物。
   */
  /**
   * 侧栏某个分支行（「获取更新」把胶囊落进它自己那一行）。
   *
   * 侧栏的行没有稳定的 `data-branch`，所以按**分支名文本**匹配：
   * 先按名字找 `.br-row`/`.side-item`，命中不了就退化成 null（那时只闪不着陆）。
   */
  const branchRowOf = (name: string): HTMLElement | null =>
    /*
     * 按 `data-branch` 选，**不再按文本匹配** —— 本地 `main` 与远端 `origin/main`
     * 同时存在时，文本匹配会命中错的那一行（v0.3.17 计划第 28 条收口）。
     * 属性值：本地行是本地名，远端行是完整名（`origin/main`）。
     *
     * 名字必须转义：分支名允许含 `"`（`git check-ref-format` 只禁空格与控制字符、
     * `~ ^ : ? * [ \`），直接拼进属性选择器会让 `querySelector` 抛 SyntaxError ——
     * 而这里抛出的异常在动效的 async 流程里没人接，会把 `busyRef` 永久卡成 true。
     */
    document.querySelector<HTMLElement>(`.side-rows .branch-row[data-branch="${CSS.escape(name)}"]`);

  /**
   * 拉取族（v0.3.17 · 计划第 27 条；v0.4.7 起三种拉取共用）：动效自己调 `run`
   * 并按日志差集决定散几条。
   *
   * 主按钮 = `syncPull`（快进）；caret 菜单里的「合并更新 / 变基更新」也走这里，
   * 只多传一个 `quiet`（结局文案由 store 说，且捆上写「项更新」）。
   *
   * 落点全部**实测**：历史列表容器（列表路线）、「历史」页签（页签路线）、
   * 左栏标签列表（标签路线）。三处任取不到就由 hook 退回「只落结果」。
   */
  const startPull = (
    run: () => Promise<PullOutcome> = () => syncPull(),
    quiet = false,
  ): void => {
    /*
     * 上一轮的卡片还在飞：**动效只演一套，动作不能丢**。
     * 直接交给 store（它自己有 busy 守卫），别再叠第二套卡片上去 ——
     * `play()` 的 busy 守卫会把这次点击整个吞掉，那才是「点了没反应」。
     */
    if (pullStuff.active) {
      void run();
      return;
    }
    const tabs = [...document.querySelectorAll<HTMLElement>('.view-switch .vs-btn')];
    pullStuff.play({
      button: pullBtnRef.current,
      split: pullSplitRef.current,
      /*
       * 行容器的取法：`.hist-scroll` 里第一行才是真正的起点（上面还有 28px 的表头），
       * 所以把整个 `.hist-scroll` 交出去，由 hook 用「第一行的 top」当基准。
       */
      list: document.querySelector<HTMLElement>('.hist-scroll'),
      historyTab: tabs.find((tab) => (tab.textContent ?? '').includes('历史')) ?? null,
      /* 标签列：侧栏标签分区的行容器（`.tag-row` 的父节点） */
      tagList: document.querySelector<HTMLElement>('.side-pane .tag-row')?.parentElement ?? null,
      run,
      quiet,
    });
  };

  const startPush = (): void => {
    if (busyHere) {
      return;
    }
    const split = pushSplitRef.current;
    const button = pushBtnRef.current;
    /*
     * 只在「历史页看的就是当前分支」时取卡片：侧栏把列表筛到别的分支 / 标签 / 远端时，
     * 日志里的 `unpushed` 是按那个 ref 算的，拿它当「这次要推的东西」会推错对象。
     * 取不到卡片不算失败 —— 动效会退化成「只出一捆」。
     */
    const viewingCurrent = filter === null || (filter.kind === 'local' && filter.name === current?.name);
    const cards: PushStuffCard[] = [];
    if (hasRemote && !noUpstream && ahead > 0 && viewingCurrent) {
      const pending = log.filter((commit) => commit.unpushed === true && commit.orphaned !== true);
      for (const commit of pending) {
        if (cards.length >= PUSH_STUFF_CAP) {
          break;
        }
        const row = document.querySelector<HTMLElement>(`.hist-row[data-hash="${commit.hash}"]`);
        if (row === null) {
          continue;
        }
        /*
         * 行必须**完整落在列表视口里**才画。滚走一半的行会被 `.hist-scroll` 裁掉，
         * 可它的 rect 仍然有效 —— 拿它当起点，卡片会从工具行的位置凭空冒出来。
         * 落选的行跳过即可（可见性就是「画几张」的边界），不必整段放弃。
         */
        const box = row.getBoundingClientRect();
        const scroller = row.closest('.hist-scroll')?.getBoundingClientRect();
        if (
          scroller !== undefined &&
          (box.top < scroller.top - 1 || box.bottom > scroller.bottom + 1 || box.height === 0)
        ) {
          continue;
        }
        cards.push({ hash: commit.hash, msg: commit.msg, row });
      }
    }
    if (split === null || button === null || ahead <= 0) {
      void syncPush();
      return;
    }
    // 捆和数字都按真实 ahead 走；`cards` 只是「能画出来的那部分」
    const session = stuff.play({ cards, total: ahead, split, button });
    // 推送不等动效：`syncPush` 立刻发起，结果回来时再决定「收尾」还是「退回」
    void syncPush().then((outcome) => session.settle(outcome));
  };

  /**
   * 主按钮的**实际点击行为**（v0.3.18）—— 由 `pushUi.onClick` 分派。
   *
   * `'link'` 只对应 `needsLink` 那一个状态：本地与远端已经是同一个提交，
   * 差的只是 `branch.<x>.remote/merge` 两行配置。这时候走 `startPush` 会调
   * `git push`，而 git 只会回一句 `Everything up-to-date` —— 用户想建立的关联
   * 一条都没建立，按钮第二天还是写「关联远端」。
   *
   * 这条路径**不动效**：「关联」不是「把提交搬到远端」，没有卡片可以飞。
   */
  const startPushAction = (): void => {
    /*
     * SVN：B 区「提交」不是「推到远端」——svn 没有这个动作，`syncPush` 里也没有
     * svn 分支（它的语义就是 push，给它加分支等于让它名不副实）。
     *
     * 所以这里在**动效之前**分派到 `commitChanges`，与 D-3 走同一个入口：
     * 「已暂存为空 / 信息为空 → skip」「失败保留清单与信息」那套口径才不会在 B 区丢。
     * `quiet: true` 与 D-3 一致（没有飞卡片动效，不要再弹一条重复的 toast）。
     * Git 侧下面两行逐字未动。
     */
    if (isSvn) {
      void commitChanges({ quiet: true });
      return;
    }
    if (pushUi.onClick === 'link') {
      void setUpstream();
      return;
    }
    startPush();
  };

  // 右端三个图标的文案随设置里的程序名变化（B-06 ②）；程序表按当前平台取，
  // 否则 mac 上 tooltip 还会写「Windows 资源管理器」
  const filesMgrName = progOf(toolList('filesMgr'), prefs.filesMgr).n;
  const shellName = progOf(toolList('shell'), prefs.shell).n;
  const editorName = progOf(toolList('editor'), prefs.editor).n;
  const editorTitle =
    prefs.editorPath.trim() === '' ? '用系统默认程序打开项目' : `用 ${editorName} 打开项目`;

  return (
    <div className="toolbar" data-region="B">
      <div className="toolbar-left">
        {/* svn 是工作副本，不是「当前分支」—— 分支即目录、不提供切换（v0.4.11） */}
        {isSvn ? null : <BranchPick />}
      </div>

      <div className="toolbar-center">
        <ViewSwitch />
        <span className="tool-sep" />

        {/* 拉取（v0.2.5：只拉当前分支；「获取更新」挪进 caret 菜单） */}
        <span
          ref={pullSplitRef}
          className="tool-split"
          data-vcs={isSvn ? 'svn' : undefined}
          data-open={menu?.which === 'sync' ? '1' : '0'}
          /* svn 下 `unavailable`（= `!hasRemote`）恒为真，但它在这里**不是禁用语义** ——
             `.tool-split[data-disabled="1"] { background: transparent }` 会把按钮底去掉，
             看着像灰的却点得动。所以 svn 下不写这个属性。 */
          data-disabled={isSvn ? undefined : unavailable ? '1' : '0'}
        >
          {/*
           * 进度画在**整颗分段按钮**身上（含右侧 caret 那 32px），不再有独立的进度指示器。
           *
           * 为什么不放进 <button> 里：HTML 里 `<button>` 的绝对定位子元素被关在按钮
           * 自己的包含块内，物理上跨不过右侧那个**兄弟节点**（caret），进度就永远停在
           * 接缝处 —— 用户看到的是「填充只盖住了左半，右端戳了一根蓝线」。
           * 挂到外框 `.tool-split` 这一层、`inset: 0` 才是真正的「铺满整颗」。
           * 代价是 `.btn-prog` 不再是 `.btn` 的子元素，两个子控件靠 `z-index: 1`
           * 重新压到填充之上（见 `styles.css` 里那条统一规则）。
           *
           * 宽度用 overall（跨阶段不归零）；`data-done` 在跑满时隐藏前沿亮线 ——
           * 那道 2px 直线压不住 caret 的圆角弧线，留着像没收干净。
           */}
          {pullProgress !== null ? (
            <span
              className="btn-prog"
              data-done={pullProgress.overall >= 99 ? '1' : '0'}
              aria-hidden="true"
            >
              <span className="btn-prog-fill" style={{ width: `${pullProgress.overall}%` }} />
            </span>
          ) : pullIndeterminate ? (
            /*
             * 不确定态与确定态共用**同一个 `.btn-prog` 壳**：首个 tick 到达时
             * 只是壳里的内容换掉，轨道位置不动 —— 看起来是「继续走」，
             * 而不是「先清空、再从头画一遍」。
             */
            <span className="btn-prog" data-indeterminate="1" aria-hidden="true">
              <span className="btn-prog-indet" />
            </span>
          ) : null}
          {/*
           * 忙碌文案覆盖层（v0.3.8）：文案与按钮宽度彻底解耦。
           *
           * 结构与契约：`.btn-prog` 必须是这一层的**第一个元素子节点**
           * （`Toolbar.progFill.qa` 钉着），所以本层排在它之后；
           * `z-index` 高于 `.tool-split > .tool-caret` 的 1，文案才能盖到箭头区上。
           * `aria-hidden`：可见文案只是给眼睛看的，主按钮自己挂着 `aria-label`，
           * 不必让读屏软件把同一句话念两遍。
           */}
          {pullBusy ? (
            /*
             * v0.3.17（散条）：忙碌文案允许换行 —— 窄窗口里「接收对象 45%」这类文案
             * 会被硬截断。外层仍负责居中与「让开图标 / caret」的内边距，**文字在里层**
             * （`-webkit-line-clamp` 需要它在自己的盒子里才能生效）。
             */
            <span className="tool-busy" aria-hidden="true">
              <span className="tb-txt">{pullBusyText}</span>
            </span>
          ) : null}
          <button
            ref={pullBtnRef}
            /*
             * v0.3.17（本轮收口）：忙碌时挂 `is-busy` + `aria-busy`。
             *
             * 「忙」与「没条件（没有 remote / 没仓库）」是两件事：后者是持久态，
             * 前者是 1~3 秒的过渡，读屏软件和样式都该分得开（`.is-busy` 也留给
             * 「忙碌态别被当成可用」的样式钩子，见 `styles.css` 的禁用态那一段）。
             */
            className={`btn tool-2l${pullBusy ? ' is-busy' : ''}`}
            type="button"
            id="syncAllBtn"
            aria-label={pullBusy ? pullBusyText : undefined}
            aria-busy={pullBusy ? true : undefined}
            {...tip(
              /* svn：没有 fetch、也没有 detached —— 这两条 Git 说辞在这儿都是假话 */
              isSvn
                ? {
                    title: '更新',
                    desc: '把工作副本更新到服务器最新（svn update，冲突留给终端处理）',
                    cmd: 'svn update',
                  }
                : detached
                  ? { title: '拉取', desc: '当前不在任何分支上（detached HEAD），无法拉取' }
                  : hasRemote
                    ? {
                        title: '拉取',
                        desc: `把当前分支快进到上游（--ff-only）· ${lastFetchTitle}`,
                        cmd: 'git pull --ff-only',
                      }
                    : { title: '拉取', desc: REMOTE_HINT },
            )}
            /*
             * M1：svn 下这颗按钮=「更新」，判据只剩「本仓库忙不忙」。
             *
             * 为什么是 `busyHere` 而不是 `busy`：`busy` 是全局单例，A 仓库更新时切到
             * B 仓库，B 的「更新」会被一起灰掉 —— 与推送那颗的老 bug 同一类（`:825` 那段注释）。
             * 也**不能**继续用 `pullDisabled`：它含 `!hasRemote`，而 svn 恒无 remote。
             */
            disabled={isSvn ? busyHere : pullDisabled}
            onClick={() => startPull()}
          >
            <IconPull />
            {/* 忙碌时主按钮里只留图标：长文案已经在上面那层，见本段开头的注释 */}
            {pullBusy ? null : (
              <span className="tl">
                <span className="tl-cap" {...(isSvn ? {} : tip(lastFetchTitle))}>
                  {isSvn ? svnUpdateCap : relative}
                </span>
                <span className="tl-main">
                  {isSvn ? '更新' : '拉取'}
                  {/* 落后上游几条就写几（复用推送那颗的 `.tl-n`）：0 不出数字位，
                      忙碌时整段 `.tl` 不渲染 —— 与推送同一套口径，见上面 `pullCount`。 */}
                  {pullCount > 0 ? (
                    <span className="tl-n" {...tip(`${pullCount} 个待拉取提交`)}>
                      {pullCount}
                    </span>
                  ) : null}
                </span>
              </span>
            )}
          </button>
          {isSvn ? null : (
          <button
            ref={syncCaretRef}
            className="tool-caret"
            type="button"
            id="syncMenuBtn"
            data-menu-anchor="sync"
            aria-haspopup="menu"
            aria-expanded={menu?.which === 'sync'}
            aria-label="拉取 · 更多操作"
            {...tip('拉取选项')}
            disabled={syncDisabled}
            onClick={() => {
              openMenu('sync');
            }}
          >
            <IconCaret />
          </button>
          )}
        </span>

        {/* 推送（无上游时整颗变「发布分支」，只缺关联时变「关联远端」） */}
        <span
          ref={pushSplitRef}
          className="tool-split"
          data-vcs={isSvn ? 'svn' : undefined}
          data-open={menu?.which === 'push' ? '1' : '0'}
          /* svn 下同「更新」那颗：`unavailable` 恒真但不禁用，别让底色被抹掉 */
          data-disabled={isSvn ? undefined : unavailable ? '1' : '0'}
          /* v0.3.18：`link` 态改用强调色（`.tl-main` / `.tl-cap` 各一条规则）。
             底色仍走 `--bg-split` / `--bg-hover` —— 加一块弱色底会和 caret 的接缝打架。 */
          data-tone={pushUi.tone === 'link' ? 'link' : undefined}
        >
          {/* 进度画在整颗分段按钮身上（含 caret 区），理由同「拉取」那处的注释 */}
          {showPushProgress && pushProgress !== null ? (
            <span
              className="btn-prog"
              data-done={pushProgress.overall >= 99 ? '1' : '0'}
              aria-hidden="true"
            >
              <span className="btn-prog-fill" style={{ width: `${pushProgress.overall}%` }} />
            </span>
          ) : showPushIndeterminate ? (
            /* 推送同理：服务端收包之前也没有百分比，同一条不确定态滑条 */
            <span className="btn-prog" data-indeterminate="1" aria-hidden="true">
              <span className="btn-prog-indet" />
            </span>
          ) : null}
          {/* 忙碌文案覆盖层：与「拉取」那颗同一套结构（`.btn-prog` 之后、`z-index` 压过 caret）。
              动效期间先让位：卡片还在地上飞，按钮已经写「推送中」会自相矛盾。 */}
          {pushBusy && !stuffing ? (
            <span className="tool-busy" aria-hidden="true">
              <span className="tb-txt">{pushBusyText}</span>
            </span>
          ) : null}
          <button
            ref={pushBtnRef}
            // 忙碌时同拉取那颗：`is-busy` + `aria-busy`（说明见上面「拉取」那处）
            className={`btn tool-2l${pushBusy ? ' is-busy' : ''}`}
            type="button"
            id="pushBtn"
            aria-label={pushBusy ? pushBusyText : undefined}
            aria-busy={pushBusy ? true : undefined}
            /*
             * v0.3.18：气泡改成三段式（主行 / 说明 / 等价命令）。
             *
             * 单行塞不下「这是什么 + 为什么是这样 + 对应哪条命令」—— 堆成一串会在
             * 300px 里折成四行，扫不出主次。`noUpstream` 那几条旧文案（「把…发布到远端」）
             * 已经搬进 `derivePushUi`，这里只剩一句兜底。
             */
            {...tip(
              /* svn：「提交」不是推远端，别复用 pushUi.tip / REMOTE_HINT 那句「没有配置远程地址」 */
              isSvn
                ? {
                    title: '提交',
                    desc: '只提交已暂存的那批文件（不含工作区里的其它改动）',
                    cmd: 'svn commit',
                  }
                : hasRemote
                  ? pushUi.tip
                  : { title: '推送', desc: REMOTE_HINT },
            )}
            /*
             * v0.3.18（QA 复审 C）：`pushUi.disabled` 之前是个**死字段** ——
             * `derivePushUi` 在 `detached` 时给它 `true`，但这里只看了 `syncDisabled`
             * （= `!idle || !hasRemote`，不含 detached），于是游离 HEAD 上按钮照样能点、
             * 点了才由后端回一句「当前不在任何分支上」。
             * 同文件三处菜单项的判据都是 `syncDisabled || detached`，这里对齐。
             */
            /*
             * M1：svn 下这颗按钮=「提交」，判据与 D-3 同源（暂存清单非空 + 信息非空），
             * 忙不忙仍只认**本仓库**（`busyHere`，理由见「更新」那颗）。
             * `pushUi.disabled` / `syncDisabled` 都含 `!hasRemote`，svn 恒真 → 不能沿用。
             */
            disabled={isSvn ? svnSubmitDisabled || busyHere : syncDisabled || pushUi.disabled}
            onClick={startPushAction}
          >
            <IconPush />
            {/* 忙碌时主按钮里只留图标（原因见「拉取」那处的注释）；
                动效期间例外 —— 那几秒里数字就是主角，得让它逐张减给人看 */}
            {hideTl ? null : (
              <span className="tl">
                <span
                  className="tl-cap"
                  /* 上游名本身就能直接当主行；只有「无上游」需要补一句下一步。
                     svn 下这行换成相对 URL（`^/trunk`），上游那套说辞不适用 */
                  {...(isSvn
                    ? {}
                    : tip(
                        pushUi.cap === '无上游'
                          ? { title: '无上游', desc: '还没有上游分支，发布后就有了' }
                          : pushUi.cap,
                      ))}
                >
                  {isSvn ? svnCommitCap : pushUi.cap}
                </span>
                <span className="tl-main">
                  {/* SVN 下固定「提交」；Git 侧仍是 pushUi.main（含「发布分支」「关联远端」） */}
                  {isSvn ? '提交' : pushUi.main}
                  {/* v0.2.4（方案 B）：ahead 内联在「推送」后面；0 时不渲染 ——
                      「没有要推的」不该也占一个数字位，右侧只留箭头一个元素。
                      `title` 让读屏 / 悬停能把裸数字读成「2 个待推送提交」。
                      v0.3.8 起忙碌态整段 `.tl` 都不渲染（文案在覆盖层），这里只剩空态分支。
                      v0.3.10：动效期间数字由 `shownAhead` 说了算；`key` 换一次就让
                      「点一下」的弹跳动画重播一次（CSS 动画在挂载时自然播）。
                      v0.3.18：有没有数字由 `pushUi.count` 说了算 —— 「关联远端」「发布分支」
                      这些状态的数字没有意义（ahead 那个值相对的不是要推的地方）。 */}
                  {pushUi.count === null ? null : (
                    <span
                      key={stuffing ? shownCount : 'idle'}
                      className={`tl-n${stuffing ? ' is-pop' : ''}`}
                      /* 裸数字读屏读不出含义：气泡补一句。外层「推送」按钮也挂了
                         tooltip —— React 的 enter 事件按「外层 → 内层」派发，
                         内层后执行，所以鼠标停在这个数字上时赢的是这一条
                         （与原生 title「最近的祖先胜」同语义）。 */
                      {...tip(`${shownCount} 个待推送提交`)}
                    >
                      {shownCount}
                    </span>
                  )}
                </span>
              </span>
            )}
          </button>
          {isSvn ? null : (
          <button
            ref={pushCaretRef}
            className="tool-caret"
            type="button"
            id="pushMenuBtn"
            data-menu-anchor="push"
            aria-haspopup="menu"
            aria-expanded={menu?.which === 'push'}
            aria-label="推送 · 更多操作"
            {...tip('推送选项')}
            disabled={syncDisabled}
            onClick={() => {
              openMenu('push');
            }}
          >
            <IconCaret />
          </button>
          )}
        </span>
      </div>

      <div className="toolbar-right">
        {/* 刷新：独立成组，和右边「在本机打开」不是一类动作（那组是外部程序） */}
        <div className="tool-group" role="group" aria-label="刷新">
          <button
            className="btn icon-only"
            type="button"
            id="refreshBtn"
            data-fx="turn"
            {...tipIcon({ title: '刷新当前仓库', desc: 'F5 / Ctrl+R' })}
            disabled={repo === null}
            onClick={(event) => {
              playClickAnim(event.currentTarget, 440);
              void refreshActiveTab();
            }}
          >
            <IconRefresh />
          </button>
        </div>
        <div className="tool-group" role="group" aria-label="在本机打开">
          <button
            className="btn icon-only"
            type="button"
            id="openDirBtn"
            data-fx="nudge"
            {...tipIcon({ title: '打开目录', desc: `在 ${filesMgrName}中打开` })}
            disabled={repo === null}
            onClick={(event) => {
              playClickAnim(event.currentTarget, 160);
              void openInShell('dir');
            }}
          >
            <IconFolder />
          </button>
          <button
            className="btn icon-only"
            type="button"
            id="openTermBtn"
            data-fx="pop"
            {...tipIcon({ title: '打开终端', desc: `在项目目录打开 ${shellName}` })}
            disabled={repo === null}
            onClick={(event) => {
              playClickAnim(event.currentTarget, 240);
              void openInShell('term');
            }}
          >
            <IconTerminal />
          </button>
          <button
            className="btn icon-only"
            type="button"
            id="openEditorBtn"
            data-fx="pop"
            {...tipIcon({ title: '打开项目', desc: editorTitle }, '在编辑器中打开项目')}
            disabled={repo === null}
            onClick={(event) => {
              playClickAnim(event.currentTarget, 240);
              void openInShell('editor');
            }}
          >
            <IconCode />
          </button>
        </div>
      </div>

      {menu === null ? null : (
        /*
         * v0.2.4（方案 B）：菜单宽度跟触发按钮走。
         *
         * `minWidth` 用打开时量到的按钮宽度：按钮多宽菜单就多宽，内容更宽时
         * 由 `.menu-tool` 的 `width: max-content` 撑开（不会为了对齐把文案挤断）。
         * `width` 只是 clamp 的兜底估算值 —— jsdom 里量不到尺寸时退回 264。
         */
        <FloatingMenu
          anchor={{ kind: 'rect', rect: menu.rect }}
          className="menu menu-ctx menu-tool"
          width={Math.round(menu.rect.width) || 264}
          style={{ minWidth: menu.rect.width }}
          // 贴到按钮下沿 4px（默认 6 是「浮在下方」，这里要的是「从按钮里长出来」）
          anchorOffset={4}
          items={menuItems}
          onClose={() => {
            setMenu(null);
          }}
          onPick={(key) => {
            const which = menu.which;
            setMenu(null);
            // 断言式收敛：`menuItems` 是按 `which` 选出来的菜单，
            // 所以「sync 菜单里点出 undo」这种事只可能是实现回退了 —— 直接忽略并留痕。
            if (which === 'sync') {
              if (key === 'syncAll') {
                /*
                 * 获取更新（v0.3.17 · 计划第 28 条）：一家一枚**分支胶囊**。
                 * 当前分支那枚落定后把列表逐行撑开，其他分支各落进侧栏自己那行；
                 * 已经同步的分支不飞（由 `branchesToFly` 过滤）。
                 */
                allStuff.playUpdateAll({
                  split: pullSplitRef.current,
                  button: pullBtnRef.current,
                  list: document.querySelector<HTMLElement>('.hist-scroll'),
                  branchRowOf: (name) => branchRowOf(name),
                  run: () => syncPull({ allBranches: true }),
                });
                return;
              }
              /*
               * 合并 / 变基更新（v0.4.7）：与主按钮**同一套三段式**动效。
               *
               * 三种拉取的差别只在 git 怎么合（快进 / 合并 / 重放），对用户来说是同一件事
               * 「把远端的东西拿回来」—— 落点、聚集点、停留时长都该一样。
               * `quiet`：这两条路径由 store 报「合并完成 / 变基完成」（它才知道
               * 重放了几个提交），动效不再自己弹一条。
               *
               * 冲突停在半路时 store 回 `'skip'`：不飞卡片、按钮也不泛红，
               * 由冲突视图接管（见 `syncPullRebase` 的冲突分支）。
               */
              if (key === 'merge') {
                startPull(() => syncPullMerge(), true);
                return;
              }
              if (key === 'rebase') {
                startPull(() => syncPullRebase(), true);
                return;
              }
              if (key !== 'force') {
                return;
              }
              setOverlay({ kind: 'forceUpdate' });
              return;
            }
            if (key === 'pushAll') {
              /*
               * 推送所有（v0.3.17 · 计划第 28 条）：单位是「一摞提交 + 几片标签」，
               * 不是分支。未推送的行只轻收（不隐藏），抵达按钮时用第 29 条的
               * `is-thunk` + `is-taken` 作回执。
               */
              allStuff.playPushAll({
                split: pushSplitRef.current,
                button: pushBtnRef.current,
                rows: [...document.querySelectorAll<HTMLElement>('.hist-row.is-unpushed')],
                tagRows: [...document.querySelectorAll<HTMLElement>('.tag-row')].filter(
                  (row) => row.querySelector('.tag-local') !== null,
                ),
                run: () => pushAll(),
              });
              return;
            }
            /*
             * 强制推送（v0.3.18）：只是**打开弹窗**，真正的推送在弹窗里再确认一次。
             * 计划里的数字（会丢几个提交）必须打开时现算 —— 从菜单带一份旧数字过去，
             * 等于让人对着过期的「会丢 3 个提交」点确认。
             */
            if (key === 'forcePush') {
              setOverlay({ kind: 'forcePush' });
              return;
            }
            if (key !== 'undo') {
              return;
            }
            setOverlay({ kind: 'undoCommit' });
          }}
        />
      )}
    </div>
  );
}
