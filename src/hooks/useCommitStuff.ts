/**
 * ZGit · 「提交入袋」动效（v0.3.17 · 计划第 26 条）。
 *
 * 原型：`prototype/commit-stuff-anim.html`（终版）。几何与时序在 `hooks/commitStuff.ts`
 * （纯函数 + 单测）；这里只做编排：起飞 → 收拢 → 打包 → 压入 → 落定 / 退回。
 *
 * 与 `usePushStuff` 的差别（计划原话：别把两个 hook 合成一个巨型 hook）：
 * 1. **目的地按结果分流**：A 提交 → 「历史」页签（只作落点）；B 提交并推送 → 推送按钮；
 * 2. 这里**自己调提交**（`input.run`），因为它必须和动画并行：`git commit` 常常
 *    比动画快，动画不能等它，也不能替它圆谎 —— 结局只认 `run()` 的返回值；
 * 3. 失败要「弹回 + 散回各行」，推送那套是「卡片朝各自的行淡出」，形状不同。
 *
 * 三条硬约束（与推送同款）：
 * - **绝不阻塞提交**：`run()` 与动画同时发起，动画只是「点击 → 结果」之间的过渡；
 * - **不用 React 渲染每一帧**：卡片是 `document.createElement` 出来挂在 `body` 下的
 *   浮层里，`transform` 交给 WAAPI；
 * - **拿不到几何就不演**：行被虚拟滚动滚走 / 没有 WAAPI / `prefers-reduced-motion` /
 *   文案在输入框里**折行**（v0.3.17 收口：折行时卡片左缘的物理上限不够，见 `play`
 *   里 `wrapped` 那段）—— 直接从「结果态」开始（弹提示 + 行展开），不生成任何卡片。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAppStore, type CommitOutcome } from '../store';

import {
  BUNDLE_BREATH,
  COMMIT_T,
  fanOffset,
  FILE_CARD,
  fileCardBox,
  flightPlan,
  flyCountOf,
  isMessageWrapped,
  needsBundle,
  raisePileAbove,
  type CommitDestKind,
  type FlightPlan,
} from './commitStuff';
import { bundleAt, dockAnchor } from './motionDock';

/** 一次动效的输入。全部是**实测 DOM**，不写死坐标。 */
export interface CommitStuffInput {
  /** 已暂存的文件行（含第 9 张之后：它们不飞，但要一起淡成占位） */
  rows: HTMLElement[];
  /** 提交主按钮（按下回执 / 成功闪底 / 失败泛红都在它身上） */
  button: HTMLElement;
  /** 提交信息输入框（摞的 y 基准） */
  message: HTMLElement | null;
  /** 「未暂存」组头（摞不许盖住它；没有未暂存时传 null） */
  unstagedHead: HTMLElement | null;
  /** A 支落点：「历史」页签 */
  historyTab: HTMLElement | null;
  /** B 支落点：推送分段按钮 */
  pushSplit: HTMLElement | null;
  /** 真正执行提交（`store.commitChanges`）。返回结局，动画据此收尾或退回。 */
  run: () => Promise<CommitOutcome>;
}

/** 这一条播报的存活时长（原型 2.6s；宿主的 3.5s 是全局常量，见 `receipt`）。 */
const TOAST_MS = 2600;

/**
 * 把刚 push 的那条 toast 在 `ms` 之后收掉。
 *
 * 为什么不在 toast 系统上加「单条时长」：那要给 `ToastItem` / `pushToast` / 宿主三处
 * 加字段，而这里只有这一条需要更短。读一次 state 拿最新 id 就够了（`pushToast` 是同步
 * 追加的，id 自增）。
 */
function dismissLatestToastAfter(ms: number): void {
  const latest = useAppStore.getState().toasts.at(-1);
  if (latest === undefined) {
    return;
  }
  window.setTimeout(() => {
    useAppStore.getState().dismissToast(latest.id);
  }, ms);
}

/** 卡片在摞上的位置与它自己那一行的位移（位移全部走 transform）。 */
interface CardHandle {
  el: HTMLElement;
  ox: number;
  oy: number;
  rot: number;
  dx: number;
  dy: number;
}

/** jsdom 没有 WAAPI：单测里直接走「结果态」分支，不去碰几何。 */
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

