/**
 * ZGit · 「拉取散落」动效（v0.3.17 · 计划第 27 条）。
 *
 * 原型：`prototype/pull-stuff-anim.html`。几何 / 时序 / 落行工具在 `hooks/pullStuff.ts`
 * （纯函数 + 单测），这里只做编排：按钮泛光 → 三条路线各自把卡片「散」到落点。
 *
 * 三条路线（`routeFor` 决定前两条，标签那条独立叠加）：
 * 1. **焦点在历史列表** → 一束飞到列表顶部后**同时展开**，每片落到自己那一行，
 *    落一条就把那一行从 0 高长出来（v0.4.9：原来是「一条条散出去」）；
 * 2. **焦点不在历史** → 飞进「历史」页签并缩到消失，页签角上的数字逐个累加；
 * 3. **带回标签** → 标签片飞进左栏标签列，落成一片、计数 +1。
 *
 * 三条路线共用**同一段前奏**（v0.4.7 补齐的三段式）：副本先从按钮聚到统一聚集点
 * （底部消息提示上方）、打一个写着总数的捆、站住 240ms，再按路线散出去。
 * 只有一条时这段前奏整个跳过（`needsBundle`）。
 *
 * v0.4.9：段③ 的列表路线改成**一束** —— 与推送那边（v0.4.8）的「一束收拢」互为镜像。
 * 旧实现是逐条、错峰 150ms，拉回 5 条就 1.8s，且读起来是「N 次结果陆续到达」；
 * 现在捆先飞到列表顶部，所有副本同一帧散开、各自落行，整段与条数基本无关。
 *
 * 三条硬约束（与 26 / 29 同款）：
 * - **绝不阻塞拉取**：`run()` 与动画同时发起，结局只认它的返回值；
 * - **不用 React 渲染每一帧**：飞行体是 `document.createElement` 挂在 body 下；
 * - **拿不到几何就不演**：没有 WAAPI / reduced-motion / 列表不可见 / 落点量为 0 ——
 *   直接落到结果态（行照样出现、徽标照样计、标签照样亮），只是不飞。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAppStore, type PullOutcome } from '../store';

import {
  badgeAnchor,
  freshItems,
  freshLog,
  centreOf,
  collapseRow,
  flyFrames,
  landRow,
  landingY,
  MAX_GATHER,
  MAX_SPREAD,
  PULL_T,
  ROW_H,
  routeFor,
  rowCardPlan,
  TAB_SCALE,
  tabCardPlan,
  tagCardPlan,
  tagLandingY,
  type Box,
  type Point,
} from './pullStuff';
import { needsBundle } from './commitStuff';
import { createBundle, DOCK, dockAnchor, gatherFrames, stackOffset } from './motionDock';

/** 一条要落的记录（历史行）：hash 用来在 DOM 里认行，msg 画在飞行副本上。 */
export interface PullCommitCard {
  hash: string;
  msg: string;
}

/** 一次拉取动效的输入。 */
export interface PullStuffInput {
  /** 拉取按钮（起飞点） */
  button: HTMLElement | null;
  /** 拉取分段按钮（泛光 / 泛红挂在它身上） */
  split: HTMLElement | null;
  /** 历史列表容器（`.hist-scroll` 里的行容器；列表路线要用它的顶部与宽度） */
  list: HTMLElement | null;
  /** 「历史」页签（页签路线落点 + 徽标挂载点） */
  historyTab: HTMLElement | null;
  /** 左栏标签列表容器（标签路线落点） */
  tagList: HTMLElement | null;
  /**
   * 真正的动作（`syncPull` / `syncPullMerge` / `syncPullRebase`）。
   *
   * 三种拉取共用一套动效（v0.4.7）：差集算法只看「日志里多了谁」，与内部是快进、
   * 合并还是变基无关。
   */
  run: () => Promise<PullOutcome>;
  /**
   * 静默：不自己弹「已拉取 N 条提交」。
   *
   * 合并 / 变基由 store 报更准确的文案（「合并完成」/「变基完成」+ 是否重放了提交），
   * 动效再弹一条就重复了。同时捆上改说「N 项更新」—— 这两条路径里「拉回 N 条」
   * 是错话（变基会把本地提交的 hash 全换一遍，diff 出来的条数远多于远端真的带回的）。
   */
  quiet?: boolean;
}

const NO_OP = (): void => {};

