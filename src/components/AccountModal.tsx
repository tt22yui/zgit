/**
 * 账号弹窗（账号设置从「设置」弹窗里剥离出来的独立弹窗）。
 *
 * 为什么单独一个弹窗，而不是设置里的一页：署名与凭据是**会反复回访**的一类东西
 * （第一次推送被拒之后、换站点之后、令牌过期之后），而设置里的其它七组是「装好就不动」
 * 的偏好。放在同一张弹窗里，用户每次改署名都要先找到设置、再从七格里翻出那一格。
 * 标题栏因此多了一颗账号键（`#accountBtn`，在齿轮**左侧**）。
 *
 * 骨架是 `.modal` 的标准三块 —— `.modal-h + .modal-b + .modal-f`（与设置弹窗**不同**：
 * `SettingsModal` 是 `.modal-h + .set-wrap + .modal-f`，它自己带左列导航，
 * **根本没有 `.modal-b`**）。账号页没有导航，所以走标准正文层：
 * 1. 宽度 640（设置是 780，多出来的 140 就是那一列 168 导航）；
 * 2. 没有左侧导航与「恢复默认」（账号页的每个动作都是**即时落盘**的，
 *    没有「恢复默认」这种能一次抹掉全部的东西）；
 * 3. 关闭键与设置弹窗那颗完全同款：都在 `.modal-h` 右上角，都是 `setOverlay(null)`
 *    （样式是合并选择器 `.modal-set .modal-x, .modal-acct .modal-x`，见 `styles.css`）。
 *
 * ⚠️ 用 `.modal-b` 的代价：`styles.css` 里有一批**为克隆弹窗写的 `.modal-b` 后代规则**
 * （`.modal-b input` / `.modal-b .err` / 原来的 `.modal-b .field*`），它们会一并命中
 * 这里塞进去的内容。已经逐条抵消/收窄，三处都对得上具体症状：
 * - `.acct-pick` → `.acct .acct-pick`（否则勾选框被撑成 `width:100% / height:32px`）；
 * - `.field` / `.field-row` → `.modal-clone .field*`（否则署名两列被塞 10px 下边距、
 *   最后一个还被 `:last-of-type` 压成 2px，一格高一格矮）；
 * - `.err:empty` → `.modal-acct .err:empty { display: none }`（否则空的错误行白占 21px）。
 *
 * **后续要往这个 `.modal-b` 里加东西，请先 `grep -n '\.modal-b ' src/styles.css`
 * 过一遍后代规则**，别假设正文层是干净的。
 *
 * 内容区**直接复用** `<AccountSettings />` —— 署名 / 凭据 / 导入 / 测试连接的行为
 * 一个都不在这里重写。这个文件只管外壳：标题、关闭、滚动、完成。
 */
import type { ReactElement } from 'react';

import { useAppStore } from '../store';
import { AccountSettings } from './AccountSettings';
import { IconClose } from './Icons';
import { tip } from './Tooltip';

export function AccountModal(): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);

  return (
    <div className="modal modal-acct">
      <div className="modal-h">
        账号<span className="sub">署名与各站点凭据，记在这台机器上</span>
        {/*
         * 右上角关闭键：与底部「完成」**同一个出口**（`setOverlay(null)`）。
         * 不新增任何状态 —— 多写一个分支就多一种关闭语义，Esc / 蒙层点击 /
         * 标题栏那颗账号键（再点一次）也就该跟着分叉。
         */}
        <button
          className="modal-x"
          type="button"
          aria-label="关闭"
          {...tip('关闭')}
          onClick={() => {
            setOverlay(null);
          }}
        >
          <IconClose />
        </button>
      </div>
      <div className="modal-b">
        <AccountSettings />
      </div>
      <div className="modal-f">
        <button
          className="btn primary"
          type="button"
          onClick={() => {
            setOverlay(null);
          }}
        >
          完成
        </button>
      </div>
    </div>
  );
}
