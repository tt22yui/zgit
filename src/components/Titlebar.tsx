/**
 * A 区：标题栏（v0.3 A-01 / A-04 / A-05 / A-06）。
 *
 * 结构（Windows）：`[logomark] [仓库标签条 … +] [grow 拖拽区] [设置] [三键]`
 * （mac 的品牌标记收在最右，见下方「macOS 差异」）
 *
 * 与一期的差异：
 * - 删掉品牌文字 / 版本号 / 仓库芯片 / 主题按钮 / 帮助按钮（主题与快捷键都收进设置弹窗）；
 * - 仓库切换器由 `RepoTabs` 承担，`+` 复用 `RepoMenu`；
 * - 拖拽区：`.titlebar` 保留 `data-tauri-drag-region`，标签条内部按钮**不加**该属性；
 *   标签少时中段留下一个 `.grow` 拖拽块，否则窗口拖不动。
 *   **最大化时这里不变**：标题栏仍可按住拖动（预期动作）；被限制的是内容区空白，
 *   见 `useWindowDrag`。
 *
 * macOS 差异（只有两处）：
 * - 品牌标记从最左挪到**最右**（设置键之后）；
 * - 品牌标记的容器从圆角方块换成圆（`.brand-mark` 的 `border-radius: 50%`）。
 *
 * v0.3.2：mac 原来还额外用了一颗「全实心节点」的变体图标（`IconMarkDot`）。应用图标
 * 换成「实心 / 空心 / 空心 + 点」三种节点之后，那颗变体变成了**第三套**说法 ——
 * 两个平台现在共用同一个 `IconMark`，只有容器形状不同。
 *
 * 为什么用「同一个节点按平台放在不同位置」而不是 CSS `order`：
 * `styles.css` 有一条 CSS 契约测试（`DetailPanel.commitBox.css.test.ts`）禁止任何非
 * `.detail` 规则声明 `order` —— `order` 是 E 区提交框两行布局专用机制，外溢到别处
 * 可能搅乱右键菜单 / 下拉 / 状态栏的 flex 顺序。所以位置在渲染时决定，CSS 只管形状。
 * Windows 分支下末尾那个 `{null}` 不产生任何节点，DOM 仍是 v0.4 定稿的
 * `[标记][标签][设置][三键]`，视觉与可访问性（Tab 序列）都零变化。
 */
import type { ReactElement } from 'react';

import { useDragRegion } from '../hooks/useDragRegion';
import { PLATFORM } from '../lib/platform';
import { useAppStore } from '../store';
import { IconMark, IconSettings } from './Icons';
import { RepoTabs } from './RepoTabs';
import { tipIcon } from './Tooltip';
import { WindowControls } from './WindowControls';

export function Titlebar(): ReactElement {
  const overlay = useAppStore((state) => state.overlay);
  const setOverlay = useAppStore((state) => state.setOverlay);
  /*
   * 有新版本时设置键上挂一颗红点。结论来自 store 里那一份（探测 / 手动检查都写它，
   * 见 `store.updateInfo`）—— 标题栏是常驻的，用户不必先去开设置弹窗才知道该更新。
   *
   * 只做提示，不做任何后续动作：红点把用户引到设置 → 关于里的「更新到 vX」，
   * 而更新这件事唯一的**起点**是确认弹窗里那一下点击（`confirmRoutes.tsx`）——
   * 按下之后下载 / 校验 / 替换 / 重启才整条自动跑完。
   */
  const updateInfo = useAppStore((state) => state.updateInfo);
  const dragRegion = useDragRegion();
  const settingsOpen = typeof overlay === 'object' && overlay !== null && overlay.kind === 'settings';

  /**
   * 品牌标记只构造一次、按平台放在两端之一。
   * `PLATFORM` 是 UA 派生的模块级常量，渲染期不会变，所以这里不做状态订阅。
   */
  const brand = (
    <div className="brand" data-tauri-drag-region="deep">
      <span className="brand-mark" aria-hidden="true">
        <IconMark />
      </span>
    </div>
  );

  return (
    <header
      className="titlebar"
      data-region="A"
      data-tauri-drag-region=""
      onMouseDown={dragRegion.onMouseDown}
      onDoubleClick={dragRegion.onDoubleClick}
    >
      {/* Windows：仍在最左；mac：这个位置留空，红绿灯右侧直接是仓库标签条 */}
      {PLATFORM === 'mac' ? null : brand}

      <RepoTabs />

      {/* 标签少时中段要能拖窗口（标签条自己 flex:1，但按钮区域不能拖） */}
      <div className="grow" data-tauri-drag-region="" />

      <button
        className="icon-btn"
        type="button"
        id="settingsBtn"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
        /*
         * 主描述始终是「设置」（气泡主行不变），有新版本时只把说明行换掉；
         * 红点本身是纯装饰（`aria-hidden`），读屏听不到它 —— 所以可访问名
         * 必须在有更新时补出「有新版本 vX」，否则这条提示对读屏用户完全不存在。
         */
        {...tipIcon(
          updateInfo === null
            ? { title: '设置', desc: '主题 / 列表 / 提交 / 工具 / 快捷键' }
            : { title: '设置', desc: `有新版本 v${updateInfo.version}，在「关于」里更新` },
          updateInfo === null ? '设置' : `设置（有新版本 v${updateInfo.version}）`,
        )}
        onClick={() => {
          setOverlay(settingsOpen ? null : { kind: 'settings' });
        }}
      >
        <IconSettings />
        {updateInfo === null ? null : <span className="icon-dot" aria-hidden="true" />}
      </button>

      <WindowControls />

      {/* mac：品牌标记收在右端；`WindowControls` 在 mac 返回 null，它就是最后一个节点。
          Windows：这里渲染 null，DOM 与改造前完全一致。 */}
      {PLATFORM === 'mac' ? brand : null}
    </header>
  );
}