/**
 * 页签角上那个数字活多久（ms，与 `toast` 同时长）。
 *
 * 徽标是**瞬态**的：app 里没有「未看过的 N 条新提交」这个状态，留一个不会消失的数字
 * 比不留更糟。所以无论走哪条路径（真机 / 降级），出现之后都要自己收掉 ——
 * 真机路径原先漏了这一刀，页签角上会永久挂一个数字（v0.3.17 修）。
 */
const BADGE_MS = 2600;

/** 聚到聚集点的副本：宽度同 `.fly-row`（整行副本的常用宽度），高度 30。 */
const GATHER_CARD_W = 300;
const ROW_FLY_H = 30;

/**
 * 捆上的文案：说清「这一批是什么」。
 *
 * 提交与标签同时回来时写总数（「N 项更新」）—— 只写其中一个会把另一部分吞掉，
 * 而 132px 的捆也放不下「N 条提交 · M 个标签」。
 *
 * `quiet`（合并 / 变基）一律说「项更新」：这两条路径数的是**变化的行**，
 * 不是远端真的带回的提交（变基会把本地提交的 hash 全换掉），写「N 条提交」是错话。
 */
function bundleLabel(
  got: { commits: unknown[]; tags: unknown[] },
  quiet: boolean,
): {
  strong: string;
  text: string;
} {
  const commits = got.commits.length;
  const tags = got.tags.length;
  if (quiet) {
    return { strong: String(commits + tags), text: ' 项更新' };
  }
  if (commits > 0 && tags > 0) {
    return { strong: String(commits + tags), text: ' 项更新' };
  }
  return commits > 0
    ? { strong: String(commits), text: ' 条提交' }
    : { strong: String(tags), text: ' 个标签' };
}

