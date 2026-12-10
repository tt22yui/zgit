/**
 * 内联 SVG 图标集（全部搬自 `prototype/app.js` 的 `ICON` 表与 `index.html`）。
 *
 * 为什么不用图标库：原型阶段只有 20 个 16px 线性图标，内联可以做到零依赖、
 * 颜色跟随 `currentColor`、体积最小；`styles.css` 已按类名约定好尺寸。
 */
import type { ReactElement, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

/** `IconMark` 专有开关：单色模式（整块字标跟 `currentColor` 走，落浅底时用）。 */
interface IconMarkProps extends IconProps {
  mono?: boolean;
}

/**
 * 品牌标记（标题栏左上；mac 上同一个字形放在右端，容器从圆角方块换成圆）。
 *
 * 图形语言与应用图标（prototype/app-icon.svg）一致：泳道里的三个节点。
 * v0.3.2 把 IconMark 与 IconMarkDot 合成一个，统一成应用图标的构图。
 *
 * 2026-11-28（方案 A）：
 * - 三个节点**统一实心**，不再用空心 / 中心点区分提交类型；
 * - 主干染 #4c8dff（= lane-0 蓝），分支染 #2fbf87（= lane-1 绿），与应用内泳道同色；
 * - 标题栏那块 .brand-mark 的底色随之改成 --brand-tile（v1.2.1 起是烧橙，跟应用图标同族）。
 *
 * 三个小尺寸上的决定（16px 是唯一要过的关）：
 * 1. 外径统一 2.15（20 viewBox）：三颗实心节点视觉重量一致；
 * 2. 连线 1.25：与 512 图标里的 26 折算接近，16px 下不被抗锯齿糊成灰线；
 * 3. 连线止于节点边缘：实心节点盖住线头，环心不会露出小线头（旧空心版的处理）。
 *
 * 浅底场景（首屏 Guard 的 48px 字标画在页面底色上）用 mono：整块字标跟 currentColor ——
 * 品牌蓝 / 绿压浅底只有约 2~3:1，单色 accent 反而更稳。
 * Splash.tsx 的 SplashGlyph 是第三种用法：512 几何 + 泳道色，不走这里的 16px 光学坐标。
 */
export function IconMark({ mono = false, ...rest }: IconMarkProps): ReactElement {
  const trunk = mono ? 'currentColor' : '#4c8dff';
  const branch = mono ? 'currentColor' : '#2fbf87';
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" {...rest}>
      {/* 连线先画，节点压在上面（= 图标里的层次） */}
      <path d="M6.5 8.15v3.55" stroke={trunk} strokeWidth="1.25" strokeLinecap="round" />
      <path
        d="M6.5 6h5.3a1.6 1.6 0 0 1 1.6 1.6"
        stroke={branch}
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      {/* 左上 / 左下：实心，跟主干同色 */}
      <circle cx="6.5" cy="6" r="2.15" fill={trunk} />
      <circle cx="6.5" cy="14" r="2.15" fill={trunk} />
      {/* 右下：实心，跟分支同色 */}
      <circle cx="13.4" cy="9.9" r="2.15" fill={branch} />
    </svg>
  );
}

/**
 * 应用图标本体（烧橙圆角底板 + 泳道字形），登录弹窗顶部那颗 56px 的品牌标。
 *
 * 为什么不用 `IconMark`：`IconMark` 是**标题栏的 16px 光学版**（20 viewBox、三颗统一
 * 实心、连线 1.25），为的是小尺寸下不糊。放在 56px 的登录卡上它只是一个漂着的符号，
 * 看不出「这是 ZGit 自己在等你登录」。这里直接搬 `src-tauri/icons/icon.svg` 的 512 几何
 * 与配色（含底板渐变），与用户双击的那个图标一模一样。
 *
 * 三处必须跟图标文件同步（改图标时一起改）：底板渐变 `#70270F → #64210E`、主干 `#4c8dff`、
 * 分支 `#2fbf87`；左下 / 右下是**空心环**（环宽 19）而不是实心节点 —— 这不是疏忽，
 * 图标文件里就是这么画的（实心 / 空心 / 空心带中心点，对应泳道里的三种提交）。
 *
 * ⚠️ 渐变用固定 id，所以**全文档只能有一份**：`url(#zg-tile)` 取的是文档里第一个定义，
 * 而定义落在 `display: none` 的子树里时浏览器解析不到（实测：两个实例、第一个被隐藏时，
 * 第二颗图标会丢掉底板、只剩裸字形）。登录弹窗全局只有一个，符合这个前提；
 * 将来要在别处复用，得先给 id 加后缀。
 */
