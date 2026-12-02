/**
 * ZGit · 动效的**统一聚集点**（三段式的第②段落在哪）。
 *
 * 规范三年没变：① 从原处飞出、源若是列表则丝滑缩短 → ② 聚集并**短暂停留**（单条跳过）
 * → ③ 飞入目的地并短暂高亮。以前第②段是各动作自己找地方（提交压在输入框上方、
 * 推送落在第一条提交那行、拉取干脆没有这一段），读起来是四套语言。
 *
 * 现在统一到**底部消息提示的正上方**：`.toast-host` 是「结果播报」的固定位置，
 * 聚集点压在它上面一档、并**预留一条 toast 的高度** —— 结果消息随后从底部升上来时，
 * 那一摞正好像是被消息「顶」上去的，两者不会压在一起。
 *
 * v0.4.10：这个「一档」改成**按预测的最终位置**算（`viewportH` 减去预留高度），
 * 不再读宿主的当前 `top`。原因见 `toastTop` —— 按实测值算，toast 3.5s 后自己消失时
 * 那一摞会悬空，双行 toast 又会把摞压住。
 *
 * 为什么把几何抽成纯函数：`toBe` 级的断言才守得住这条关系（居中 / 间距 / 预留），
 * 而 jsdom 量不出布局，DOM 版只能当壳子（`dockAnchor`）。
 */

/** 一个矩形（只要这四个字段，直接吃 `DOMRect`）。 */
export interface DockBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 二维点（聚集点取卡片**中心**）。 */
export interface DockPoint {
  x: number;
  y: number;
}

/** `.toast-host` 与视口底边的距离（`styles.css`：`bottom: 44px`）。 */
export const TOAST_HOST_BOTTOM = 44;

/**
 * 第②段的公共参数。
 *
 * `hold` 是「短暂停留」的时长 —— 审计时的目标是 240ms（原来提交 110 / 推送 190 /
 * 推送所有 240，三段各不相同）。
 */
export const DOCK = {
  /** 摞底边与消息提示顶边的间距 */
  gap: 12,
  /** 宿主里一条 toast 都没有时，也预留一条的高度（消息马上就要出来）；也是 `toastTop` 的**下限** */
  reserve: 44,
  /** 副本从原处聚到聚集点的时长 */
  gather: 300,
  /** 相邻两个副本的错峰 */
  stagger: 40,
  /** 捆弹出 */
  pop: 150,
  /** 聚集之后「短暂停留」 */
  hold: 240,
  /** 捆的尺寸（与 `.cs-bundle` / `.ps-bundle` 一致） */
  bundleW: 132,
  bundleH: 32,
} as const;

/**
 * 消息提示的**顶边**（y）—— 一律按「预测的最终位置」算，**不读宿主当前 `top`**。
 *
 * 为什么不再读实测 `top`（v0.4.10）：toast 是 3.5s 后自己消失的（`components/Toast.tsx`），
 * 而聚集点的位置在动效起手时就被写进了浮层元素与 keyframes。若按**当前**宿主顶边算，
 * 那条 toast 一走、宿主变矮，那一摞就悬在半空；同理，双行 toast（`title + sub`）比
 * 预留的 44 高，按实测顶边算又会把摞压到消息上。
 *
 * 现在恒定停在「按最高一条预留」的位置：
 *
 *   `viewportH - TOAST_HOST_BOTTOM - max(DOCK.reserve, reserveH)`
 *
 * 宁可比 toast 顶边高 `reserve` 一点（读完一摞、消息随后从底下升上来，那一摞原地不动
 * 才像被它顶住的），也不要「先贴上去、消息走了再悬空」。
 *
 * @param _host 保留在签名里只有一个原因：调用方（`dockPoint`）手上本来就有宿主盒、
 *              单测也按这个顺序写。**这个值已经不参与计算** —— 位置只取决于视口与高度。
 * @param reserveH 调用方实测的「最高一条 toast」的高度（量不到传 0）
 */
export function toastTop(
  _host: DockBox | null,
  viewportH: number,
  reserveH: number = DOCK.reserve,
): number {
  return viewportH - TOAST_HOST_BOTTOM - Math.max(DOCK.reserve, reserveH);
}

/**
 * 聚集锚点：底部消息提示的正上方、水平居中。
 *
 * @param cardH 副本的高度（`.cs-file` 28 / `.fly-row` 30 / 胶囊 20），用来把「底边贴住」
 *              换算成「中心点」
 * @param reserveH 实测的 toast 高度（见 `toastTop`）；不传就按 `DOCK.reserve` 兜底
 */
export function dockPoint(
  host: DockBox | null,
  viewport: { width: number; height: number },
  cardH: number,
  reserveH: number = DOCK.reserve,
): DockPoint {
  return {
    x: viewport.width / 2,
    y: toastTop(host, viewport.height, reserveH) - DOCK.gap - cardH / 2,
  };
}