function canAnimate(): boolean {
  return typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** 元素矩形（量不到宽度时返回 null：调用方据此不演）。 */
function boxOf(el: HTMLElement | null): Box | null {
  if (el === null) {
    return null;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

export function usePullStuff(): {
  active: boolean;
  play: (input: PullStuffInput) => void;
} {
  const pushToast = useAppStore((state) => state.pushToast);
  const [active, setActive] = useState(false);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const timers = useRef<number[]>([]);
  const overlayRef = useRef<HTMLElement | null>(null);
  const badgeRef = useRef<HTMLElement | null>(null);
  /** 徽标的收尾定时器（连续多次拉取要重置，别让上一次的把这一次的提前摘掉） */
  const badgeTimer = useRef<number | null>(null);
  /**
   * 徽标跟随窗口变化的**摘钩**（`() => removeEventListener`）。
   *
   * 徽标是 `position: fixed` + 一次性写死的坐标（`badgeAnchor`），而它要活 `BADGE_MS`
   * （3.5s）—— 比一轮拉取动效长得多。这期间窗口尺寸一变（拖边 / 最大化 / 还原），
   * 页签跟着挪、徽标却留在原地，就脱开了。所以徽标存活期间挂一个 `resize` 监听重贴，
   * 徽标自己消失时 / 卸载时摘掉。
   */
  const badgeFollow = useRef<(() => void) | null>(null);
  /**
   * 「动效进行中窗口变了 → 体面收场」那个一次性监听的摘钩。
   *
   * `{ once: true }` 只保证**触发时**自动摘，没触发就一直挂着 —— 所以每条收场路径
   * （`finish()` / 卸载）都必须显式摘一次，否则下一轮会在上一轮的闭包里跑。
   */
  const cancelOff = useRef<(() => void) | null>(null);
  const gen = useRef(0);

  const clearTimers = useCallback(() => {
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current = [];
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current += 1;
      clearTimers();
      overlayRef.current?.remove();
      overlayRef.current = null;
      badgeRef.current?.remove();
      badgeRef.current = null;
      // 徽标没了，跟随监听也不能留（卸载后 window 还活着，残留监听会一直指向死引用）
      badgeFollow.current?.();
      badgeFollow.current = null;
      // 中断监听同理：卸载时不留悬挂监听
      cancelOff.current?.();
      cancelOff.current = null;
      // 定时器已经进过 `timers`（`clearTimers` 会清），这里把句柄一起放掉
      badgeTimer.current = null;
      busyRef.current = false;
    };
  }, [clearTimers]);

  const play = useCallback(
    (input: PullStuffInput): void => {
      if (busyRef.current) {
        return;
      }
      const my = (gen.current += 1);
      busyRef.current = true;
      setActive(true);

      const after = (ms: number, fn: () => void): void => {
        timers.current.push(window.setTimeout(fn, ms));
      };
      const wait = (ms: number): Promise<void> =>
        new Promise((resolve) => {
          timers.current.push(window.setTimeout(resolve, ms));
        });
      const alive = (): boolean => mounted.current && gen.current === my;
      const reduced = prefersReducedMotion();
      /** 合并 / 变基：播报与捆文案都交给 store 与「项更新」口径（见 `PullStuffInput.quiet`） */
      const quiet = input.quiet === true;

      const split = input.split;
      const finish = (): void => {
        /*
         * `is-fail` **不在这里摘**：它有自己的 900ms 定时器（红底要留一口气），
         * 在这里一起清掉就等于「失败一闪而过」。
         */
        split?.classList.remove('is-glow', 'is-press');
        overlayRef.current?.remove();
        overlayRef.current = null;
        // 中断监听不能留到下一轮：`once` 只保证「只触发一次」，没触发时它会一直挂着
        cancelOff.current?.();
        cancelOff.current = null;
        busyRef.current = false;
        if (mounted.current) {
          setActive(false);
        }
      };

      // 按下回执：两套路径都有
      split?.classList.add('is-press');
      after(PULL_T.press, () => split?.classList.remove('is-press'));

      /*
       * 拉取**前后各拍一次快照**：日志的 hash 集合、标签名集合，以及**拉取前的 HEAD**。
       *
       * HEAD 是这一轮差集的锚点：列表还在加载（切标签 / 切仓库 / bootstrap）时 `log` 是空的，
       * 光靠 hash 差集会把拉取后读到的整页历史全算成「刚拉回来的」—— 那正是
       * 「点一下拉取，历史被重放一遍」的来源（见 `freshLog`）。
       */
      const snapshot = useAppStore.getState();
      const beforeCommits = snapshot.log.map((commit) => commit.hash);
      const beforeTags = snapshot.branches.tags.map((tag) => tag.name);
      const beforeHead = snapshot.branches.local.find((branch) => branch.isCurrent)?.commitHash ?? null;
      /**
       * 快照可信吗：拿到了 HEAD，或者日志里本来就有东西。
       *
       * 两样都没有（历史列表正在加载 / 刚 bootstrap）就只能**不演** —— 没有可信的基准，
       * 任何「新来的几条」都是编的。
       */
      const trusted = beforeHead !== null || beforeCommits.length > 0;
      const pending = input.run();

      /** 拉取回来之后，这一轮真正新来的提交 / 标签。 */
      const collect = (): { commits: PullCommitCard[]; tags: string[] } => {
        if (!trusted) {
          return { commits: [], tags: [] };
        }
        const state = useAppStore.getState();
        return {
          commits: freshLog(beforeCommits, state.log, beforeHead).map((commit) => ({
            hash: commit.hash,
            msg: commit.msg,
          })),
          tags: freshItems(beforeTags, state.branches.tags.map((tag) => tag.name), (name) => name),
        };
      };

      /**
       * 徽标自己收掉（`BADGE_MS` 之后）。
       *
       * 三条硬要求（v0.3.17 修 bug 3）：
       * 1. **真机路径也要有**：原来这段只写在降级路径里，真机路径的 `finish()` 不摘
       *    `badgeRef`，页签角上就永久挂一个数字（只有组件卸载才 remove）；
       * 2. 定时器进 `timers.current`，卸载时由 `clearTimers()` 一并清；
       * 3. **连续多次拉取要重置**：每次 `bumpBadge` 都重排一次，否则第一次的定时器
       *    会在第二次拉取之后把第二枚徽标提前摘掉。
       */
      const scheduleBadgeFade = (): void => {
        if (badgeTimer.current !== null) {
          window.clearTimeout(badgeTimer.current);
        }
        const id = window.setTimeout(() => {
          badgeRef.current?.remove();
          badgeRef.current = null;
          // 徽标没了 —— 跟随监听和它一起退休（否则窗口一动还会去改一个已摘掉的节点）
          stopBadgeFollow();
          badgeTimer.current = null;
        }, BADGE_MS);
        badgeTimer.current = id;
        timers.current.push(id);
      };

      /** 停掉「徽标跟随 resize」。徽标被摘掉时必须调（卸载路径也有一份）。 */
      const stopBadgeFollow = (): void => {
        badgeFollow.current?.();
        badgeFollow.current = null;
      };

      /**
       * 把现有徽标重新贴回「历史」页签右上角（`badgeAnchor`）。
       *
       * 两个触发时机：① 复用上一轮留下的节点时先归位；② 徽标存活期间窗口 resize。
       * 页签取不到（切到不渲染它的视图）就直接摘监听 —— 没有锚点，重算没有意义。
       */
      const placeBadge = (): void => {
        const badge = badgeRef.current;
        if (badge === null) {
          stopBadgeFollow();
          return;
        }
        const anchor = boxOf(input.historyTab);
        if (anchor === null) {
          stopBadgeFollow();
          return;
        }
        const at = badgeAnchor(anchor);
        badge.style.left = `${at.x}px`;
        badge.style.top = `${at.y}px`;
      };

      /**
       * 开始跟随（已经有监听就不重复挂）。
       *
       * 只认 `window.resize`，不用 `ResizeObserver`：页签的矩形只会因为窗口尺寸变化而变，
       * 而观察一个 `position: static` 的按钮只会得到「它自己也没动」。
       */
      const startBadgeFollow = (): void => {
        if (badgeFollow.current !== null || typeof window === 'undefined') {
          return;
        }
        window.addEventListener('resize', placeBadge, { passive: true });
        badgeFollow.current = () => window.removeEventListener('resize', placeBadge);
      };

      /** 页签角上的数字：绝对定位，逐条累加（内联会把页签撑宽，飞行目标就漂了）。 */
      const bumpBadge = (count: number): void => {
        const tab = input.historyTab;
        if (tab === null) {
          return;
        }
        let badge = badgeRef.current;
        if (badge === null) {
          const anchor = boxOf(tab);
          if (anchor === null) {
            return;
          }
          badge = document.createElement('span');
          badge.className = 'vs-badge';
          document.body.appendChild(badge);
          badgeRef.current = badge;
        }
        // 新节点与「上一轮留下的旧节点」都走同一条归位路径，并且都开始跟随
        placeBadge();
        startBadgeFollow();
        badge.textContent = String(count);
        badge.classList.remove('is-pop');
        void badge.offsetWidth;
        badge.classList.add('is-pop');
        // 每跳一下都重排收尾：徽标是瞬态的，最后一次累加之后 BADGE_MS 才消失
        scheduleBadgeFade();
      };

      /** 按 hash 找那一行（列表路线的「插一条」就是让这一行长出来）。 */
      const findRow = (hash: string): HTMLElement | null =>
        document.querySelector<HTMLElement>(`.hist-row[data-hash="${hash}"]`);

      /** 按名字找标签行：先看 `data-tag`，没有就按 `.tag-name` 的文本匹配。 */
      const findTagRow = (name: string): HTMLElement | null => {
        const byAttr = document.querySelector<HTMLElement>(`.tag-row[data-tag="${name}"]`);
        if (byAttr !== null) {
          return byAttr;
        }
        const rows = [...document.querySelectorAll<HTMLElement>('.tag-row')];
        return rows.find((row) => (row.querySelector('.tag-name')?.textContent ?? '') === name) ?? null;
      };

      /** 落一行的结果态（三条路线与降级路径共用）。 */
      const landCommit = (card: PullCommitCard, index: number): void => {
        const row = findRow(card.hash);
        if (row !== null) {
          landRow(row, reduced, timers.current);
        }
        void index;
      };

      /* ---- 降级：不发卡片，直接落到结果态 ---- */
      const degrade = async (outcome: PullOutcome): Promise<void> => {
        if (!alive()) {
          return;
        }
        if (outcome === 'ok') {
          const got = collect();
          const route = routeFor(useAppStore.getState().view, boxOf(input.list) !== null);
          if (route === 'list') {
            got.commits.forEach((card, index) => landCommit(card, index));
          } else if (got.commits.length > 0) {
            bumpBadge(got.commits.length);
          }
          // 标签路线：侧栏那些新标签自己带着 `is-new` 亮一下（数据驱动，不插节点）
          got.tags.forEach((name) => {
            const row = document.querySelector<HTMLElement>(`.tag-row[data-tag="${name}"]`);
            row?.classList.add('is-new');
            if (row !== null) {
              after(900, () => row.classList.remove('is-new'));
            }
          });
          /*
           * 徽标的收尾不写在这里：`bumpBadge` 自己排 `BADGE_MS` 的定时器，
           * 真机路径与降级路径因此走同一段逻辑（原先只有降级路径有这一刀，
           * 真机路径的徽标会永久挂在页签角上）。
           */
        } else if (outcome === 'fail') {
          split?.classList.add('is-fail');
          after(PULL_T.fail, () => split?.classList.remove('is-fail'));
        }
        finish();
      };

      const run = async (): Promise<void> => {
        const outcome = await pending;
        if (!alive()) {
          return;
        }
        // 失败：**一条卡片都不发**，按钮红底抖一下，原因由既有链路写到状态栏 / toast
        if (outcome !== 'ok') {
          if (outcome === 'fail') {
            split?.classList.add('is-fail');
            after(PULL_T.fail, () => split?.classList.remove('is-fail'));
          }
          finish();
          return;
        }

        const got = collect();
        const buttonBox = boxOf(input.button);
        const listBox = boxOf(input.list);
        const tabBox = boxOf(input.historyTab);
        const tagBox = boxOf(input.tagList);
        const route = routeFor(useAppStore.getState().view, listBox !== null);

        /*
         * 一条也没带回来（或者快照不可信导致的「空」）：**什么卡片都不发**。
         *
         * 结果早已由 store 播报过（「已经是最新的」/「已更新 N 个提交」）。再白等 1.2 秒
         * 飞一条、再弹一句「已拉取 0 条提交」就是在编故事 —— 这是「加载中点拉取」那次
         * 修完后唯一会剩下的走法：差集为空，就该像一次瞬时的同步那样收场。
         */
        if (got.commits.length === 0 && got.tags.length === 0) {
          finish();
          return;
        }

        if (reduced || !canAnimate() || buttonBox === null) {
          void degrade('ok');
          return;
        }

        /*
         * 动效进行中窗口变了（拖边 / 最大化 / 还原 / 跨显示器 DPI）—— **体面收场**。
         *
         * 为什么不是"跟着重算"：所有落点都是起手那一刻量出来的，而 WAAPI 的 keyframes
         * 里是写死的 px（`gatherFrames` / `flyFrames` / 下面那些 `translate(${dx}px)`）。
         * resize 既不取消动画也不重算，硬追只能每段重起一次动画（会跳），而错位量还是
         * 「Δ宽度/2」这个量级。所以这里改成：一旦窗口变过，就不再演剩下的，
         * 直接把**结果态**补齐（行长出来 / 页签数字到位 / 标签亮一下）+ 收掉浮层。
         *
         * 为什么不是复用 `degrade('ok')`：它会重新 `collect()`（这一轮已经收过，差集口径
         * 会变）并且会再 `finish()` 一次。
         */
        let cancelled = false;
        const onResize = (): void => {
          cancelled = true;
        };
        window.addEventListener('resize', onResize, { once: true, passive: true });
        cancelOff.current = () => window.removeEventListener('resize', onResize);

        /** 这一轮还该继续演吗（组件在 + 没被后来的拉取顶掉 + 窗口没变过） */
        const still = (): boolean => alive() && !cancelled;

        /** resize 打断后的收场：三条路线的**结果**一次补齐，再 `finish()`。 */
        const settleAll = (): void => {
          got.commits.forEach((card, index) => landCommit(card, index));
          if (route === 'list') {
            if (!quiet) {
              pushToast('ok', `已拉取 ${got.commits.length} 条提交`, '来自上游');
            }
          } else if (got.commits.length > 0) {
            // 页签路线：数字**一次**补足（逐个累加那串错峰正是被 resize 打断的东西）
            bumpBadge(got.commits.length);
            if (!quiet) {
              pushToast('ok', `已拉取 ${got.commits.length} 条提交`, '没什么可看的？切到「历史」');
            }
          }
          got.tags.forEach((name) => {
            const row = document.querySelector<HTMLElement>(`.tag-row[data-tag="${name}"]`);
            row?.classList.add('is-new');
            if (row !== null) {
              after(900, () => row.classList.remove('is-new'));
            }
          });
          if (got.tags.length > 0 && !quiet) {
            pushToast('ok', `已拉取 ${got.tags.length} 个新标签`, got.tags.join(' · '));
          }
          finish();
        };

        /**
         * 每个 `await wait(...)` 之后的统一检查点。
         *
         * @returns 是否该从这个分支 `return`（卸载：静默退；resize：先补齐结果再退）
         */
        const checkpoint = (): boolean => {
          if (!alive()) {
            return true;
          }
          if (cancelled) {
            settleAll();
            return true;
          }
          return false;
        };

        // 「记录是从按钮身上散出去的」：先亮一下
        split?.classList.remove('is-glow');
        void split?.offsetWidth;
        split?.classList.add('is-glow');
        after(PULL_T.glow, () => split?.classList.remove('is-glow'));
        await wait(PULL_T.lead);
        if (checkpoint()) {
          return;
        }

        const overlay = document.createElement('div');
        overlay.className = 'pull-fx';
        document.body.appendChild(overlay);
        overlayRef.current = overlay;

        /**
         * 段① + 段②：先把副本聚到**统一聚集点**（底部消息提示上方）、打一个写着总数的捆、
         * 站住 240ms，再按各路线散出去（段③）。
         *
         * 为什么补这两段：原来卡片从按钮中心**直接**一条条散向落点，错峰 150/64/90ms，
         * 读起来是 N 次独立动作而不是「拉回来一批」。规范要的正是中间这一站。
         *
         * 只有一条时跳过（`needsBundle`）：没有可聚集的对象，照搬就是「从按钮飞到聚集点
         * →打一个写着 1 的捆→站住」，把一次更新演成假批量 —— 与提交 / 推送同一口径。
         */
        const gathered = [
          ...got.commits.map((card) => card.msg),
          ...got.tags,
        ].slice(0, MAX_GATHER);
        const multi = needsBundle(gathered.length);
        const dock = dockAnchor(ROW_FLY_H);
        /** 段② 造出来的捆；列表路线要留到段③ 飞到列表顶部（v0.4.9） */
        let bundle: HTMLElement | null = null;

        if (multi) {
          const start = centreOf(buttonBox);
          const copies: HTMLElement[] = [];
          /*
           * v0.4.9：与推送的段① 同口径 —— **同一帧全部出发**，不再 40ms 错峰。
           * 错峰的本意是「让人看清一片片进来」，但这一段的终点是同一个捆，
           * 逐片排队只会把「一次拉回一批」演成 N 次；同帧收拢读起来才是「一把抓」。
           */
          for (let index = 0; index < gathered.length; index += 1) {
            if (checkpoint()) {
              return;
            }
            const el = document.createElement('div');
            el.className = 'fly-row';
            el.style.width = `${GATHER_CARD_W}px`;
            el.style.left = `${start.x - GATHER_CARD_W / 2}px`;
            el.style.top = `${start.y - ROW_FLY_H / 2}px`;
            el.textContent = gathered[index] ?? '';
            overlay.appendChild(el);
            const fan = stackOffset(index);
            el.animate(
              gatherFrames(dock.x + fan.ox - start.x, dock.y + fan.oy - start.y, index),
              { duration: DOCK.gather, easing: 'cubic-bezier(.35,.1,.55,.9)', fill: 'forwards' },
            );
            copies.push(el);
          }
          await wait(DOCK.gather);
          if (checkpoint()) {
            return;
          }

          const created = createBundle(overlay, dock, bundleLabel(got, quiet));
          bundle = created;
          // 副本被「打包」进捆里：淡掉，别在捆的边角露出几片细条
          copies.forEach((el) => {
            el.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: 120,
              easing: 'linear',
              fill: 'forwards',
            });
          });
          after(140, () => copies.forEach((el) => el.remove()));
          await wait(DOCK.pop);
          await wait(DOCK.hold);
          if (checkpoint()) {
            return;
          }
        }

        /*
         * 捆的两种去向（v0.4.9）：
         * - 列表路线：留着，段③ 里它要飞到列表顶部再展开；
         * - 页签 / 标签路线：原地淡出（它已经完成播报「一共几条」）。
         */
        if (bundle !== null && (route !== 'list' || listBox === null)) {
          bundle.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 160,
            easing: 'linear',
            fill: 'forwards',
          });
          after(180, () => bundle?.remove());
          bundle = null;
        }

        /** 段③ 的起点：多条从聚集点出发，单条仍从按钮中心直接飞 */
        const from = multi ? dock : centreOf(buttonBox);

        /** 造一个飞行体（列表 / 页签路线是「整行缩小的副本」）。 */
        const makeRowCard = (card: PullCommitCard, width: number, at: Point): HTMLElement => {
          const el = document.createElement('div');
          el.className = 'fly-row';
          el.style.width = `${width}px`;
          el.style.left = `${at.x - width / 2}px`;
          el.style.top = `${at.y - 15}px`;
          el.textContent = card.msg;
          overlay.appendChild(el);
          return el;
        };

        /*
         * 列表路线要有**提交**可落。只有标签回来的时候不进这一段（原先会掉进「单条」分支
         * 白等 1.2 秒、还把标签动效整个吞掉），交给下面的标签路线。
         */
        if (route === 'list' && listBox !== null && got.commits.length > 0) {
          /*
           * 落点基准 = **第一行的 top**，不是 `.hist-scroll` 的 top（那上面还有表头）。
           * 新来的提交已经是最前面几条，所以「第一行」就是第 0 条该落的地方。
           */
          const firstRow = input.list?.querySelector<HTMLElement>('.hist-row');
          const landingTop = firstRow?.getBoundingClientRect().top ?? listBox.top;
          // 先把这一批新行压成 0 高：它们已经由 store 渲染出来了，这里只是「还没长出来」
          got.commits.forEach((card) => {
            const row = findRow(card.hash);
            if (row !== null) {
              collapseRow(row);
            }
          });

          /*
           * 单条：与推送同口径 —— 不聚集、不建捆、不留那 240ms，从按钮中心直接飞进。
           * （上面 `multi` 已经把 n === 1 的情况挡在聚集段之外了。）
           */
          if (!multi) {
            const only = got.commits[0];
            if (only !== undefined) {
              const to = { x: listBox.left + listBox.width / 2, y: landingY(landingTop, 0) };
              const el = makeRowCard(only, listBox.width, to);
              const plan = rowCardPlan(from, to, 0);
              el.animate(flyFrames(plan), {
                duration: plan.dur,
                easing: 'cubic-bezier(.35,.1,.55,.9)',
                fill: 'forwards',
              });
              after(plan.dur * PULL_T.landAt, () => {
                if (!still()) {
                  return;
                }
                landCommit(only, 0);
                el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'linear', fill: 'forwards' });
                after(130, () => el.remove());
              });
            }
            await wait(PULL_T.flyRow + PULL_T.tailRow);
            if (checkpoint()) {
              return;
            }
            finish();
            if (!quiet) {
              pushToast('ok', `已拉取 ${got.commits.length} 条提交`, '来自上游');
            }
            return;
          }

          /*
           * 段③（列表路线 · 多条，v0.4.9）：**一束飞出来再展开**。
           *
           * 旧实现是「一条条从聚集点飞向自己的行」、错峰 150ms（`rowGap`）—— 拉回 5 条
           * 要将近 2 秒，而且读起来是「N 次结果陆续到达」。推送那边（v0.4.8）已经把
           * 「搬进去」改成一束收拢，这里做它的镜像：捆先飞到列表顶部，所有副本同一帧
           * 散开、各自落行。整段于是与条数基本无关。
           *
           * 只画**可见行**：新提交都插在列表顶部，超出一屏的直接长出来（不飞）——
           * 否则副本会飞出视口，白花几百毫秒。`MAX_SPREAD` 只是防御。
           */
          const rowSpan = Math.max(1, Math.floor(listBox.height / ROW_H));
          const shown = Math.min(got.commits.length, rowSpan, MAX_SPREAD);
          const spreadAt = { x: listBox.left + listBox.width / 2, y: landingTop + ROW_FLY_H / 2 };

          if (bundle !== null) {
            const dx = spreadAt.x - dock.x;
            const dy = spreadAt.y - dock.y;
            bundle.animate(
              [
                { transform: 'translate(0,0) scale(1)', opacity: 1 },
                { transform: `translate(${dx * 0.7}px, ${dy * 0.7}px) scale(.82)`, opacity: 1, offset: 0.7 },
                { transform: `translate(${dx}px, ${dy}px) scale(.62)`, opacity: 0.9 },
              ],
              { duration: PULL_T.spread, easing: 'cubic-bezier(.4,.05,.4,1)', fill: 'forwards' },
            );
            await wait(PULL_T.spread);
            if (checkpoint()) {
              return;
            }
            bundle.remove();
            bundle = null;
          }

          for (let index = 0; index < shown; index += 1) {
            if (checkpoint()) {
              return;
            }
            const card = got.commits[index];
            if (card === undefined) {
              break;
            }
            const to = { x: spreadAt.x, y: landingY(landingTop, index) };
            const el = makeRowCard(card, listBox.width, spreadAt);
            const box = el.getBoundingClientRect();
            const dx = to.x - (box.left + box.width / 2);
            const dy = to.y - (box.top + box.height / 2);
            const delay = index * PULL_T.unfoldGap;
            // 起点缩着、终点恢复整行大小：读起来是「一摞纸展开成扇」
            el.animate(
              [
                { transform: 'translate(0,0) scale(.62)', opacity: 0, offset: 0 },
                {
                  transform: `translate(${(dx * 0.12).toFixed(1)}px, ${(dy * 0.12).toFixed(1)}px) scale(.82)`,
                  opacity: 1,
                  offset: 0.22,
                  easing: 'cubic-bezier(.3,.6,.5,1)',
                },
                {
                  transform: `translate(${(dx * 0.7).toFixed(1)}px, ${(dy * 0.7).toFixed(1)}px) scale(.96)`,
                  opacity: 1,
                  offset: 0.72,
                  easing: 'cubic-bezier(.4,.05,.7,.35)',
                },
                { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(1)`, opacity: 1, offset: 1 },
              ],
              { duration: PULL_T.unfold, delay, fill: 'forwards' },
            );
            after(delay + PULL_T.unfold * 0.82, () => {
              if (!still()) {
                return;
              }
              landCommit(card, index);
              el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'linear', fill: 'forwards' });
              after(130, () => el.remove());
            });
          }

          /*
           * 屏幕上放不下的那些：不飞，直接「长出来」。
           * 少了这一步，列表会缺行（副本只画了可见的那几条）。
           */
          for (let index = shown; index < got.commits.length; index += 1) {
            const card = got.commits[index];
            if (card !== undefined) {
              landCommit(card, index);
            }
          }

          await wait(PULL_T.unfold + Math.max(0, shown - 1) * PULL_T.unfoldGap + PULL_T.tailRow);
          if (checkpoint()) {
            return;
          }
          finish();
          if (!quiet) {
            pushToast('ok', `已拉取 ${got.commits.length} 条提交`, '来自上游');
          }
          return;
        }

        // 页签路线：飞进「历史」页签、缩到消失，数字逐个累加
        if (got.commits.length > 0 && tabBox !== null) {
          const to = centreOf(tabBox);
          let shown = 0;
          for (let index = 0; index < got.commits.length; index += 1) {
            if (checkpoint()) {
              return;
            }
            const card = got.commits[index];
            if (card === undefined) {
              break;
            }
            const el = makeRowCard(card, 300, from);
            const plan = tabCardPlan(from, to, index);
            el.animate(flyFrames(plan), {
              duration: plan.dur,
              easing: 'cubic-bezier(.35,.1,.55,.9)',
              fill: 'forwards',
            });
            after(plan.dur * PULL_T.landAt, () => {
              if (!still()) {
                return;
              }
              el.remove();
              shown += 1;
              bumpBadge(shown);
            });
            await wait(PULL_T.tabGap);
          }
          await wait(PULL_T.flyTab + PULL_T.tailTab);
          if (checkpoint()) {
            return;
          }
          if (!quiet) {
            pushToast('ok', `已拉取 ${got.commits.length} 条提交`, '没什么可看的？切到「历史」');
          }
        }

        // 标签路线：两片一起飞进左栏标签列
        if (got.tags.length > 0 && tagBox !== null) {
          const to = { x: tagBox.left + tagBox.width / 2, y: tagLandingY(tagBox.top, 0) };
          for (let index = 0; index < got.tags.length; index += 1) {
            if (checkpoint()) {
              return;
            }
            const name = got.tags[index];
            if (name === undefined) {
              break;
            }
            const el = document.createElement('div');
            el.className = 'fly-tag';
            el.textContent = name;
            overlay.appendChild(el);
            const rect = el.getBoundingClientRect();
            el.style.left = `${from.x - rect.width / 2}px`;
            el.style.top = `${from.y - rect.height / 2}px`;
            const target = { x: to.x, y: tagLandingY(tagBox.top, index) };
            const plan = tagCardPlan(from, target, index);
            el.animate(flyFrames(plan), {
              duration: plan.dur,
              easing: 'cubic-bezier(.35,.1,.55,.9)',
              fill: 'forwards',
            });
            after(plan.dur * PULL_T.landAt, () => {
              if (!still()) {
                return;
              }
              el.remove();
              const row = findTagRow(name);
              row?.classList.add('is-new');
              if (row !== null) {
                after(900, () => row.classList.remove('is-new'));
              }
            });
            await wait(PULL_T.tagGap);
          }
          await wait(PULL_T.flyTag + PULL_T.tailTag);
          if (checkpoint()) {
            return;
          }
          if (!quiet) {
            pushToast('ok', `已拉取 ${got.tags.length} 个新标签`, got.tags.join(' · '));
          }
        }

        finish();
      };

      void run();
    },
    [pushToast],
  );

  return { active, play };
}

export { NO_OP, TAB_SCALE };