export function IconAppTile(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true" {...props}>
      <defs>
        <linearGradient id="zg-tile" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#70270F" />
          <stop offset="1" stopColor="#64210E" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill="url(#zg-tile)" />
      {/* 连线先画，节点压在上面（与 icon.svg 的层次一致） */}
      <path
        d="M178 160V352"
        stroke="#4c8dff"
        strokeWidth="26"
        fill="none"
        strokeLinecap="round"
      />
      <path
        d="M178 160H270Q330 160 330 220V248"
        stroke="#2fbf87"
        strokeWidth="26"
        fill="none"
        strokeLinecap="round"
      />
      <circle cx="178" cy="160" r="46" fill="#4c8dff" />
      <circle cx="178" cy="352" r="36.5" fill="none" stroke="#4c8dff" strokeWidth="19" />
      <circle cx="330" cy="248" r="36.5" fill="none" stroke="#2fbf87" strokeWidth="19" />
      <circle cx="330" cy="248" r="11" fill="#2fbf87" />
    </svg>
  );
}

/**
 * 复制（两个叠在一起的圆角方框）。
 *
 * 与 `IconPen` / `IconTrash` 同一套 16px 光学笔宽（1.4~1.5）：登录弹窗的授权码旁边
 * 只有这一颗图标按钮，形状要一眼读成「复制」，不能是「保存」或「新建」。
 */