/**
 * `.toast-host` 里**最高一条**的实际高度（量不到就是 0，交给 `DOCK.reserve` 兜底）。
 *
 * 为什么量第一条就够：宿主是 `flex-direction: column`（`styles.css`），最新一条在**最下面**、
 * 也就是离聚集点最近的那条 —— 但宿主整体是从下往上长的，`repo` 里所有 toast 都是同一套
 * 皮肤（单行 / 双行两种），所以取第一条（最上面那条，可能是双行）当「最高一条」的口径
 * 是安全方向：宁可多留，不会压上。
 */
function toastHeightIn(host: HTMLElement | null): number {
  const first = host?.firstElementChild;
  if (!(first instanceof HTMLElement)) {
    return 0;
  }
  const rect = first.getBoundingClientRect();
  // jsdom 里 rect 恒为 0，`offsetHeight` 也是 0 —— 两条都取不到就老实返回 0
  return rect.height > 0 ? rect.height : first.offsetHeight;
}

/** 读真实 DOM 的版本：取 `.toast-host` 的矩形，取不到就走「空宿主」口径。 */
export function dockAnchor(cardH: number): DockPoint {
  if (typeof window === 'undefined') {
    return { x: 0, y: 0 };
  }
  const host =
    typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('.toast-host');
  const rect = host?.getBoundingClientRect() ?? null;
  const box: DockBox | null =
    rect === null
      ? null
      : { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  /*
   * 签名保持 `(cardH)` 不变：调用点有七处（提交 / 推送 / 推送所有 / 拉取 / 获取更新），
   * 各自再传一次「toast 多高」只会有六处漏传。实测这件事放在这里做，只做一次。
   */
  return dockPoint(
    box,
    { width: window.innerWidth, height: window.innerHeight },
    cardH,
    toastHeightIn(host),
  );
}

/**
 * 摞里第 `index` 个副本在聚集点上的偏移。
 *
 * 全部重合会看成只有一个，所以左右各偏 3px、每片再上错 2px —— 与提交那边
 * `fanOffset` 同一套语言，只是幅度更小（这里的副本宽得多）。
 */
export function stackOffset(index: number): { ox: number; oy: number; rot: number } {
  return {
    ox: index % 2 === 0 ? -3 : 3,
    oy: index === 0 ? 0 : -index * 2,
    rot: index % 2 === 0 ? -1 : 1,
  };
}

/**
 * 副本从原处飞到聚集点的帧（段①）。
 *
 * 起手先亮到 1（不然前几帧看不见），中途抬一点弧顶，末帧落在 `dx/dy` 上、回到原尺寸。
 * 位移与旋转都走 transform，布局位置（`left/top`）起飞前写一次，中途不再改。
 */
export function gatherFrames(dx: number, dy: number, index: number): Keyframe[] {
  const drift = index % 2 === 0 ? -3 : 3;
  return [
    { transform: 'translate(0px,0px) scale(0.92)', opacity: 0, offset: 0 },
    {
      transform: `translate(${(dx * 0.1).toFixed(2)}px,${(dy * 0.06 - 18).toFixed(2)}px) scale(0.98)`,
      opacity: 1,
      offset: 0.2,
      easing: 'cubic-bezier(.3,.6,.5,1)',
    },
    {
      transform: `translate(${(dx * 0.74).toFixed(2)}px,${(dy * 0.7 - 10).toFixed(2)}px) scale(0.97) rotate(${drift}deg)`,
      opacity: 1,
      offset: 0.74,
      easing: 'cubic-bezier(.45,.05,.8,.4)',
    },
    { transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) scale(1) rotate(0deg)`, opacity: 1, offset: 1 },
  ];
}

/** 捆在聚集点上的布局位置（`.cs-bundle` 132×32，居中）。 */
export function bundleAt(dock: DockPoint): { left: number; top: number } {
  return { left: dock.x - DOCK.bundleW / 2, top: dock.y - DOCK.bundleH / 2 };
}

/**
 * 造一个捆（`.cs-bundle` 皮肤），插进浮层并弹出来。
 *
 * 提交 / 推送 / 推送所有 / 拉取 / 获取更新五处共用：五套动作的捆长得一样，
 * 文案也只有「几个什么」的差别 —— 各写一份迟早有一处尺寸对不上。
 *
 * 数字单独包一层 `<b>`：`.cs-bundle b` 用强调色，与提交 / 推送所有那两处既有写法一致。
 */
export function createBundle(
  overlay: HTMLElement,
  dock: DockPoint,
  parts: { strong: string; text: string },
): HTMLElement {
  const at = bundleAt(dock);
  const el = document.createElement('div');
  el.className = 'cs-bundle';
  el.style.left = `${at.left}px`;
  el.style.top = `${at.top}px`;
  const label = document.createElement('span');
  const strong = document.createElement('b');
  strong.textContent = parts.strong;
  label.append(strong, document.createTextNode(parts.text));
  el.appendChild(label);
  overlay.appendChild(el);
  el.animate(
    [
      { opacity: 0, transform: 'translateY(8px) scale(.62)' },
      { opacity: 1, transform: 'translateY(0) scale(1)' },
    ],
    { duration: DOCK.pop, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'forwards' },
  );
  return el;
}