/* ------------------------------------------------------------------ *
 * 折行测量（v0.3.17 · 计划第 26 条收口的第二刀）
 *
 * 为什么需要**两**套判据：
 * 1. `isMessageWrapped(scrollHeight, clientHeight)`（`hooks/commitStuff.ts`，纯函数）——
 *    只在文案**撑出可视区**时才成立。提交框的输入框是固定高：窄窗 52px（≈2 行）时
 *    两行文案就溢出，够用；但 `.detail` 下是 76px（≈4 行），**两行文案放得下、
 *    一点都不溢出**，这条判据给不出答案 —— 而那正是「卡片切到第二行」的那个档。
 * 2. 于是主路径改成**离屏镜像真量行数**：把输入框的排版条件（字体 / 字距 / 断行）
 *    抄到一个隐藏 `div` 上，宽度取输入框的**内容宽**，量「整段文案的高度 ÷ 单字高度」。
 *    它是「点提交那一刻」跑一次的一次性测量，不进 render、不进输入回调。
 *
 * 两者不是二选一：镜像量不出来时（字体没落地、`offsetHeight` 为 0、内容宽为 0 ——
 * jsdom 与极端样式都属于这一类）**退回**纯函数那套旧口径，宁可少判一次折行，
 * 也不要因为量不到就把动效全掐掉。
 * ------------------------------------------------------------------ */

/** 镜像节点的类名（单测据此桩 `offsetHeight`；不进样式表，样式全写在行内）。 */
const MIRROR_CLASS = 'cs-measure';

/** 单行探针：一个全角字，在任何字体下都恰好占一个行盒。 */
const LINE_PROBE = '中';

/** 复用的镜像节点（量完清空内容；不每次提交都往 DOM 里堆一个）。 */
let mirrorNode: HTMLDivElement | null = null;

/**
 * 取（或首次创建）离屏镜像节点。
 *
 * 行内样式而不是 `styles.css` 里的一条规则：它只在测量的几微秒里存在意义，
 * 写进样式表反而要担心「以后谁把它改成 `display: none`」（那样量出来永远是 0）。
 * `box-sizing: content-box` + 无内外边距，`offsetHeight` 才是**纯内容高**，
 * 不含输入框那 8px 上下内边距 —— 否则 1 行的确会量成「1 行 + 16px」。
 */
function mirrorNodeOf(): HTMLDivElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  if (mirrorNode !== null && mirrorNode.isConnected) {
    return mirrorNode;
  }
  const node = document.createElement('div');
  node.className = MIRROR_CLASS;
  node.setAttribute('aria-hidden', 'true');
  node.style.cssText = [
    'position: absolute',
    // 两个方向都挪出屏外：绝对定位元素照样会撑大清滚区（`top: 0` 时一段长文案
    // 就能把窗口顶出一条竖向滚动条），负向偏移不会
    'left: -9999px',
    'top: -9999px',
    'visibility: hidden',
    'pointer-events: none',
    'white-space: pre-wrap',
    'margin: 0',
    'padding: 0',
    'border: 0',
    'box-sizing: content-box',
  ].join(';');
  document.body.appendChild(node);
  mirrorNode = node;
  return node;
}

/** 把输入框的排版条件抄到镜像上，量 `text` 在这个宽度下的**内容高**。 */
function mirrorHeightOf(
  style: CSSStyleDeclaration,
  text: string,
  width: number,
): number {
  const node = mirrorNodeOf();
  if (node === null || width <= 0) {
    return 0;
  }
  node.style.width = `${width}px`;
  node.style.fontFamily = style.fontFamily;
  node.style.fontSize = style.fontSize;
  node.style.fontWeight = style.fontWeight;
  node.style.fontStyle = style.fontStyle;
  node.style.lineHeight = style.lineHeight;
  node.style.letterSpacing = style.letterSpacing;
  node.style.wordSpacing = style.wordSpacing;
  node.style.textTransform = style.textTransform;
  // 输入框默认会把长单词断开，镜像得跟上，否则一行汉字之外的场景会量少一行
  node.style.overflowWrap = style.overflowWrap === '' ? 'break-word' : style.overflowWrap;
  node.style.wordBreak = style.wordBreak;
  node.textContent = text;
  const height = node.offsetHeight;
  node.textContent = '';
  return height;
}

/**
 * 文案在输入框里折行了吗（DOM 版，主路径）。
 *
 * 口径：`整段高度 > 单字高度 × 1.5` 即 ≥2 行。用**单字高度**当基准而不是
 * `getComputedStyle().lineHeight`：后者在 `line-height: normal` 时是关键字
 * （`parseFloat` 得 NaN），而这里必须对「任何继承来的排版」都成立 —— 一个字量一次
 * 比解析关键字稳，且天然跟镜像用同一套字体。
 *
 * 量不出来（内容宽 0 / 镜像高 0）时退回 `isMessageWrapped` 那套旧口径（见本段开头的
 * 「为什么需要两套判据」）。
 */
export function measureWrapped(field: HTMLTextAreaElement): boolean {
  const value = field.value;
  if (value === '') {
    return false;
  }
  if (typeof getComputedStyle !== 'function') {
    return isMessageWrapped(field.scrollHeight, field.clientHeight);
  }
  const style = getComputedStyle(field);
  const paddingLeft = Number.parseFloat(style.paddingLeft);
  const paddingRight = Number.parseFloat(style.paddingRight);
  const width =
    field.clientWidth -
    (Number.isFinite(paddingLeft) ? paddingLeft : 0) -
    (Number.isFinite(paddingRight) ? paddingRight : 0);
  const oneLine = mirrorHeightOf(style, LINE_PROBE, width);
  const actual = mirrorHeightOf(style, value, width);
  if (oneLine > 0 && actual > 0) {
    return actual > oneLine * 1.5;
  }
  return isMessageWrapped(field.scrollHeight, field.clientHeight);
}

