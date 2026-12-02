/**
 * ZGit · 「提交入袋」动效的**几何与时序**（纯函数，v0.3.17 · 计划第 26 条）。
 *
 * 原型：`prototype/commit-stuff-anim.html`（终版，1834 行；13 条逐帧验收 + 45 场景）。
 * 那个文件里最容易改坏的不是动画曲线，而是**几处写死的几何关系** —— 原型自己是
 * 「改坏了前面三轮白跑」之后才定下来的。所以这里把它们抽成纯函数、逐条单测，
 * 而不是散在 hook 里靠肉眼回看：
 *
 * 1. 摞的锚点：**统一在底部消息提示的正上方**（`hooks/motionDock.ts`），
 *    不再压在提交框右上角 —— 五个动效的第②段因此落在同一个位置；
 * 2. 10 个文件时摞会压住「未暂存」组头 → 整摞抬到组头之上（`head.top − 22`）；
 * 3. 卡片 200×28、捆 132×32、扇开 ±2.5px / 每张上错 3px / 转 ±1.1°；
 * 4. 飞行分四段（横向先行），A 落页签、B 落推送按钮；
 * 5. 10 个文件封顶只飞 8 张，捆上标**真实总数**；
 * 6. **一条**时没有「聚集 → 打包 → 停留」这三段（`needsBundle`）：只有一段直飞
 *    （`COMMIT_T.singleFly`），时长公式也跟着分叉。
 *
 * 与 `usePushStuff.ts` 的关系：那套只服务推送，**不合并**（计划原话）。两边共用的
 * 只有「落点 = 按钮中心」这一个概念，推送那边已经导出了 `stuffMouth`，这里直接复用。
 */

/**
 * 一次动效的固定时长（ms；`prefers-reduced-motion` 下整段不播）。
 *
 * **2026-11-27 调过一轮节奏（「仪式感」）**：产品反馈三段走得太快、没有仪式感。
 * 加法的方向很重要 —— 仪式感来自**停留**（第②段站住的那一下），不是把所有段一起
 * 拉长（那只会变成「卡」）。所以：
 * - `hold` 从 240 提到 460（翻倍，这是主体）；
 * - 起飞、飞行、落地各段只加 30%~40%，让人看清「一张一张进来」和「整摞飞走」；
 * - 拉取 / 获取更新这类**同步动作**不跟着变慢（它们一天要按很多次），仍走 `DOCK` 的 240。
 *
 * 要再调快慢，只动这几个数就行：整体手感 ≈ `gather + hold + stuffTab`。
 */
export const COMMIT_T = {
  /** 主按钮按下回执 */
  press: 120,
  /** 单张文件卡从行飞到摞上 */
  gather: 560,
  /** 相邻两张的错峰 */
  stagger: 56,
  /** 捆标签弹出 */
  bundle: 200,
  /** 捆提前于最后一张落定的时间（两段叠着播） */
  bundleLead: 70,
  /**
   * 建捆之后的**停留**（规范第②段，也是整套仪式感的主体）。
   *
   * 240 时读起来是「刚打上包就急着飞」；460 才够让人把「这一批有几个文件」看清。
   * 与同步类动作（`DOCK.hold = 240`）**故意不同**：提交是低频主动作，值得慢；
   * 拉取 / 推送所有一天要按很多次，慢下来就是拖。
   */
  hold: 460,
  /** 源行「丝滑缩短」：高度收到 0 + 淡出（段①的收尾） */
  sourceCollapse: 320,
  /** 整摞飞进「历史」页签 */
  stuffTab: 540,
  /** 整摞飞进「推送」按钮 */
  stuffPush: 460,
  /** 「东西到嘴里」那一刻占飞行时长的比例 */
  slotAt: 0.78,
  /** 页签收下之后到历史行展开之间的呼吸 */
  tabRow: 220,
  /** 提交按钮成功闪底 */
  flash: 760,
  /** 历史行高度 0 → 30 */
  rowIn: 260,
  /** 失败：弹回 + 散开（失败不演仪式，保持原速） */
  bounce: 460,
  /**
   * 单条直飞（v0.3.17 · 计划第 26 条的单条分支）：**没有**「聚团 → 打包 → 停留」那三段，
   * 那一条从自己那一行直接飞进目的地。
   *
   * 一条也要有仪式感：560 与多条的 `gather` 同长，慢到能看清「它从哪一行走的」。
   */
  singleFly: 560,
} as const;

/** 捆在停留里「呼吸」一次的幅度：1 → 1.035 → 1（只为让那 460ms 不像卡住）。 */
export const BUNDLE_BREATH = 0.035;


/** 一次最多演几张卡。第 9 张起不飞，但捆上标**真实总数**。 */
export const MAX_FLY = 8;

/** 摞里相邻两张的竖向错位（px） */
export const FAN_Y = 3;

/** 文件卡尺寸（原型 v2 从 260 收到 200：260 时右缘会伸进右栏）。 */
export const FILE_CARD = { w: 200, h: 28 } as const;

