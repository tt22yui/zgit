/**
 * 推送按钮的「整束塞入」动效（v0.3.10，v0.4.8 改成真正的一束）。
 *
 * 为什么是「整束」而不是一条一张卡地塞：`git push` 一次连接、把本地领先的对象
 * 打成一个 packfile 发过去，进度里的分子分母是对象数。逐条飞进去会把「一次传输」
 * 演成「N 次传输」—— ahead 一大，动效比真实推送还慢，反而在骗人。
 *
 * **v0.4.8：把「整束」从文案变成事实。** 旧实现是「一张张飞到聚集点、逐张递减、
 * 站住 240ms、再整摞塞入」，错峰 46ms 一张 —— 条数一多，时长线性变长，于是不得不
 * 加一条 `ahead <= 8` 的闸门；超过 8 条就整段不演，9 条时用户什么反馈都没有
 * （v0.4.7 实测踩到）。现在改成：
 *
 *   - **段①**：所有卡片**同一帧出发**，边飞边收拢，终点带 ±2px 叠片 —— 到达即成一摞
 *     （`CONVERGE_MS`，260ms，与条数无关）；
 *   - **段②**：成束 + 短暂停留合并成 110ms，数量由捆上那行字承担，不再靠站住数数；
 *   - **段③**：整摞塞进主按钮中心（`PLUNGE_MS`，290ms），数字**一次归零**。
 *
 * 整段固定约 660ms，9 条与 40 条一样长 —— 所以那个 8 条闸门删掉了。卡片只从
 * **可见行**里取（拿不到 rect 的行自然落选），可见性本身就是「要画几张」的边界；
 * `PUSH_STUFF_CAP` 只是防御，不是节奏上限。
 *
 * v0.3.17（计划第 29 条）：按钮上沿那条槽口亮线删掉了（用户明确说过不要）。
 * 「东西进去了」现在由两件事交代 —— 整颗按钮**泛蓝亮一下**（`is-taken`，320ms 回落，
 * `::after` 只动 opacity）+ **轻沉**（`is-thunk`）。落点取主按钮中心（`stuffMouth`），
 * 不再有「槽口」这个第二参照物。
 *
 * 三条硬约束（改之前先读）：
 *
 * 1. **绝不阻塞推送**：`syncPush()` 与动画同时发起，动画只是「点击 → busy」之间的
 *    过渡。推送 30ms 就回来也照常推送。
 * 2. **不用 React 渲染每一帧**：卡片是 `document.createElement` 出来挂到 `body` 下的
 *    一层浮层里，`transform` 交给 WAAPI。整段只有 2 次 setState（开演 / 归零），
 *    不触发整棵树重渲染。
 * 3. **只画可见部分**：行是虚拟滚动的，滚走了就没有 rect。落选的行不画，
 *    不再像旧实现那样「少一行就整段放弃」；一条都拿不到时才退化成只演捆。
 *
 * v0.3.17 的单条分支（计划第 29 条收口）：「聚集到某处（**如果是一条则没有此步骤**），
 * 并短暂停留」—— 只有**一条**待推送提交时，不建捆、不聚团、不留停留，
 * 那一张卡从自己那一行直接飞进按钮中心（`flyDirect`），总时长也跟着变短。
 *
 * 失败（`settle('fail')`）发生在「塞进去」之前时，卡片朝各自的行淡出 —— 列表里的行
 * 从头到尾没被动过（提交在服务端接受之前确实还在），所以这里不需要「恢复」什么状态，
 * 只把数字交还给 store 的 ahead 就行。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PushOutcome } from '../store';

import { needsBundle } from './commitStuff';
import { dockAnchor } from './motionDock';

/** 一张卡：提交本身 + 它在列表里的那一行（起点靠它实测）。 */
export type PushStuffCard = { hash: string; msg: string; row: HTMLElement };