/**
 * transform 的唯一出口：顺序固定 `translate → scale → rotate`。
 *
 * 各处手写字符串时顺序一旦不一致，动画中途就会「翻面」（rotate 先于 translate
 * 时，位移会被一起转走）。
 */
function tf(x: number, y: number, sx: number, sy: number, rot: number): string {
  return `translate(${x.toFixed(2)}px,${y.toFixed(2)}px) scale(${sx.toFixed(3)},${sy.toFixed(3)}) rotate(${rot.toFixed(2)}deg)`;
}

/**
 * 从暂存行里读出「文件名 + 增删数」。
 *
 * 不自己造数字：`.chg-row` 里 `.n .a` / `.n .d` 就是后端给的 numstat，
 * 卡片上照抄它 —— 编一个 +0 −0 上去等于在大号卡片上撒谎。
 */
function readRowSummary(row: HTMLElement): { name: string; add: string; del: string } {
  const path = row.querySelector('.p')?.textContent ?? row.textContent ?? '';
  const addNode = row.querySelector('.n .a');
  const delNode = row.querySelector('.n .d');
  return {
    // 卡片只有 200px：取末段文件名，长路径留在列表里
    name: path.trim().split(/[\\/]/).filter((part) => part !== '').pop() ?? path.trim(),
    add: addNode?.textContent ?? '',
    del: delNode?.textContent ?? '',
  };
}

/** 文件卡：左侧那道 2px 内阴影用行自己的颜色，读起来是「从那一行来的」。 */
function fileCardNode(card: CardHandle, file: { name: string; add: string; del: string }): HTMLElement {
  const el = card.el;
  el.className = 'cs-card cs-file';
  const name = document.createElement('span');
  name.className = 'fc-name';
  name.textContent = file.name;
  const num = document.createElement('span');
  num.className = 'fc-n';
  if (file.add !== '') {
    const add = document.createElement('span');
    add.className = 'a';
    add.textContent = file.add;
    num.appendChild(add);
  }
  if (file.del !== '') {
    const del = document.createElement('span');
    del.className = 'd';
    del.textContent = file.del;
    num.appendChild(del);
  }
  el.append(name, num);
  return el;
}

/**
 * 单条直飞的帧（v0.3.17 · 计划第 26 条的单条分支）。
 *
 * 多条走的是两段：先「短跳聚到摞上」（`COMMIT_T.gather`），再「整摞压进目的地」
 * （`plan.dur`）。一条时没有可聚集的对象 —— 照搬那两段就是「自己飞到自己身上」
 * 再加一个「1 个文件」的捆，纯属假批量。所以这里只留**一段**：起点是它自己那一行
 * （`card.dx/dy`），终点是目的地（`plan.dx/dy`），中段复用一个弧顶 + `sxMid` 收窄
 * （穿组头与工具栏之间的空当），末帧仍按 `plan` 压扁，与多条同一套落点语言。
 */
function singleFlightFrames(card: CardHandle, plan: FlightPlan): Keyframe[] {
  return [
    { transform: tf(card.dx, card.dy, 0.95, 0.95, card.rot * 1.7), opacity: 0, offset: 0 },
    {
      transform: tf(card.dx * 0.74, card.dy * 0.68 - 20, 1, 1, card.rot * 0.5),
      opacity: 1,
      offset: 0.22,
      easing: 'cubic-bezier(.3,.6,.5,1)',
    },
    {
      transform: tf(plan.dx * 0.72 + card.ox * 0.24, plan.dy * 0.64, plan.sxMid, 0.82, card.rot * 0.2),
      opacity: 1,
      offset: 0.66,
      easing: 'cubic-bezier(.45,.05,.8,.4)',
    },
    { transform: tf(plan.dx, plan.dy, plan.sx, plan.sy, 0), opacity: 0, offset: 1 },
  ];
}