/** 与「未暂存」组头相交时，整摞抬到组头之上（再留 22px 给卡片倾角）。 */
export const PILE_RAISE = 22;

/** 一个矩形（只要这四个字段，直接吃 `DOMRect`）。 */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 二维点。 */
export interface Point {
  x: number;
  y: number;
}

/**
 * 摞会不会压住「未暂存」组头（含「全部暂存」那颗按钮）。
 *
 * 判据用**实测矩形求交**，而不是按文件数猜：只有 10 个文件的短列表才会触发。
 * 命中就把整摞抬到组头之上 —— 宁可让捆压住最上面那张卡，也不许盖住一颗能点的按钮。
 *
 * 摞的锚点现在统一在底部消息提示上方（`dockAnchor`），窗口被压得很矮时它仍可能
 * 撞到组头，所以这条判据留着：它守的是「不许盖住能点的东西」，与锚点在哪无关。
 */
export function pileHitsHead(pile: Point, head: Box, flyCount: number): boolean {
  const stackTop = pile.y - FILE_CARD.h / 2 - (Math.max(1, flyCount) - 1) * FAN_Y;
  return pile.y + FILE_CARD.h / 2 > head.top && stackTop < head.top + head.height;
}

/** 需要抬升时返回新的摞锚点，否则原样返回。 */
export function raisePileAbove(pile: Point, head: Box, flyCount: number): Point {
  if (!pileHitsHead(pile, head, flyCount)) {
    return pile;
  }
  return { x: pile.x, y: head.top - PILE_RAISE };
}

/** 文件卡的**布局**位置（它的位移用 transform 表达，这样三段动画同一套坐标系）。 */
export function fileCardBox(pile: Point): { left: number; top: number } {
  return { left: pile.x - FILE_CARD.w / 2, top: pile.y - FILE_CARD.h / 2 };
}

/**
 * 摞里第 `index` 张的扇开偏移。
 *
 * 左右各偏 2.5px、每张再上错 `FAN_Y`、整体按序号转 ±1.1° —— 完全重合的话
 * 6 张卡看起来只有 1 张，「一个一个进来」就白演了。
 */
export function fanOffset(index: number, total: number): { ox: number; oy: number; rot: number } {
  const oy = -index * FAN_Y;
  return {
    ox: index % 2 === 1 ? 2.5 : -2.5,
    // `-0` 与 `0` 在 `Object.is` 下不相等：归一下，免得调用方写出 `-0px`
    oy: oy === 0 ? 0 : oy,
    rot: (index - (total - 1) / 2) * 1.1,
  };
}

/** 目的地：A = 「历史」页签，B = 推送按钮。 */
export type CommitDestKind = 'tab' | 'push';

/** 一段飞行的完整参数（全部由实测矩形推出来）。 */
export interface FlightPlan {
  /** 飞行时长 */
  dur: number;
  /** 中段横向缩放（穿组头与工具栏之间的空当时要足够窄） */
  sxMid: number;
  /** 卡片终态缩放（压扁） */
  sx: number;
  sy: number;
  /** 捆的终态缩放（比卡片小一号，到目的地时不比卡片显眼） */
  lx: number;
  ly: number;
  /** 相对摞锚点的位移 */
  dx: number;
  dy: number;
}

/**
 * 按目的地算飞行参数。
 *
 * 两条终态缩放都是**由实测尺寸推出来的**，不是拍的：
 * - A（页签）：`sx = min(0.20, (页签高/2)/卡片宽)` —— 页签短边 40px（第 10 条落地后），
 *   `sx` 仍是 0.20 这一档；到这一帧它已经是一条发丝，页签上不会留下方块；
 * - B（推送按钮）：`sx = 0.18`（36px，正好塞进按钮里），`sy = 0.06` 压扁。
 *
 * 中段宽度 `sxMid`：B 要横穿 ~400px，比 A 更需要窄，所以 0.36 vs 0.42。
 */
export function flightPlan(kind: CommitDestKind, pile: Point, dest: Box): FlightPlan {
  const toPush = kind === 'push';
  return {
    dur: toPush ? COMMIT_T.stuffPush : COMMIT_T.stuffTab,
    sxMid: toPush ? 0.36 : 0.42,
    sx: toPush ? 0.18 : Math.min(0.2, dest.height / 2 / FILE_CARD.w),
    sy: 0.06,
    lx: toPush ? 0.72 : 0.26,
    ly: toPush ? 0.14 : 0.1,
    dx: dest.left + dest.width / 2 - pile.x,
    dy: dest.top + dest.height / 2 - pile.y,
  };
}

/**
 * 这一轮要飞几张卡（10 个文件封顶 8 张）。
 *
 * 注意捆上标的是**真实总数**，不是 `flyCount` —— 少飞的那两张也得算进「N 个文件」。
 */
export function flyCountOf(fileCount: number): number {
  return Math.min(Math.max(0, Math.trunc(fileCount)), MAX_FLY);
}