export type PushStuffSession = {
  /** 动效是否真的接管了按钮（false 时调用方按老样子走，不必 settle） */
  active: boolean;
  /** 推送结果回来时告诉动效怎么收尾；resolve 表示动效已经彻底收干净 */
  settle: (outcome: PushOutcome) => Promise<void>;
};

export interface PushStuffInput {
  /** 能画出来的那些（只含可见行，可能少于 `total`；见文件头第 3 条） */
  cards: PushStuffCard[];
  /** 待推送**真实总数**（= 后端 ahead）。捆上和数字都用它，不用 `cards.length` */
  total: number;
  split: HTMLElement;
  button: HTMLElement;
}

/**
 * 一次最多建几张卡。这是**防御**，不是节奏上限。
 *
 * 卡片只从可见行里取，1440×900 的窗口也就十几行，正常永远碰不到这个数。
 * 它挡的是「后端 ahead 与 unpushed 标记同时出错」这类脏数据 —— 真撞上了，
 * 也宁可少画几张，不要在建 DOM 时把主线程拖住。
 */
export const PUSH_STUFF_CAP = 32;

const CARD_W = 300;
const CARD_H = 28;
/**
 * 一束收拢：所有卡片**同一帧**出发（v0.4.8）。
 *
 * 与旧实现的差别只有「要不要一张张排队」：这里没有任何逐张错峰，所以条数再多，
 * 这一段也不会变长。终点的 ±2px 叠片让它们到达时就是一摞，省掉了第二段「再收拢」。
 */
const CONVERGE_MS = 260;
/** 成束 + 短暂停留合并成的一段。**必须 ≥ 捆的弹出时长**，否则塞入会把弹出截断。 */
const PACK_MS = 160;
/** 无来源行时：一束在按钮下沿冒出来（v0.4.8 降级态） */
const CONDENSE_POP_MS = 150;
/** 无来源行时：从按钮下沿缩进按钮 —— 短距离，不跨屏 */
const CONDENSE_PLUNGE_MS = 180;
const PLUNGE_MS = 290;
/**
 * 单条直飞（v0.3.17 · 计划第 29 条的单条分支）：只有**一条**待推送提交时，
 * 不聚团、不建捆、不留停留，那一张卡从自己那一行直接飞进按钮中心。
 *
 * `PLUNGE_MS` 是「整摞压进去」那一段；单条是一段连续的长距离飞行（起点是列表里的行），
 * 所以略长一点、但整轮总时长明显更短（少了 `COLLECT_MS` 的收拢与 190ms 的停留）。
 */
const SINGLE_MS = 340;

const NO_SESSION: PushStuffSession = { active: false, settle: async () => {} };

/**
 * 摞的落点 = **主按钮中心**（v0.3.17 · 计划第 29 条）。
 *
 * 删掉槽口之后不再有第二个参照物：原来那 4px 的「停在按钮上沿之外」是为了不压住
 * 槽口亮线，现在整颗按钮泛光，「正中」才是它该去的地方。抽成纯函数是为了让
 * 「落点 = 中心、差 0px」这条能被单测钉住（jsdom 量不出布局，但几何公式可以）。
 */