export function IconCopy(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect x="5.6" y="5.6" width="7.9" height="7.9" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M10.4 5.6V3.7c0-.66-.54-1.2-1.2-1.2H3.7c-.66 0-1.2.54-1.2 1.2v5.5c0 .66.54 1.2 1.2 1.2h1.9"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * GitHub 标记（品牌字形，24 网格实心路径）。
 *
 * 只有一个用法：登录弹窗的「使用 GitHub 登录」。用商标原形而不是项目里的线性图标风格 ——
 * 这颗按钮说的是「去 GitHub 那边授权」，认出那个猫头才是它唯一的职责。
 */
export function IconGitHub(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

/**
 * 分支。
 *
 * 连线（v0.3.8）：老写法是 `M6.9 4.4c2 0 2.7 1.1 2.7 2.7` —— 三次贝塞尔的两个控制点
 * 都贴在拐角外侧，16px 下拐点会「先冲出去再折回来」，看起来是个硬角。现在改成
 * 与 `prototype/app-icon.svg` 同一套语言（那条是 `M178 160 H270 Q330 160 330 220 V248`）：
 * **横 → 二次贝塞尔圆角 → 竖**，两端切线分别水平 / 垂直，拐角是真正的圆角。
 *
 * 三处细节：
 * 1. 起笔在左上圆环的右缘（`6.9` = cx 5 + r 1.9），收笔落在右圆的**环带内**
 *    （`y 5.5` 在 4.4~5.8 之间）—— 同色描边叠在一起，读起来就是「线钻进了圆里」，
 *    不会在环心露出一个小线头（IconMark 的实心节点同样止于边缘）；
 * 2. 圆角半径 1.5（横 10 → 11.5，竖 4 → 5.5），比 1.9 的节点半径小一档，
 *    这样拐弯不会顶到右圆的轮廓；
 * 3. `strokeLinejoin="round"`：拐角处两段描边的接缝补圆，否则细线在 16px 下会缺一个小角。
 */
export function IconBranch(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="5" cy="4" r="1.9" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5" cy="12" r="1.9" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="11.5" cy="7" r="1.9" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M5 5.9v4.2M6.9 4H10Q11.5 4 11.5 5.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 远程分支（云）。 */
export function IconCloud(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.6 12.2h6.9a2.7 2.7 0 0 0 .3-5.4 3.9 3.9 0 0 0-7.5-1 2.8 2.8 0 0 0 .3 6.4Z"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

/** 本地（显示器）。 */
export function IconDesktop(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect x="2" y="3" width="12" height="8" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 11v2.4M5.9 13.4h4.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/** 标签。 */
export function IconTag(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path d="M3 3h5.4l4.6 4.6-5.4 5.4L3 8.4V3Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <circle cx="5.8" cy="5.8" r="1" fill="currentColor" />
    </svg>
  );
}

/** 加号。 */
export function IconPlus(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path d="M6 2v8M2 6h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** 勾选。 */
export function IconCheck(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <path d="M2 5.2 4 7.2 8 3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 排序：上下两个箭头（侧栏「标签 / 贮藏」分区头，18px 按钮里 12px 光学版）。 */
export function IconSort(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.2 9.4V2.8M4.2 2.8 2.4 4.6M4.2 2.8l1.8 1.8"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.8 2.6v6.6M7.8 9.2 9.6 7.4M7.8 9.2 6 7.4"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 减号（复选框半选）。 */
export function IconMinus(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <path d="M2 5h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/** 关闭（×）。 */
export function IconClose(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <path d="M2.2 2.2l5.6 5.6M7.8 2.2 2.2 7.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 最大化（标题栏第二键）。
 *
 * 与 `IconMinus` / `IconClose` 同为 10×10 viewBox；无边框标题栏里由
 * `.win-ctl-btn svg { stroke-width: 1 }` 统一压成 1px 发丝描边（Windows 11 观感）。
 */
export function IconMaximize(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

/** 向下还原（最大化状态下替换「最大化」图标）：两个错位方框。 */
export function IconRestore(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 10" fill="none" aria-hidden="true" {...props}>
      <path d="M3.5 3V0.5H9.5V6.5H7" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
      <rect x="0.5" y="3.5" width="6" height="6" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

/** toast 成功。 */
export function IconOk(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.2 8.2 7.1 10 10.9 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** toast 信息。 */
export function IconInfo(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="4.9" r=".9" fill="currentColor" />
    </svg>
  );
}

/** toast 警告。 */
export function IconWarn(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path d="M8 2.6 14 13H2L8 2.6Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 6.6v3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="11.3" r=".8" fill="currentColor" />
    </svg>
  );
}

/** 空态（立方体）。 */
export function IconEmpty(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5v-7Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="m4 8.5 8 4.5 8-4.5M12 13v7" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

/** 搜索。 */
export function IconSearch(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="7.2" cy="7.2" r="4.4" stroke="currentColor" strokeWidth="1.4" />
      <path d="m10.6 10.6 2.6 2.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** 贮藏（层叠）。 */
export function IconArchive(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path d="M8 2.6 14 6 8 9.4 2 6l6-3.4Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="m2 9.3 6 3.4 6-3.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 文件夹。 */
export function IconFolder(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M1.8 4.4c0-.5.4-.9.9-.9h3.1l1.3 1.5h5.3c.5 0 .9.4.9.9v6c0 .5-.4.9-.9.9H2.7c-.5 0-.9-.4-.9-.9V4.4Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 终端。 */
/**
 * 克隆仓库：两份叠放的仓库方块 = "把这个仓库复制一份到本机"。
 *
 * 试过的两版都被 15px 否决：① 云 + 云内下箭头（SourceTree/VS Code 那套）——箭头在
 * 15px 下糊成一个点；② 云 + 右下角独立箭头 —— 箭头只剩 3px，比蚂蚁还小。
 * 叠方块是纯轮廓，最小尺寸也不会糊，且和 `IconPlus`（新建）、`IconFolder`（打开）
 * 在形状上完全不撞。
 */
export function IconClone(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect
        x="2.6"
        y="2.6"
        width="6.8"
        height="6.8"
        rx="1.6"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <rect
        x="6.6"
        y="6.6"
        width="6.8"
        height="6.8"
        rx="1.6"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

export function IconTerminal(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect x="1.8" y="3.4" width="12.4" height="9.2" rx="1.4" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M4.6 6.5 6.7 8.4 4.6 10.3M8.3 10.5h3.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 编辑器（< />）。 */
export function IconCode(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M6.2 5 3.4 8l2.8 3M9.8 5l2.8 3-2.8 3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 文件类型图标组（v0.1.0，变更列表用）。
 *
 * 为什么是这三个 + 复用 [`IconFolder`] / [`IconCode`]：变更列表以前只有一颗状态
 * 徽标，行内没有任何「这是一个文件」的形状线索，整片读起来像表格。补图标不是
 * 装饰 —— 它给出「可点开 / 可展开的对象」这一层语义，且是文件管理器最基础的信号。
 *
 * 三个形状刻意做得**轮廓不同**（竖长纸张 / 横长方框 / 空白纸张），14px 下靠外形
 * 分辨而不是靠细节：线宽沿用 `IconFolder` / `IconCode` 的 1.3~1.4，与图标集同档。
 */
export function IconFileDoc(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.2 1.9h4.6L12 4.8V14H4.2z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8.8 1.9v2.9H12" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path
        d="M6.1 8.4h4M6.1 10.9h2.7"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 未知类型的文件：只画一张空白纸张（有折角，和文档图标同族但更轻）。 */
export function IconFilePlain(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.2 1.9h4.6L12 4.8V14H4.2z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8.8 1.9v2.9H12" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

/** 图片文件：横放的相框 + 山 + 一个太阳点。 */
export function IconFileImage(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect
        x="2.2"
        y="3.4"
        width="11.6"
        height="9.2"
        rx="1.2"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M2.6 10.8 5.5 7.9l2.2 2.2 1.7-1.4 3.9 3.4"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="5.9" cy="6.2" r="1" fill="currentColor" />
    </svg>
  );
}

/**
 * 刷新（圆环 + 缺口处的实心箭头）。
 *
 * 第一版是「细描边弧 + L 形折线箭头」，15px 下缺口的 46° 和折线的两笔挤在一起，
 * 看上去就是个缺了口的小圆圈 —— 用户认不出这是刷新。这版换成标准符号：
 * 圆周缺口开在右上，箭头是实心块（15px 下仍有 3px 左右的实心面积）。
 * 线宽 ≈2/24 ≈ 1.3/16，和同排的文件夹 / 终端 / 尖括号图标一致。
 */
export function IconRefresh(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-8 8s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
    </svg>
  );
}

/** 提交（节点）。 */
export function IconCommit(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="3.2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M12 3v5.8M12 15.2V21" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** 太阳（浅色主题）。 */
export function IconSun(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className="icon-sun" {...props}>
      <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M12.8 3.2l-1.1 1.1M4.3 11.7l-1.1 1.1"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 月亮（深色主题）。 */
export function IconMoon(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className="icon-moon" {...props}>
      <path
        d="M13.2 9.6A5.4 5.4 0 0 1 6.4 2.8a5.4 5.4 0 1 0 6.8 6.8Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 帮助。 */
export function IconHelp(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M6.3 6.2c0-1 .8-1.7 1.7-1.7s1.7.6 1.7 1.6c0 1.2-1.6 1.3-1.6 2.6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.5" r=".9" fill="currentColor" />
    </svg>
  );
}

/** 下拉箭头。 */
export function IconChevron(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true" className="chev" {...props}>
      <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * 拉取（下箭头 + 底线）—— `IconPush` 的垂直镜像，工具栏「拉取」按钮用。
 *
 * 之前这颗按钮借的是 `IconUpdateAll`（两支下箭头 + 底线），那枚图标的语义是
 * 「多个分支一起更新」；配上「拉取」这个单一动作的文案，图标和文案是错位的。
 * 推送/拉取本来就该是同一枚镜像：一个往下拿、一个往上送。
 */
export function IconPull(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8 2.5v8M8 10.5 4.8 7.3M8 10.5l3.2-3.2M3 13.2h10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 推送（上箭头 + 顶线）。 */
export function IconPush(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8 13.5v-8M8 5.5 4.8 8.7M8 5.5l3.2 3.2M3 2.8h10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 「一键推送」（提交 + 标签）：两支上箭头 + 顶线，和单支的 `IconPush` 一眼分得开。 */
export function IconPushAll(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M5.4 12.6V4.4M5.4 4.4 3.4 6.4M5.4 4.4l2 2M10.6 12.6V4.4M10.6 4.4l-2 2M10.6 4.4l2 2M3 2.2h10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 更新所有分支（两条反向箭头 = 同步）。
 *
 * 原来是「两支下箭头 + 底线」，和 `IconForcedUpdate`（同样是双下箭头 + 底线）只靠
 * 底线粗细区分，16px 下几乎分不出来。换成双向箭头：语义是「把各个分支都对齐到上游」，
 * 形态上也不再和「强制更新」撞。
 */
export function IconUpdateAll(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M12.6 5.6H4.2M4.2 5.6 6.4 3.4M4.2 5.6l2.2 2.2M3.4 10.4h8.4M11.8 10.4 9.6 8.2M11.8 10.4l-2.2 2.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 变基更新（「拉取」caret 菜单里那一项，`git pull --rebase`）。
 *
 * 语义：一颗提交被**抬到**下面那条基线之上 —— 就是「本地提交重放到远端最新之上」。
 *
 * 为什么是朝上的箭头而不是朝下：朝下 + 一条底线已经有两张脸了（`IconPull` 的
 * 「往下拿」、`IconForcedUpdate` 的「双箭头压到底板上」），再来一张在 15px 下必然
 * 认错。朝上 + 圆点 + 基线这个组合在这个图标族里是唯一的。
 */
export function IconRebase(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      {/* 被重放的提交：悬在上方的圆点 */}
      <circle cx="12" cy="5.6" r="2" stroke="currentColor" strokeWidth="1.6" />
      {/* 朝上的箭头 = 「叠到下面那条基线之上」 */}
      <path
        d="M12 15.4V9.8M9.4 12.4 12 9.8l2.6 2.6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* 基线：远端最新 */}
      <path d="M3.6 19.4h16.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 合并更新（「拉取」caret 菜单里那一项，`git pull --no-rebase`）。
 *
 * 语义就是一张 git 图的「两条线并成一条」：左边是当前分支的尖端，右边是远端那条，
 * 汇合点就是这次生成的合并提交。
 *
 * 与 `IconRebase` 是同一件事的两种解法，形态刻意分开：变基是「圆点 + 朝上箭头 + 基线」，
 * 合并是「两点 + 汇合线」，15px 下不会认错。
 */
export function IconMerge(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      {/* 左边是当前分支（一直往下），右边是远端那条，中途并进左边 */}
      <path
        d="M7 4.4v15.2M17 4.4v2.6c0 3.4-2.8 5.8-6.2 5.8H7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* 两条分支的尖端 */}
      <circle cx="7" cy="4.4" r="1.9" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="17" cy="4.4" r="1.9" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/**
 * 强制更新（「拉取」caret 菜单里那一项）。
 *
 * 必须和 `IconUpdateAll`（同样是双下箭头 + 底线）**一眼能分开**：
 * 这里把底线画粗一档（`strokeWidth` 2.2 vs 整体的 1.6）——「箭头压到一块硬地板上」
 * 就是「用远端覆盖本地」的意思。24 viewBox 是菜单图标的口径（与 `IconCommit` 一致）。
 */
export function IconForcedUpdate(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M9 5.5v7.2M9 12.7 6 9.7M9 12.7l3-3M15 5.5v7.2M15 12.7l-3-3M15 12.7l3-3"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M3.5 18.6h17" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 强制推送（「推送」caret 菜单里那一项，v0.3.18）。
 *
 * 是 `IconForcedUpdate` 的**严格镜像**：双箭头朝上 + 头顶一条粗顶板。
 * 「箭头压到一块硬地板上」= 用本地覆盖远端，方向从「往下拿」翻成「往上压」。
 *
 * 为什么必须与它成对：这两项在同一行按钮的两个 caret 里，语义又正好相反
 * （一个用远端盖本地、一个用本地盖远端）。翻转方向是唯一能在 15px 下
 * 一眼读出来的区别，换任何别的构图（加锁、加闪电）都会先被认成同一个图标。
 */
export function IconForcePush(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M9 18.5v-7.2M9 11.3 6 14.3M9 11.3l3 3M15 18.5v-7.2M15 11.3l-3 3M15 11.3l3 3"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M3.5 5.4h17" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 撤销（`git reset --soft HEAD~1` 那一项）：向左回转的弯箭头。
 *
 * 只画「回去」这一件事，不叠「提交节点」之类的第二语义 —— 15px 下多一笔就是糊。
 * 形状上离它最近的旧图标是 `IconPull`，但那是「往下拿」，方向不同，不能顶替。
 */
export function IconUndo(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path
        d="M9.4 5.8 4.8 10.4l4.6 4.6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4.8 10.4h8.3a4.6 4.6 0 0 1 0 9.2H9.6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ==================== v0.3 新增（设置 / 视图切换 / 折叠箭头） ==================== */

/** 设置（齿轮滑块，照原型 `#settingsBtn`）。 */
export function IconSettings(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.3 5h3.1M9.1 5h4.6M2.3 11h4.6M10.5 11h3.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="7.3" cy="5" r="1.6" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8.7" cy="11" r="1.6" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

/**
 * 账号（头像剪影：一颗头 + 一道肩弧）。
 *
 * 与 `IconSettings` 严格同族：同一个 16 viewBox、同一条 1.4 描边、同样的圆端点 ——
 * 两颗键在标题栏里紧挨着排成一行，笔画粗细或坐标尺度差一点就会看成两套图标。
 * 所以这里不追求「更像某个现成图标库的头像」，只保证与齿轮同一只手画的。
 *
 * 几何上的两个数（16px 下是唯一要过的关）：
 * - 头 `r=2.4`（实心齿轮的滑片是 `r=1.6` 的空心圆）—— 空心小圆在这里会缩成一个点；
 * - 肩弧是**正好半圆**（半径 4.7 = 两端点距 9.4 的一半），顶端落在 y=8.5，
 *   与头底 7.8 留 0.7 的空隙：贴上去的话 16px 下两道笔画像糊成一坨。
 */
export function IconUser(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="5.4" r="2.4" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M3.3 13.2a4.7 4.7 0 0 1 9.4 0"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 视图切换 · 变更（照原型 `.vs-btn[data-view=changes]`）。 */
export function IconChanges(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <rect x="2.6" y="3" width="10.8" height="10" rx="1.6" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.2 6.4h5.6M5.2 9.2h3.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/** 视图切换 · 历史（照原型 `.vs-btn[data-view=history]`）。 */
export function IconHistory(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="8" r="5.6" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 5.1V8l2 1.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 视图切换 · 树状（v0.3.18 从 `ChangeList.tsx` 提上来）。
 *
 * 原来只服务于变更列表的组头，所以留在组件里并写着「不值得进 `Icons.tsx`」；
 * v0.3.18 起详情面板的文件清单标题也要用它（两处都是「树状 / 平铺」同一个开关），
 * 一份图形两处引用，就该和其它图标住在一起 —— 否则迟早出现「左边改了、右边没改」。
 *
 * 13×13 是列表头的口径（同排的 `.chg-bulk.ico svg` 是 15×13）；`width` / `height`
 * 写在 `{...props}` 之前，调用方仍可按需覆盖。
 */
export function IconTree(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.5 3h3M2.5 11h3M2.5 7h9M5.5 7v4M5.5 7V3"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <circle cx="2.5" cy="3" r="1" fill="currentColor" />
      <circle cx="2.5" cy="7" r="1" fill="currentColor" />
      <circle cx="2.5" cy="11" r="1" fill="currentColor" />
    </svg>
  );
}

/** 视图切换 · 平铺（三条等长横线 + 行首点；与 [`IconTree`] 同族，v0.3.18 提上来）。 */
export function IconFlat(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true" {...props}>
      <path d="M4.5 3.5h7M4.5 7h7M4.5 10.5h7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="2.2" cy="3.5" r="0.9" fill="currentColor" />
      <circle cx="2.2" cy="7" r="0.9" fill="currentColor" />
      <circle cx="2.2" cy="10.5" r="0.9" fill="currentColor" />
    </svg>
  );
}

/** 折叠箭头（侧栏分区标题左侧，CSS 负责旋转）。 */
export function IconCaret(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.4 2.8 7.6 6l-3.2 3.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 子菜单箭头（右键菜单「忽略 ▸」）。 */
export function IconSubArrow(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path
        d="M4.4 3 7.6 6l-3.2 3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 图钉（v0.9，固定标签，PIN-01）。
 *
 * 只用 `currentColor` 描边：固定区的标签颜色跟着标签走（未固定 / 激活 / 未加载三态），
 * 钉死一个色值会在浅色主题的浅底上看不见。12px 由 `.rt-pin` 的尺寸控制。
 */
export function IconPin(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M6.1 1.9h3.8l-.7 4.1 2.7 2.5H3.5l2.7-2.5-.1-4.1z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8 8.5V14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 暂存方向（↓）：文件「往下走」进入已暂存框。
 *
 * 为什么用箭头而不是「暂存 / 取消暂存」两个词：这两颗按钮永远出现在固定位置，
 * 方向与位置一一对应（未暂存框在上、已暂存框在下），箭头本身就是说明；
 * 文字版在 240px 侧栏里要把 `+12 −4` 那列挤掉 58px（见 `styles.css` 里 `row-act` 的注释）。
 * 可读名字由 `aria-label` / `title` 承担，纯图标不影响读屏。
 */
export function IconArrowDown(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8 3v9.1M4.4 8.5 8 12.1l3.6-3.6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 取消暂存方向（↑）：文件「往上升」回到未暂存框。 */
export function IconArrowUp(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M8 13V3.9M4.4 7.5 8 3.9l3.6 3.6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 全部暂存（↓↓↓）：三支并列的箭头 = 「整组一起走」，与行内的单箭头形成对照。
 *
 * 三支之间留 5px（4 → 9 → 14），描边 1.4 而不是 1.5 —— 三行并排时再粗一点就糊成一块。
 */
export function IconAllDown(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 18 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.7 9.4 4 11.4l1.3-2M4 3v8.4M7.7 9.4 9 11.4l1.3-2M9 3v8.4M12.7 9.4 14 11.4l1.3-2M14 3v8.4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 全部取消暂存（↑↑↑）。 */
export function IconAllUp(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 18 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.7 6.6 4 4.6l1.3 2M4 13V4.6M7.7 6.6 9 4.6l1.3 2M9 13V4.6M12.7 6.6 14 4.6l1.3 2M14 13V4.6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 重命名（铅笔，2026-11-30）：标签右键菜单组头那一颗。 */
export function IconPen(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M10.9 2.4a1.4 1.4 0 0 1 2 0l.7.7a1.4 1.4 0 0 1 0 2L6 12.7l-3.2.7.7-3.2z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M9.8 3.5 12.5 6.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 删除（垃圾桶，2026-11-30）：
 * 与 `IconClose` 的分工——× 是「移除这条归属」，垃圾桶是「这个分组不要了」。
 * 两者在同一个组头里并排出现，形状必须一眼分开。
 */
export function IconTrash(props: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M2.8 4.2h10.4M6.2 4.2V2.9h3.6v1.3M4.1 4.2l.6 8.9h6.6l.6-8.9"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
