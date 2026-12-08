/**
 * A 区：标题栏（v0.3 A-01 / A-04 / A-05 / A-06）。
 *
 * 结构（Windows）：`[logomark] [仓库标签条 … +] [grow 拖拽区] [账号] [设置] [三键]`
 * （mac 的品牌标记收在最右，见下方「macOS 差异」）
 *
 * 与一期的差异：
 * - 删掉品牌文字 / 版本号 / 仓库芯片 / 主题按钮 / 帮助按钮（主题与快捷键都收进设置弹窗）；
 * - 仓库切换器由 `RepoTabs` 承担，`+` 复用 `RepoMenu`；
 * - 拖拽区：`.titlebar` 保留 `data-tauri-drag-region`，标签条内部按钮**不加**该属性；
 *   标签少时中段留下一个 `.grow` 拖拽块，否则窗口拖不动。
 *   **最大化时这里不变**：标题栏仍可按住拖动（预期动作）；被限制的是内容区空白，
 *   见 `useWindowDrag`。
 * - 账号键（本版新增）落在齿轮**左侧**：它是「我是谁 / 我怎么证明自己」这类
 *   **会反复回访**的设置，与「装好就不动」的偏好分开；两者都是 `icon-btn`，
 *   位置差一格就够区分，不需要分组框。顺序（账号在左）在 Windows 与 mac 上都一样，
 *   见下方 `[账号][设置]` 那段 JSX。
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
 * Windows 分支下末尾那个 `{null}` 不产生任何节点，DOM 是
 * `[标记][标签][账号][设置][三键]`，视觉与可访问性（Tab 序列）都按这个顺序走：
 * 「账号 → 设置 → 三键」—— 越靠右越「不常动」。
 */
import type { ReactElement } from 'react';

import { useDragRegion } from '../hooks/useDragRegion';
import { PLATFORM } from '../lib/platform';
import { useAppStore } from '../store';
import { IconMark, IconSettings, IconUser } from './Icons';
import { RepoTabs } from './RepoTabs';
import { tipIcon } from './Tooltip';
import { WindowControls } from './WindowControls';

export function Titlebar(): ReactElement {
  const overlay = useAppStore((state) => state.overlay);
  const setOverlay = useAppStore((state) => state.setOverlay);
  /*
   * v1.1.5：这里**不再**为「有新版本」挂红点。
   * 标题栏常驻，一颗红点等于长期催更；更新改成纯手动，入口只在「设置 → 关于」，
   * 用户不主动去看就完全无感。
   */
  const dragRegion = useDragRegion();
  const settingsOpen = typeof overlay === 'object' && overlay !== null && overlay.kind === 'settings';
  /*
   * 账号弹窗是否开着。判据与 `settingsOpen` 同形，别写成 `overlay !== null`：
   * 打开着错误弹窗时，账号键的 `aria-expanded` 必须是 `false`。
   */
  const accountOpen = typeof overlay === 'object' && overlay !== null && overlay.kind === 'account';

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
        id="accountBtn"
        aria-haspopup="dialog"
        aria-expanded={accountOpen}
        /*
         * 纯图标键：可访问名与气泡文案都由 `tipIcon` 给。
         * 气泡是「账号 / 署名与各站点凭据」—— 标题只写「账号」的话，
         * 点开之前没人猜得到里面管的是署名加凭据。
         */
        {...tipIcon({ title: '账号', desc: '署名与各站点凭据' }, '账号')}
        onClick={() => {
          setOverlay(accountOpen ? null : { kind: 'account' });
        }}
      >
        <IconUser />
      </button>

      <button
        className="icon-btn"
        type="button"
        id="settingsBtn"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
        /* 设置入口：只有「设置」这一种语义，不承载任何更新提示 */
        {...tipIcon(
          { title: '设置', desc: '主题 / 列表 / 提交 / 工具 / 快捷键' },
          '设置',
        )}
        onClick={() => {
          setOverlay(settingsOpen ? null : { kind: 'settings' });
        }}
      >
        <IconSettings />
      </button>

      <WindowControls />

      {/* mac：品牌标记收在右端；`WindowControls` 在 mac 返回 null，它就是最后一个节点。
          Windows：这里渲染 null，DOM 与改造前完全一致。 */}
      {PLATFORM === 'mac' ? brand : null}
    </header>
  );
}