export function stuffMouth(rect: { left: number; top: number; width: number; height: number }): {
  x: number;
  y: number;
} {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function canAnimate(): boolean {
  // jsdom 没有 WAAPI：单测里点到推送按钮时直接降级，不去碰几何
  return typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function cardNode(overlay: HTMLElement, card: PushStuffCard): HTMLElement {
  const rect = card.row.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'ps-card';
  el.style.left = `${rect.left + 8}px`;
  el.style.top = `${rect.top + (rect.height - CARD_H) / 2}px`;
  el.style.width = `${Math.min(CARD_W, Math.max(180, window.innerWidth - 32))}px`;
  el.style.height = `${CARD_H}px`;

  const dot = document.createElement('span');
  dot.className = 'ps-dot';
  const msg = document.createElement('span');
  msg.className = 'ps-msg';
  // 提交信息来自仓库，绝不当 HTML 拼
  msg.textContent = card.msg;
  const hash = document.createElement('span');
  hash.className = 'ps-hash';
  hash.textContent = card.hash.slice(0, 7);
  el.append(dot, msg, hash);
  overlay.appendChild(el);
  return el;
}

function bundleNode(total: number, pile: { x: number; y: number }): HTMLElement {
  const el = document.createElement('div');
  el.className = 'ps-bundle';
  el.style.left = `${pile.x - 66}px`;
  el.style.top = `${pile.y - 16}px`;
  const num = document.createElement('b');
  num.textContent = String(total);
  /* 必须包一层：`.ps-bundle` 是 grid，直接塞 `<b>` + 文本节点会被拆成两行 */
  const label = document.createElement('span');
  label.append(num, document.createTextNode(' 个提交'));
  el.appendChild(label);
  return el;
}

/**
 * 一束收拢的帧（v0.4.8 段①）。
 *
 * 与旧 `flyTo` 的区别：**没有 `duration` 参数、没有逐张错峰** —— 所有卡片用同一个
 * 时长同时起飞，条数再多也不会把这一段拖长。终点带 ±2px 叠片，到达时就是一摞。
 */
function convergeTo(el: HTMLElement, tx: number, ty: number, index: number): void {
  const box = el.getBoundingClientRect();
  const dx = tx - (box.left + box.width / 2);
  const dy = ty - (box.top + box.height / 2);
  /* 弧顶的 ±4px 抖动：十几张同时飞时，纯同步的位移会读成「整列一起平移」 */
  const wobble = (index % 3) * 4;
  el.animate(
    [
      { transform: 'translate(0,0) scale(1)', opacity: 0, offset: 0 },
      {
        transform: `translate(${(dx * 0.12).toFixed(2)}px, ${(dy * 0.1 - 4).toFixed(2)}px) scale(.99)`,
        opacity: 1,
        offset: 0.16,
        easing: 'cubic-bezier(.3,.6,.5,1)',
      },
      {
        transform: `translate(${(dx * 0.62).toFixed(2)}px, ${(dy * 0.6 - 14 - wobble).toFixed(2)}px) scale(.96)`,
        opacity: 1,
        offset: 0.62,
        easing: 'cubic-bezier(.45,.04,.7,.3)',
      },
      { transform: `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(.94)`, opacity: 1, offset: 1 },
    ],
    { duration: CONVERGE_MS, fill: 'forwards' },
  );
}

/**
 * 单条：从**它自己那一行**直接飞进按钮中心（v0.3.17 · 计划第 29 条的单条分支）。
 *
 * 多条那套是「先横向收拢到第一条那行 → 打包成捆 → 站住 190ms → 再压进按钮」。
 * 只有一条时照搬会演成「自己飞到自己身上、再站住一下」，等于假批量 ——
 * 规范原话：「聚集到某处（**如果是一条则没有此步骤**），并短暂停留」。
 * 所以这里只留一条弧线：起点 = 行，终点 = 按钮中心，末段压扁成 `.18/.06`
 * （与多条终态同一套缩放口径，落在按钮里不会留一块方块）。
 */
function flyDirect(el: HTMLElement, tx: number, ty: number, duration: number): void {
  const box = el.getBoundingClientRect();
  const dx = tx - (box.left + box.width / 2);
  const dy = ty - (box.top + box.height / 2);
  el.animate(
    [
      { transform: 'translate(0px, 0px) scale(.96)', opacity: 0, offset: 0 },
      {
        transform: `translate(${(dx * 0.1).toFixed(2)}px, ${(dy * 0.06 - 16).toFixed(2)}px) scale(1)`,
        opacity: 1,
        offset: 0.16,
        easing: 'cubic-bezier(.3,.6,.5,1)',
      },
      {
        transform: `translate(${(dx * 0.66).toFixed(2)}px, ${(dy * 0.6 - 26).toFixed(2)}px) scale(.66)`,
        opacity: 1,
        offset: 0.66,
        easing: 'cubic-bezier(.45,.04,.7,.3)',
      },
      {
        transform: `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(.18,.06)`,
        opacity: 0,
        offset: 1,
      },
    ],
    { duration, fill: 'forwards' },
  );
}

export function usePushStuff(): {
  /** 动效占着按钮（这时按钮上的数字由 `shown` 说了算，忙碌文案暂时让位） */
  active: boolean;
  /** 动效期间要显示的数字；null = 按 store 的 ahead 画 */
  shown: number | null;
  play: (input: PushStuffInput) => PushStuffSession;
} {
  const [state, setState] = useState<{ active: boolean; shown: number | null }>({
    active: false,
    shown: null,
  });

  const mounted = useRef(true);
  const activeRef = useRef(false);
  const timers = useRef<number[]>([]);
  const overlayRef = useRef<HTMLElement | null>(null);
  const finishRef = useRef<(() => void) | null>(null);
  const flashTimer = useRef<number | null>(null);
  /**
   * 「动效进行中窗口变了 → 体面收场」那个一次性监听的摘钩。
   *
   * `{ once: true }` 只保证**触发时**自动摘；没触发它就一直挂着 —— 所以每条收场路径
   * （`cleanup()` / 卸载）都必须显式摘一次，否则下一轮点击会在上一轮的闭包里跑。
   */
  const cancelOff = useRef<(() => void) | null>(null);

  const clearTimers = useCallback(() => {
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current = [];
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimers();
      overlayRef.current?.remove();
      overlayRef.current = null;
      if (flashTimer.current !== null) {
        window.clearTimeout(flashTimer.current);
        flashTimer.current = null;
      }
      // 中断监听不能留到下一轮
      cancelOff.current?.();
      cancelOff.current = null;
      // 还挂着的 settle 要放行，否则调用方的 await 永远不返回
      finishRef.current?.();
      finishRef.current = null;
      activeRef.current = false;
    };
  }, [clearTimers]);

  const play = useCallback((input: PushStuffInput): PushStuffSession => {
    if (activeRef.current || !canAnimate() || prefersReducedMotion()) {
      return NO_SESSION;
    }
    /*
     * v0.4.8：这里**不再**要求 `cards.length === total`。
     *
     * 旧实现用这条等式当「日志齐了没有」的判据，代价是「少一行就整段不演」，
     * 再叠上 8 条闸门，9 条时连按钮回执都没有。现在卡片只从可见行里取，
     * 少于 total 是正常状态：捆和数字都按 `total` 走（见文件头第 3 条）。
     *
     * 仍然挡掉两种脏数据：没有待推提交（`total <= 0`），以及卡片比总数还多。
     */
    if (input.total <= 0 || input.cards.length > input.total) {
      return NO_SESSION;
    }

    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        timers.current.push(window.setTimeout(resolve, ms));
      });

    const after = (ms: number, fn: () => void): void => {
      timers.current.push(window.setTimeout(fn, ms));
    };

    let result: PushOutcome | null = null;
    // 用函数读，别让 TS 把「上一次 if 已经排除 fail」的收窄固化成误报 ——
    // `result` 会在 await 之间被 settle() 改写，静态分析看不到这一层。
    const failed = (): boolean => result === 'fail';
    const doneEarly = (): boolean => result === 'ok';
    /** 动效是否已经收干净（settle 晚到时据此决定要不要补一下成功/失败底色） */
    let done = false;
    let resolveFinished: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    finishRef.current = resolveFinished;

    activeRef.current = true;
    setState({ active: true, shown: input.total });

    const split = input.split;

    const flash = (cls: string): void => {
      split.classList.add(cls);
      if (flashTimer.current !== null) {
        window.clearTimeout(flashTimer.current);
      }
      flashTimer.current = window.setTimeout(() => {
        split.classList.remove(cls);
        flashTimer.current = null;
      }, 620);
    };

    /*
     * 整颗按钮「接住了」的回执（v0.3.17：取代原来那条槽口亮线）。
     *
     * 类挂在 `.tool-split` 上，`::after` 那层只动 opacity（见 `styles.css`），
     * 所以**不会**和 `is-thunk` 的 `animation: psThunk` 抢同一个属性。
     * 先摘类 + 读一次布局：连续两次落点才会每次都重新播。
     */
    const taken = (): void => {
      split.classList.remove('is-taken');
      void split.offsetWidth;
      split.classList.add('is-taken');
    };

    const cleanup = (): void => {
      clearTimers();
      overlayRef.current?.remove();
      overlayRef.current = null;
      split.classList.remove('is-stuffing', 'is-thunk', 'is-taken');
      // 源行恢复（段① 的「从原处飞出」只在这几秒里降一档，行本身始终在列表里）
      input.cards.forEach(({ row }) => row.classList.remove('is-src-out'));
      // 中断监听随收场一起摘（正常跑完也必须摘，见 `cancelOff` 的注释）
      cancelOff.current?.();
      cancelOff.current = null;
      activeRef.current = false;
      if (mounted.current) {
        setState({ active: false, shown: null });
      }
      resolveFinished();
      finishRef.current = null;
    };

    /**
     * 窗口在动效中途变过 → **体面收场**，不再追几何。
     *
     * 为什么追不上：所有落点（聚集点 `pile`、按钮中心 `mouth`）都是起手那一刻量的，
     * 而 WAAPI 的 keyframes 里是写死的 px。resize 既不取消动画也不重算，硬追只能
     * 每段重起一次（会跳），错位量还是「Δ宽度/2」这个量级。所以这里只做两件事：
     * 把**已经知道的结果**用按钮底色补上、把浮层收干净 —— 与「演完」同一个出口
     * （`done = true` + `cleanup()`），`settle()` 因此照常放行。
     */
    const finishEarly = (): void => {
      const known = failed() ? 'is-rejected' : doneEarly() ? 'is-stuffed' : null;
      done = true;
      cleanup();
      if (known !== null) {
        flash(known);
      }
    };

    /** 失败：卡片朝各自的行淡出。列表本身没被改过，所以不需要「恢复」行。 */
    const bail = async (nodes: Array<{ el: HTMLElement; card: PushStuffCard }>): Promise<void> => {
      nodes.forEach(({ el, card }) => {
        const row = card.row.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const dx = row.left + row.width / 2 - (box.left + box.width / 2);
        const dy = row.top + row.height / 2 - (box.top + box.height / 2);
        const from = window.getComputedStyle(el).transform;
        el.animate(
          [
            { transform: from, opacity: 1 },
            { transform: `translate(${dx}px, ${dy}px) scale(.92)`, opacity: 0 },
          ],
          { duration: 300, easing: 'cubic-bezier(.4,.1,.3,1)', fill: 'forwards' },
        );
      });
      flash('is-rejected');
      await wait(310);
      cleanup();
    };

    /*
     * 落点那一刻的回执（单条 / 多条共用）：整颗按钮泛光一次（`is-taken`）+ 轻沉
     * （`is-thunk`）。**起手就亮像是自己先动了**，所以只在「东西到嘴里」那一帧放。
     */
    const land = (): void => {
      taken();
      split.classList.add('is-thunk');
      after(170, () => split.classList.remove('is-thunk'));
    };

    const run = async (): Promise<void> => {
      const overlay = document.createElement('div');
      overlay.className = 'push-stuff';
      document.body.appendChild(overlay);
      overlayRef.current = overlay;

      /*
       * 动效进行中窗口变了（拖边 / 最大化 / 还原 / 跨显示器 DPI）→ 体面收场。
       *
       * 下面所有落点都是这一帧量的，keyframes 里是写死的 px；resize 不会取消动画，
       * 也不会重算 —— 继续演下去就是「捆飞向一个已经不存在的按钮中心」。所以只记一个
       * 标志，在每个 `await wait(...)` 之后检查，命中就 `finishEarly()`（见上面的注释）。
       */
      let cancelled = false;
      const onResize = (): void => {
        cancelled = true;
      };
      window.addEventListener('resize', onResize, { once: true, passive: true });
      cancelOff.current = () => window.removeEventListener('resize', onResize);
      /** 每个 `await` 之后的统一检查点：窗口变过就先收场再退出 */
      const stopped = (): boolean => {
        if (!cancelled) {
          return false;
        }
        finishEarly();
        return true;
      };

      split.classList.add('is-stuffing');

      /*
       * 收拢点 = **底部消息提示的正上方**（v0.4.7 统一，见 `hooks/motionDock.ts`）。
       *
       * 原来是「第一条待推送提交那行」—— 但那行本身就是卡片起飞的地方，
       * 于是「收拢」这一步在原地完成，看着像什么都没发生。搬到统一聚集点之后，
       * 五套动作的第②段落在同一个位置，也才有地方「短暂停留」给人看清「一共几条」。
       */
      const pile = dockAnchor(CARD_H);
      const mouth = stuffMouth(input.button.getBoundingClientRect());

      /*
       * 段①：源行**降一档**（不是收缩）。
       *
       * 提交那边源行会缩到 0 —— 那些文件真的离开了暂存区；推送不一样：这些提交
       * 推送成功后**仍然在历史列表里**（只是不再标「未推送」），把行缩没等于谎报
       * 一次「数据少了」。所以这里只降不透明度，让「飞出去的是副本」看得出来。
       *
       * **降档只活到卡片离开行**（v1.1.6 修「段③ 整片列表黑一下」）。
       *
       * 原来一直挂到 `cleanup()`：卡片正好压在行上，段①/② 里看不出；等卡片聚成一束、
       * 段③ 往按钮里压的时候列表整个露出来 —— 一片 55% 的暗行（深色主题上就是「提交
       * 黑了一下」），收尾再淡回 100%，读起来像这些提交被删了一半又长回来。
       * 可它们推完仍然在列表里，没有任何理由陪着动效暗 0.7 秒。
       *
       * 现在只留「卡片起飞」那一眼：`CONVERGE_MS * 0.55`（≈140ms，卡片早已离开行）
       * 之后逐行恢复，错峰 10ms —— 段② 结束时（≈420ms）已是满浓度，段③ 干净。
       * **单条不挂**：只有一行时没有「一堆副本」要区分，暗 340ms 再亮回来就是纯闪一下
       * （与 `useAllStuff` 推送所有的单条分支同一口径）。
       */
      const single = !needsBundle(input.total);
      if (!single) {
        input.cards.forEach(({ row }, index) => {
          row.classList.add('is-src-out');
          after(CONVERGE_MS * 0.55 + index * 10, () => row.classList.remove('is-src-out'));
        });
      }

      const nodes = input.cards.map((card) => ({ card, el: cardNode(overlay, card) }));

      /*
       * 无来源行（v0.4.8 降级态）。
       *
       * 什么时候走到这里：「变更」视图里 `App.tsx` 把 `HistoryList` 整个卸载了，
       * 一条 `.hist-row` 都查不到；或者用户滚到历史深处，可见区里没有待推提交。
       *
       * **不跨屏飞**：底部聚集点正上方是 toast 的位置，凭空冒出的一捆会被读成一条
       * 消息；而且从屏幕正中斜穿到右上角，在变更视图里抢的是文件列表的戏。
       * 这里改成「按钮下沿冒出来 → 缩进按钮」：距离短、不离开按钮周边，
       * 语义是「本地有一束待推的东西」，不需要来源行来解释。
       */
      if (nodes.length === 0) {
        const near = { x: mouth.x, y: mouth.y + 34 };
        const only = bundleNode(input.total, near);
        overlay.appendChild(only);
        only.animate(
          [
            { opacity: 0, transform: 'translateY(8px) scale(.62)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' },
          ],
          { duration: CONDENSE_POP_MS, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' },
        );
        await wait(CONDENSE_POP_MS * 0.9);
        if (stopped()) {
          return;
        }
        if (failed()) {
          await bail([]);
          return;
        }
        after(CONDENSE_PLUNGE_MS * 0.7, land);
        only.animate(
          [
            { transform: 'translateY(0) scale(1)', opacity: 1 },
            { transform: 'translateY(-14px) scale(.7,.62)', opacity: 1, offset: 0.6 },
            { transform: `translateY(${-(mouth.y - near.y)}px) scale(.4,.06)`, opacity: 0 },
          ],
          { duration: CONDENSE_PLUNGE_MS, easing: 'cubic-bezier(.5,.05,.85,.4)', fill: 'forwards' },
        );
        after(CONDENSE_PLUNGE_MS * 0.5, () => {
          if (mounted.current) {
            setState({ active: true, shown: 0 });
          }
        });
        await wait(CONDENSE_PLUNGE_MS + 30);
        if (stopped()) {
          return;
        }
        const condenseFinal = failed() ? 'is-rejected' : doneEarly() ? 'is-stuffed' : null;
        done = true;
        cleanup();
        if (condenseFinal !== null) {
          flash(condenseFinal);
        }
        return;
      }

      /*
       * 单条：不聚团、不建捆、不留停留（规范：「聚集到某处（**如果是一条则没有此步骤**），
       * 并短暂停留」）。一条提交先「收拢到第一条那行」再打一个写着「1 个提交」的捆、
       * 还站住 190ms —— 那是把一次推送演成假批量，而且单条时「第一条那行」就是它自己。
       *
       * 收尾**必须和多条那段完全一致**：`done = true` + `cleanup()` 才会 resolve
       * `finished`（`settle()` 的 await 靠它放行），`flash()` 负责 is-stuffed /
       * is-rejected，数字由 `cleanup()` 交还 store。单条时「推送先回来」（`doneEarly`）
       * 更常见，但快路径只影响「要不要一张张飞」，不影响收尾。
       */
      if (single) {
        const node = nodes[0];
        if (node === undefined) {
          cleanup();
          return;
        }
        if (failed()) {
          await bail(nodes);
          return;
        }
        flyDirect(node.el, mouth.x, mouth.y, SINGLE_MS);
        after(SINGLE_MS * 0.78, land);
        // 数字：1 → 0，落在飞行的 60% 处（那会儿卡片已经缩成一小片）
        after(SINGLE_MS * 0.6, () => {
          if (mounted.current) {
            setState({ active: true, shown: 0 });
          }
        });
        await wait(SINGLE_MS + 30);
        if (stopped()) {
          return;
        }
        /*
         * 失败在飞行途中才回来：卡片**朝自己那一行弹回去**（`bail`）—— 和多条那套
         * 「塞进去之前发现失败就退回」同一个语义。落点已经缩没了，所以 bail 的
         * 「淡出 + 滑回行上」读起来是「东西没进去」。
         */
        if (failed()) {
          await bail(nodes);
          return;
        }
        const singleFinal = doneEarly() ? 'is-stuffed' : null;
        done = true;
        cleanup();
        if (singleFinal !== null) {
          flash(singleFinal);
        }
        return;
      }

      /*
       * 段①：一束收拢（v0.4.8）。
       *
       * 不是「一张张排到摞上」，而是**同一帧全部出发**、边飞边收拢，终点按 index
       * 错开 ±2px / 1.4px —— 到达时已经是一摞。所以条数再多，这一段也是 260ms。
       *
       * `nodes.length === 0` 时（滚在历史深处、可见区里没有待推提交）不画卡片，
       * 直接让捆从聚集点冒出来再塞进去 —— 保住「点到了」的回执，不再整段放弃。
       */
      nodes.forEach(({ el }, index) => {
        convergeTo(el, pile.x + (index % 2 === 0 ? -2 : 2), pile.y - index * 1.4, index);
      });

      await wait(CONVERGE_MS);
      if (stopped()) {
        return;
      }
      if (failed()) {
        await bail(nodes);
        return;
      }

      const bundle = bundleNode(input.total, pile);
      overlay.appendChild(bundle);
      // 摞起来的卡片被「打包」进捆里：淡掉，别在捆的边角露出几片 10px 高的细条
      nodes.forEach(({ el }) => {
        el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: PACK_MS, easing: 'linear', fill: 'forwards' });
      });
      bundle.animate(
        [
          { opacity: 0, transform: 'scale(.6) translateY(6px)' },
          { opacity: 1, transform: 'scale(1) translateY(0)' },
        ],
        { duration: PACK_MS, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' },
      );
      /*
       * 段②：成束 + 短暂停留合成一段（v0.4.8）。
       *
       * 旧实现是「建捆 → 站住 240ms → 再飞」，那 240ms 的作用是让人数清「一共几条」。
       * 一束收拢之后数量由捆上那行字承担，站住就没有意义了；110ms 只留给「捆弹出来」
       * 这一下被看清，然后立刻走。省下的 130ms 正好抵消段①从 440ms 缩到 260ms 的差额。
       */
      await wait(PACK_MS);
      if (stopped()) {
        return;
      }

      if (failed()) {
        await bail(nodes);
        return;
      }

      // 塞：整摞压进按钮中心。落点那一刻才泛光 / 沉按钮 —— 起手就亮像是自己先动了
      const dx = mouth.x - pile.x;
      const dy = mouth.y - pile.y;
      after(PLUNGE_MS * 0.78, land);
      bundle.animate(
        [
          { transform: 'translate(0,0) scale(1)', opacity: 1 },
          { transform: `translate(${dx * 0.45}px, ${dy * 0.45}px) scale(.82,.62)`, opacity: 1, offset: 0.45 },
          { transform: `translate(${dx * 0.92}px, ${dy * 0.92}px) scale(.55,.16)`, opacity: 0.8, offset: 0.8 },
          { transform: `translate(${dx}px, ${dy}px) scale(.4,.06)`, opacity: 0 },
        ],
        { duration: PLUNGE_MS, easing: 'cubic-bezier(.5,.05,.85,.4)', fill: 'forwards' },
      );
      /*
       * 数字**一次归零**（v0.4.8）。
       *
       * 旧实现按 total 排 N 个定时器逐个递减 —— 8 条时每 21ms 跳一次，本来就是糊影，
       * 20 条会变成每 8ms 跳一次。更重要的是语义：一次 push 就是一个 packfile，
       * 演成「N 次递减」等于把一次传输画成 N 次。落在 45% 处：捆已经缩成一小片，
       * 压不住按钮上那行字，也还看得出「是它带走的」。
       */
      after(PLUNGE_MS * 0.45, () => {
        if (mounted.current) {
          setState({ active: true, shown: 0 });
        }
      });

      await wait(PLUNGE_MS + 30);
      if (stopped()) {
        return;
      }
      /*
       * 这一帧的底色只反映**已经知道**的结果：推送还没回来就先不闪成功 ——
       * 闪了再失败，等于替服务端先答应了一次。结果晚到的话由 settle() 补。
       */
      const final = failed() ? 'is-rejected' : doneEarly() ? 'is-stuffed' : null;
      done = true;
      cleanup();
      if (final !== null) {
        flash(final);
      }
    };

    void run();

    return {
      active: true,
      settle: async (outcome: PushOutcome) => {
        if (result === null) {
          result = outcome;
        }
        if (done && (outcome === 'ok' || outcome === 'fail')) {
          flash(outcome === 'ok' ? 'is-stuffed' : 'is-rejected');
        }
        await finished;
      },
    };
  }, [clearTimers]);

  return { active: state.active, shown: state.shown, play };
}