/**
 * 这一轮要不要「聚集 → 打包 → 停留」（规范原话：「聚集到某处（**如果是一条则没有
 * 此步骤**），并短暂停留」）。
 *
 * 为什么单独抽成函数：提交、推送、推送所有三处都要判同一件事，散着写三个 `> 1`
 * 迟早有一处漏掉（漏了就会把「一条」演成「一批」——先搬到摞上、再打一个写着
 * 「1 个文件」的捆、还站住一下，纯属假批量）。单测也只钉这一条口径。
 */
export function needsBundle(fileCount: number): boolean {
  return fileCount > 1;
}

/**
 * 从起手到「可以再点一次」的总时长（ms）。
 *
 * 原型实测：A 1.25s（3 文件）/ 1.39s（6）/ 1.46s（10）；B 2.10s（6）/ 2.23s（10)
 * —— 这里的公式给的是**动画自身**的时长，实测值还含浏览器帧开销与推送那一段。
 *
 * 单条（`fly === 1`）**没有**聚团 / 建捆 / 停留这三段（见 `needsBundle`）：
 * 那一段 `singleFly` 已经把它直接送到目的地了，之后只剩 A 支那 120ms 的「历史行呼吸」——
 * 所以公式必须跟着分叉，两条口径不能共用一套加法。
 *
 * 口径说明（别误解成「按钮按它禁用」）：这个函数**目前只有单测在调用**，真正的
 * 「可以再点一次」由 hook 里的 `wait()` 链与 `finish()` 里的 `setActive(false)` 决定。
 * 它存在的意义是把「这套动效该演多久」写成可断言的数字（原型实测口径），
 * 将来谁要把按钮的禁用窗口接到这里，得先补上 `press` 是 fire-and-forget 这一笔
 * ——否则按它算出来的时长会比实测多 90ms。
 */
export function planMs(kind: CommitDestKind, fileCount: number): number {
  const fly = flyCountOf(fileCount);
  if (!needsBundle(fly)) {
    // 单条：直飞即落地，不再有第二段「压入」
    const tail = kind === 'tab' ? COMMIT_T.tabRow : 0;
    return COMMIT_T.press + COMMIT_T.singleFly + tail;
  }
  const gatherPhase =
    COMMIT_T.stagger * Math.max(0, fly - 1) +
    (COMMIT_T.gather - COMMIT_T.stagger - COMMIT_T.bundleLead) +
    (COMMIT_T.bundle - COMMIT_T.bundleLead + 10) +
    COMMIT_T.hold;
  const land = kind === 'push' ? COMMIT_T.stuffPush : COMMIT_T.stuffTab + COMMIT_T.tabRow;
  return COMMIT_T.press + gatherPhase + land;
}

/** A 支落点：页签**中心**（页签宽度随字号变，必须实测）。 */
export function tabCentre(box: Box): Point {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/**
 * 该给哪些行加「淡成占位」。
 *
 * 只标前 `MAX_FLY` 张有卡片的行不够 —— 第 9/10 行没有任何卡片会飞回去解锁，
 * 漏掉就会**永久灰死**。所以这里是「全部暂存行」，失败时整片恢复。
 */
export function rowsToDim(totalRows: number): number[] {
  return Array.from({ length: Math.max(0, totalRows) }, (_, index) => index);
}

/**
 * 提交信息输入框**是否已经折行**（v0.3.17 · 计划第 26 条的收口）。
 *
 * **历史**：卡片摞原来压在提交框右上角（锚点 = 按钮中心 −48 / 输入框上沿 −18），
 * 卡片宽 200px —— 单行文案时右缘 ≤547px 走得很稳；一旦文案折成两行，输入框右缘
 * 到 ~624px，卡片左缘的物理上限只有 572px，任何压入路径都会切到第二行。
 * 当时按 C14③「拿不到完整几何就不演」处理：折行就完全不建卡片层。
 *
 * **现在**：摞已经搬到统一的聚集点（底部消息提示上方，见 `hooks/motionDock.ts`），
 * 不再与输入框抢右缘，这条几何约束**已经不成立**了。判据先原样保留（行为不变、
 * 不静默放开一个既有产品决定），等下一轮确认是否整体放开 —— 放开时
 * `measureWrapped` 与这里一起删，别只删一半。
 *
 * 判据用 `scrollHeight > clientHeight + 1`：`+1` 是给亚像素取整留的余量（Chromium
 * 偶发返回 41.6 / 41.4 这种值，差 0.2 不该被当成折行）。量不到（`clientHeight <= 0`，
 * jsdom / 还没布局）时返回 `false` —— 那种情况几何检查自己会失败并降级，
 * 不该在这里凭空判成「折行」。
 */
export function isMessageWrapped(scrollHeight: number, clientHeight: number): boolean {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) {
    return false;
  }
  if (clientHeight <= 0) {
    return false;
  }
  return scrollHeight > clientHeight + 1;
}