export function useCommitStuff(): {
  /** 动效是否正占着按钮（这时用户不该再点第二次） */
  active: boolean;
  play: (input: CommitStuffInput) => void;
} {
  const pushToast = useAppStore((state) => state.pushToast);
  const [active, setActive] = useState(false);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const timers = useRef<number[]>([]);
  const overlayRef = useRef<HTMLElement | null>(null);
  /** 源行「丝滑缩短」的 WAAPI 动画（`fill: forwards`，只能靠 `cancel()` 收回） */
  const collapseRef = useRef<Animation[]>([]);
  const gen = useRef(0);

  const clearTimers = useCallback(() => {
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current = [];
  }, []);

  /**
   * 把源行的收缩动画撤掉（失败时行要**原位退回**给弹回的卡片当落点）。
   *
   * `fill: 'forwards'` 的收尾只能 `cancel()`：清 class / 清内联样式都无效
   * （动画层优先级更高）—— 这是仓库里踩过的坑，别改成「删掉 style」。
   */
  const restoreSources = useCallback(() => {
    collapseRef.current.forEach((anim) => anim.cancel());
    collapseRef.current = [];
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gen.current += 1;
      clearTimers();
      overlayRef.current?.remove();
      overlayRef.current = null;
      busyRef.current = false;
    };
  }, [clearTimers]);

  const play = useCallback(
    (input: CommitStuffInput): void => {
      if (busyRef.current) {
        return;
      }
      const my = (gen.current += 1);
      busyRef.current = true;
      setActive(true);
      // 上一轮若被中途打断（卸载 / 再次点击），源行可能还停在收缩终态 —— 先收干净
      restoreSources();

      const after = (ms: number, fn: () => void): void => {
        timers.current.push(window.setTimeout(fn, ms));
      };
      const wait = (ms: number): Promise<void> =>
        new Promise((resolve) => {
          timers.current.push(window.setTimeout(resolve, ms));
        });
      const alive = (): boolean => mounted.current && gen.current === my;

      const button = input.button;
      const rows = input.rows;
      const reduced = prefersReducedMotion();
      const message = input.message;

      const cleanupOverlay = (): void => {
        overlayRef.current?.remove();
        overlayRef.current = null;
      };
      const finish = (): void => {
        cleanupOverlay();
        button.classList.remove('is-press', 'is-done', 'is-bad', 'is-shake');
        rows.forEach((row) => row.classList.remove('is-out'));
        input.pushSplit?.classList.remove('is-live', 'is-thunk', 'is-bad');
        busyRef.current = false;
        if (mounted.current) {
          setActive(false);
        }
      };

      /** 按下回执（90ms）：两套路径都要有，它不依赖几何 */
      button.classList.add('is-press');
      after(COMMIT_T.press + 20, () => button.classList.remove('is-press'));

      /*
       * 提交立刻发起，动画不等它 —— 但结局只认它的返回值。
       * 放在这里而不是 await 之后，才能让「git 很快回来」的那一轮也不至于先飞再撤。
       *
       * v0.4.4：视图不再随提交切换（store 里那条「全干净才回历史」已推翻），所以
       * 这里不需要再在提交前后各读一次 `view` —— toast 只剩一条固定文案，没有分流。
       * 动效本身从不 `setView`，这条约束不变。
       */
      const pending = input.run();

      /* ---- 降级：不飞卡片，直接落到结果态（reduced-motion / 无 WAAPI） ---- */
      const degrade = async (): Promise<void> => {
        const outcome = await pending;
        if (!alive()) {
          return;
        }
        /*
         * `finish()` 先跑：它会把 `is-done / is-bad` 一起摘掉，写在后面就永远看不见
         * 结果色（曾是这样 —— 关掉动效的人从来没有过「成了」的那一下）。
         */
        finish();
        if (outcome.result === 'ok') {
          receipt(outcome, input.pushSplit === null, pushToast);
          button.classList.add('is-done');
          after(COMMIT_T.flash, () => button.classList.remove('is-done'));
        } else if (outcome.result === 'fail') {
          button.classList.add('is-bad');
          after(400, () => button.classList.remove('is-bad'));
        }
      };

      /*
       * 几何：**只要目的地**。
       *
       * 摞的锚点搬到统一聚集点之后（底部消息提示上方），提交按钮与输入框的矩形
       * 都不再参与定位 —— 按钮只承接按下回执（纯 CSS 类，不需要几何），
       * 输入框只剩「文案是否折行」这一个用途（见下面 `wrapped`）。
       */
      const geometry = (() => {
        const kind: CommitDestKind = input.pushSplit === null ? 'tab' : 'push';
        const destination =
          kind === 'push'
            ? input.pushSplit?.getBoundingClientRect()
            : input.historyTab?.getBoundingClientRect();
        if (destination === undefined || destination.width <= 0) {
          return null;
        }
        return { kind, destination };
      })();

      /*
       * 文案在输入框里折行 → 不演（v0.3.17 · 计划第 26 条的收口，按 C14③
       * 「拿不到完整几何就不演」处理）。
       *
       * 卡片摞的右半边由输入框几何决定，折行时输入框右缘比单行时右移 ~77px，
       * 卡片左缘的物理上限跟着塌到 572px —— 任何压入路径都会切到第二行。
       * 与其再造一条规避路径，不如直接走结果态：提交照发、toast 照出、
       * 历史首行照落定（就是下面 `degrade()`），**卡片层一个节点都不建**。
       *
       * 判定优先用 `measureWrapped`（离屏镜像真量行数）：提交框的输入框是**固定高**，
       * 「撑出可视区」只在 52px 窄窗档成立，76px 档两行文案根本不会溢出 ——
       * 只靠 `scrollHeight` 会把那个档整个漏掉（详见 `measureWrapped` 那段注释）。
       */
      const wrapped =
        message === null
          ? false
          : message instanceof HTMLTextAreaElement
            ? measureWrapped(message)
            : isMessageWrapped(message.scrollHeight, message.clientHeight);

      if (reduced || !canAnimate() || geometry === null || rows.length === 0 || wrapped) {
        void degrade();
        return;
      }

      const { kind, destination } = geometry;
      const flyRows = rows.slice(0, flyCountOf(rows.length));
      const headRect = input.unstagedHead?.getBoundingClientRect() ?? null;
      /*
       * 第②段统一在**底部消息提示的正上方**（`dockAnchor`）：卡片从这里聚成一摞，
       * 再飞向目的地。原来压在提交框右上角，五套动效各有各的聚集处，读起来像五件事。
       *
       * 兜底：窗口被压得很矮时摞可能撞到「未暂存」组头，撞了就抬到组头之上 ——
       * 宁可让捆压住最上面那张卡，也不许盖住一颗能点的按钮。
       */
      const dock = dockAnchor(FILE_CARD.h);
      const pile =
        headRect !== null && headRect.width > 0
          ? raisePileAbove(dock, headRect, flyRows.length)
          : dock;
      /* 落点一律取实测矩形中心：A 是页签中心，B 是推送按钮中心（与 `stuffMouth` 同源） */
      const plan = flightPlan(kind, pile, destination);

      /**
       * 段① 的收尾：源行**丝滑缩短**（规范原话：「从原处飞出、源若是列表则丝滑缩短」）。
       *
       * 为什么不在起手就收：卡片是从行的位置起飞的，行先塌下去会让后面那些行整体上移，
       * 它们的卡片就只能从「已经不在那里」的位置飞出来。所以顺序是
       * **先全部起飞（每张的起点都用起飞那一刻的实测矩形）→ 再让列表收起来**。
       *
       * 时间：`sourceCollapse` 240ms，相邻行错 16ms（封顶 8 行，否则长列表会拖成一秒）。
       * 失败时 `restoreSources()` 一次性 `cancel()`，行**原位长回去**给弹回的卡片当落点
       * —— `fill:'forwards'` 收不回来的坑见 `restoreSources` 的注释。
       */
      const collapseSources = (list: HTMLElement[]): void => {
        if (!canAnimate()) {
          return;
        }
        list.forEach((row, index) => {
          const height = row.getBoundingClientRect().height;
          if (height <= 0) {
            return;
          }
          collapseRef.current.push(
            row.animate(
              [
                { height: `${height}px`, opacity: 0.45, offset: 0 },
                { height: `${Math.round(height * 0.32)}px`, opacity: 0.18, offset: 0.44 },
                { height: '0px', opacity: 0, offset: 1 },
              ],
              {
                duration: COMMIT_T.sourceCollapse,
                delay: Math.min(index, 8) * 16,
                easing: 'cubic-bezier(.4,.05,.8,.4)',
                fill: 'forwards',
              },
            ),
          );
        });
      };

      const run = async (): Promise<void> => {
        const overlay = document.createElement('div');
        overlay.className = 'commit-fx';
        document.body.appendChild(overlay);
        overlayRef.current = overlay;

        // 行先淡成占位：失败时要原位退回，成功时才整组收起（高度收缩在卡片起飞后）
        rows.forEach((row) => row.classList.add('is-out'));
        // B：接收方提前「张着嘴」—— 泛光先亮，东西才有地方进
        if (kind === 'push') {
          input.pushSplit?.classList.add('is-live');
        }

        /*
         * 「聚团 → 打包 → 停留」只有**多条**才演 —— 规范原话：「聚集到某处
         * （**如果是一条则没有此步骤**），并短暂停留」。
         *
         * 一条时没有可聚集的对象：照搬那三段等于「自己飞到摞上 → 打一个写着
         * 1 个文件的捆 → 还站住一下」，把一次提交演成了假批量。所以 N === 1 时
         * **不建捆、不聚团、不留停留**，那一张卡从自己那一行直接飞进目的地
         * （A → 「历史」页签中心 / B → 推送按钮中心），时长换成 `COMMIT_T.singleFly`
         * —— `planMs` 的单条分支与这里同步，否则按钮会多禁用几百毫秒。
         */
        const single = !needsBundle(rows.length);
        /** 单条时**没有**捆，失败回弹那一段必须判空（见下面的 `bundle?.remove()`） */
        let bundle: HTMLElement | null = null;

        /*
         * 「东西到嘴里」那一刻的接收回执（飞行的 78%），单条 / 多条共用一处：
         * A 只让页签亮一下 —— **不点亮、不改 aria-selected、不切视图**（`is-taken` 的
         * 样式在 `styles.css` 的 `.vs-btn.is-taken`，320ms 泛光，与第 29 条同一套语言）；
         * B 是按钮泛光 + 轻沉。
         */
        const takeAt = (at: number): void => {
          after(at, () => {
            if (!alive()) {
              return;
            }
            if (kind === 'push') {
              input.pushSplit?.classList.add('is-thunk', 'is-taken');
              after(340, () => input.pushSplit?.classList.remove('is-taken', 'is-thunk'));
            } else {
              input.historyTab?.classList.add('is-taken');
              after(340, () => input.historyTab?.classList.remove('is-taken'));
            }
          });
        };

        const cards: CardHandle[] = [];
        for (let index = 0; index < flyRows.length; index += 1) {
          if (!alive()) {
            return;
          }
          const row = flyRows[index];
          if (row === undefined) {
            break;
          }
          const source = row.getBoundingClientRect();
          const fan = fanOffset(index, flyRows.length);
          const box = fileCardBox(pile);
          const el = document.createElement('div');
          el.style.left = `${box.left}px`;
          el.style.top = `${box.top}px`;
          const card: CardHandle = {
            el,
            ox: fan.ox,
            oy: fan.oy,
            rot: fan.rot,
            dx: source.left + source.width / 2 - pile.x,
            dy: source.top + source.height / 2 - pile.y,
          };
          fileCardNode(card, readRowSummary(row));
          overlay.appendChild(el);
          cards.push(card);

          if (single) {
            // 直飞：起点是这一行，终点是目的地，中间**没有**「摞」这一站
            el.animate(singleFlightFrames(card, plan), {
              duration: COMMIT_T.singleFly,
              fill: 'forwards',
            });
          } else {
            el.animate(
              [
                { transform: tf(card.dx, card.dy, 0.95, 0.95, card.rot * 1.7), opacity: 0, offset: 0 },
                {
                  transform: tf(card.dx * 0.66, card.dy * 0.58 - 24, 0.99, 0.99, card.rot * 0.8),
                  opacity: 1,
                  offset: 0.42,
                  easing: 'cubic-bezier(.3,.6,.5,1)',
                },
                { transform: tf(card.ox, card.oy, 1, 1, card.rot), opacity: 1, offset: 1 },
              ],
              { duration: COMMIT_T.gather, fill: 'forwards' },
            );
            await wait(COMMIT_T.stagger);
          }
        }

        /*
         * 卡片全部起飞之后，源列表才开始收 —— 见 `collapseSources` 里「为什么不在起手就收」。
         * 单条也一样：那一个文件确实从暂存区离开了，行没有理由留在原地。
         */
        collapseSources(rows);

        if (single) {
          // 单条：一段直飞已经在上面起好了，这里只等它飞完（没有捆要建、没有停留）
          takeAt(COMMIT_T.singleFly * COMMIT_T.slotAt);
          await wait(COMMIT_T.singleFly);
        } else {
          await wait(COMMIT_T.gather - COMMIT_T.stagger - COMMIT_T.bundleLead);
          if (!alive()) {
            return;
          }

          /*
           * 捆：压在**聚集点正中**（v0.4.7 统一）。
           *
           * 原来吊在摞上沿 34px，为的是不盖住那几张卡；但另外四处（推送 / 拉取 /
           * 获取更新 / 推送所有）的捆都压在聚集点正中 —— 同一段动效不能有两种停法。
           * 代价是这 460ms 里摞被捆遮住，只露出扇开的边：与那四处「打捆即收起」一致。
           */
          const bundlePos = bundleAt(pile);
          bundle = document.createElement('div');
          bundle.className = 'cs-bundle';
          bundle.style.left = `${bundlePos.left}px`;
          bundle.style.top = `${bundlePos.top}px`;
          const label = document.createElement('span');
          const strong = document.createElement('b');
          strong.textContent = String(rows.length);
          label.append(strong, document.createTextNode(' 个文件'));
          bundle.appendChild(label);
          overlay.appendChild(bundle);
          bundle.animate(
            [
              { opacity: 0, transform: 'translateY(8px) scale(.62)' },
              { opacity: 1, transform: 'translateY(0) scale(1)' },
            ],
            { duration: COMMIT_T.bundle, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' },
          );
          await wait(COMMIT_T.bundle - COMMIT_T.bundleLead + 10);
          if (!alive()) {
            return;
          }

          /*
           * 段② 的「停留」（仪式感的主体）：捆站住 460ms 再往目的地走。
           *
           * 光站着会像卡住，所以让捆在这段时间里**轻轻呼吸一次**（+3.5% 再回来）——
           * 幅度大于 5% 会像在抖，小于 2% 看不出来；一次呼吸刚好把「它在等你看清」说清楚。
           */
          bundle.animate(
            [
              { transform: 'scale(1)', offset: 0 },
              { transform: `scale(${1 + BUNDLE_BREATH})`, offset: 0.42 },
              { transform: 'scale(1)', offset: 1 },
            ],
            { duration: COMMIT_T.hold, easing: 'ease-in-out' },
          );
          await wait(COMMIT_T.hold);
          if (!alive()) {
            return;
          }

          // ---- 飞向目的地（横向先行：中段窄着穿过组头与工具栏之间） ----
          cards.forEach((card) => {
            card.el.animate(
              [
                { transform: tf(card.ox, card.oy, 1, 1, card.rot), opacity: 1, offset: 0 },
                {
                  transform: tf(
                    plan.dx * 0.62 + card.ox * 0.34,
                    plan.dy * 0.16 + card.oy * 0.34,
                    plan.sxMid,
                    0.82,
                    card.rot * 0.3,
                  ),
                  opacity: 1,
                  offset: 0.34,
                  easing: 'cubic-bezier(.4,.05,.8,.4)',
                },
                {
                  transform: tf(plan.dx * 0.94 + card.ox * 0.1, plan.dy * 0.56 + card.oy * 0.1, 0.26, 0.38, 0),
                  opacity: 0.96,
                  offset: 0.72,
                },
                { transform: tf(plan.dx, plan.dy, plan.sx, plan.sy, 0), opacity: 0, offset: 1 },
              ],
              { duration: plan.dur, fill: 'forwards' },
            );
          });
          bundle.animate(
            [
              { transform: tf(0, 0, 1, 1, 0), opacity: 1, offset: 0 },
              {
                transform: tf(plan.dx * 0.6, plan.dy * 0.52, 0.62, 0.5, 0),
                opacity: 1,
                offset: 0.5,
                easing: 'cubic-bezier(.5,.05,.85,.4)',
              },
              { transform: tf(plan.dx, plan.dy, plan.lx, plan.ly, 0), opacity: 0, offset: 1 },
            ],
            { duration: plan.dur, fill: 'forwards' },
          );

          /* 78% 处才是「进去了」（`takeAt` 的注释在上面单条 / 多条分叉之前） */
          takeAt(plan.dur * COMMIT_T.slotAt);

          await wait(plan.dur);
        }
        if (!alive()) {
          return;
        }

        const outcome = await pending;
        if (!alive()) {
          return;
        }

        if (outcome.result === 'fail' || outcome.result === 'skip') {
          /*
           * 失败：行**先全部恢复不透明、长回原高**，再让卡片弹回来淡入落位 ——
           * 反过来会看到同一行同时以两种透明度叠着（原型 v2 的顺序修正），
           * 而且收缩到 0 的行如果不先恢复，卡片会「落在空处」。
           */
          restoreSources();
          rows.forEach((row) => row.classList.remove('is-out'));
          button.classList.add('is-bad', 'is-shake');
          after(400, () => button.classList.remove('is-shake'));
          /*
           * 弹回：起点正好是飞行的终态，看起来是「原路返回」。
           * 捆**可能不存在**（单条分支不建捆，见上面 `const single`）—— 必须判空，
           * 否则失败一次就整个钩子抛异常，行会永久停在 `is-out`（灰死）。
           * 单条那张卡照样按同一套帧原路弹回行上：卡片的布局位置仍在
           * `fileCardBox(pile)`，`card.dx/dy` 就是它自己那一行，所以起点对得上。
           */
          bundle?.remove();
          cards.forEach((card, index) => {
            after(20 * index, () => {
              card.el.animate(
                [
                  { transform: tf(plan.dx, plan.dy, plan.sx, plan.sy, 0), opacity: 0, offset: 0 },
                  {
                    transform: tf(plan.dx * 0.86, plan.dy * 0.84 - 6, 0.34, 0.34, 0),
                    opacity: 0.9,
                    offset: 0.12,
                    easing: 'cubic-bezier(.16,1,.3,1)',
                  },
                  { transform: tf(card.ox, card.oy, 1, 1, card.rot), opacity: 1, offset: 0.44 },
                  {
                    transform: tf(card.dx * 0.46, card.dy * 0.46 - 16, 1, 1, 0),
                    opacity: 1,
                    offset: 0.72,
                    easing: 'cubic-bezier(.4,.1,.3,1)',
                  },
                  { transform: tf(card.dx, card.dy, 1, 1, 0), opacity: 1, offset: 0.94 },
                  { transform: tf(card.dx, card.dy, 1, 1, 0), opacity: 0, offset: 1 },
                ],
                { duration: COMMIT_T.bounce, fill: 'forwards' },
              );
            });
          });
          await wait(COMMIT_T.bounce + 140);
          finish();
          return;
        }

        /* ---- 提交成立：卡片使命结束，暂存组收起 ---- */
        cleanupOverlay();
        rows.forEach((row) => row.classList.remove('is-out'));
        /*
         * 收缩动画**不在这一刻撤**：数据刷新（暂存区清空 → 这些行卸载）就在下一拍，
         * 提前 `cancel()` 会让整片行「弹回原高再消失」闪一下。等按钮那 760ms 闪底
         * 走完再收，那时行早就不在了，`cancel()` 落在已卸载的节点上是空操作。
         */
        after(COMMIT_T.flash + 100, restoreSources);

        if (kind === 'push') {
          /*
           * B：推送那一段由 store 自己跑（进度 / 数字 / 失败弹窗都是既有链路）。
           * 这里只负责**接收方的收尾**：成功把按钮收回常态；
           * 失败时数字回原值、泛光撤掉、泛红 —— 历史行保留（提交确实成立）。
           */
          if (outcome.pushed === 'fail') {
            input.pushSplit?.classList.remove('is-live');
            input.pushSplit?.classList.add('is-bad');
            after(1000, () => input.pushSplit?.classList.remove('is-bad'));
          }
          input.pushSplit?.classList.remove('is-live');
          finish();
          return;
        }

        /* ---- A：弹提示 → 历史首行展开（`tabRow` 那 220ms 的呼吸） ---- */
        receipt(outcome, kind === 'tab', pushToast);
        await wait(COMMIT_T.tabRow);
        if (!alive()) {
          return;
        }
        finish();
        /*
         * 结果回执放在 `finish()` **之后**：忙碌态（实色底 + 反白字）会盖掉成功闪底，
         * 而按钮在整套仪式里一直是忙碌的。所以顺序是「仪式收尾 → 退出忙碌 → 亮一下」，
         * 那 760ms 才是人真正看得见的「成了」。
         */
        button.classList.add('is-done');
        after(COMMIT_T.flash, () => button.classList.remove('is-done'));
      };

      void run();
    },
    [clearTimers, restoreSources],
  );

  return { active, play };
}

/**
 * A 支的结果播报 + 历史首行展开。
 *
 * 为什么 toast 和行展开放在一起：这条路径**不切页签、不点亮页签**，
 * toast 是它唯一的结果播报；行展开是「东西确实落在历史里了」的物理证据。
 */
function receipt(
  outcome: CommitOutcome,
  announce: boolean,
  pushToast: (kind: 'ok' | 'warn' | 'error' | 'info', title: string, sub?: string) => void,
): void {
  if (outcome.result !== 'ok') {
    return;
  }
  /*
   * A 支唯一的播报，**只有一条**（v0.4.4 收口）：
   * 以前按「提交到底切没切视图」分流 —— 切到历史就只说结果，没切才说「可在『历史』里查看」。
   * 现在提交**永不切视图**，所以用户在哪个页签点提交就还在哪个页签，那句「可在『历史』里
   * 查看」对两种情况都成立，固定发这条信息完整的文案（`N 个文件已提交到历史 · 可在「历史」里查看`）。
   *
   * B 支一律不弹：推送链路自己会报「推送完成 / 推送失败」，回执由按钮泛光 + 首行落下承担。
   *
   * 时长：原型 2.6s。app 的 toast 宿主是**所有 toast 共用的 3.5s 常量**，不给它加字段；
   * 这里在 push 之后按 id 主动收掉这一条（`dismissToast` 是既有动作），到点就消失。
   */
  if (announce) {
    pushToast(
      'ok',
      `${outcome.files} 个文件已提交到历史`,
      `${outcome.hash.slice(0, 7)} · 可在「历史」里查看`,
    );
    dismissLatestToastAfter(TOAST_MS);
  }
  /*
   * 历史首行的「落下」动画。
   *
   * v0.4.4 之后它**不再服务「自动切到历史」**：提交完视图原地不动，而提交框只在变更
   * 视图渲染 —— 也就是说 app 里这里基本取不到 `.hist-row[data-hash]`，自然 no-op、
   * 不留任何 class 残留（用例仍守着「行存在时这段没坏」）。
   *
   * 保留而不删的理由：它不属于这次「提交后不切视图」的因果链（删了只是少一段动效，
   * 不修 bug），但**别再把它接到视图切换上** —— 路由已经不在这条链路里了。
   */
  const reduced = prefersReducedMotion();
  const row = document.querySelector<HTMLElement>(`.hist-row[data-hash="${outcome.hash}"]`);
  if (row !== null) {
    row.classList.add('is-new');
    if (reduced) {
      row.classList.add('no-anim');
    } else {
      // 先量再压 0：量到的高度就是它该展开到的高度（不写死 30px）
      const height = row.getBoundingClientRect().height;
      row.style.height = '0px';
      row.style.opacity = '0';
      void row.offsetHeight;
      row.style.height = height > 0 ? `${height}px` : '';
      row.style.opacity = '1';
      window.setTimeout(() => {
        row.style.height = '';
        row.style.opacity = '';
      }, COMMIT_T.rowIn + 40);
    }
    window.setTimeout(() => row.classList.remove('is-new', 'no-anim'), 1100);
  }
}
