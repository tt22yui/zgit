/**
 * 文件状态徽标（v0.9 引入；v0.9.1 抽成共享组件）。
 *
 * 为什么单独一个文件：变更列表（D 区）、提交 / 贮藏详情的文件列表、变更视图的
 * 「已选文件」条，三处都要表达同一个「这个文件是 新增 / 修改 / 删除 / 重命名 / 冲突」。
 * 以前这三处各写各的 —— 变更列表已经是图示徽标，详情面板却还停在单个大写字母，
 * 同一屏里两套语言。收成一个组件后，形状、配色类名、读屏文案只有一份，
 * 下次要改徽标（换图形、改尺寸）只动这里。
 *
 * 语义分层：
 * - **形状**给出第一条可辨认线索（加号 / 铅笔 / 减号 / 箭头 / 感叹号）；
 * - **颜色**给出第二条（`--add` / `--warn` / `--del` 三组），单靠颜色对色弱用户不够，
 *   所以形状不是装饰；
 * - **文字**只留给读屏（`aria-label`）与测试（`data-status`），块里不再渲染字母 ——
 *   14×14 的色块里塞一个大写字母，字母与底色同样饱和，扫过去只剩「一块颜色」。
 *
 * 样式：`.st.is-badge`（`src/styles.css`）负责 14×14、圆角 3、配色；
 * 本组件的 DOM 是稳定契约（`st is-badge <状态>` + `data-status` + `role="img"`），
 * 现有测试靠它定位，改结构请同步 `ChangeList.*.test.tsx` 与 `DetailPanel.test.tsx`。
 */
import type { ReactElement } from 'react';

import type { FileStatus } from '../lib/types';

/** 徽标的读屏文案（测试也用 `data-status` / `aria-label` 作稳定抓手）。 */
export const STATUS_LABEL: Record<FileStatus, string> = {
  A: '新增',
  M: '修改',
  D: '删除',
  R: '重命名',
  U: '冲突',
};

/**
 * 状态徽标里的图示（`currentColor` 跟随 `.st.is-badge.<状态>` 的配色）。
 *
 * 形状与 `Icons.tsx` 的菜单图标同风格：24 viewBox + stroke 1.6 + 圆头，
 * 显示尺寸交给 CSS（`.st.is-badge svg` 是 10px，全应用同一档）。
 * 图标本身 `aria-hidden` —— 语义由外层 span 的 `aria-label` 提供，
 * 否则读屏会「图形 + 新增」念两遍。
 */
function IconStatus({ status }: { status: FileStatus }): ReactElement {
  switch (status) {
    case 'A':
      // 新增：加号
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'M':
      // 修改：铅笔（斜线笔身 + 笔尖）
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4 20h4L19 9l-4-4L4 16v4Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path d="M14 6l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'D':
      // 删除：减号（垃圾桶在 10px 下细节会糊，减号最省视觉噪音）
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5 12h14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'R':
      // 重命名：右箭头
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4 12h14M13 7l5 5-5 5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'U':
      // 冲突：感叹号三角
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3.5 22 21H2L12 3.5Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path d="M12 9.5v4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="12" cy="17.5" r="1" fill="currentColor" />
        </svg>
      );
  }
}

export interface StatusBadgeProps {
  /** 文件状态；同时是底色类名（`.st.is-badge.<状态>`）与 `data-status` 的来源。 */
  status: FileStatus;
}

/** 一颗状态徽标：`st is-badge <状态>` + 内嵌 SVG，语义放在 `aria-label` 上。 */
export function StatusBadge({ status }: StatusBadgeProps): ReactElement {
  return (
    <span
      className={`st is-badge ${status}`}
      data-status={status}
      role="img"
      aria-label={STATUS_LABEL[status]}
    >
      <IconStatus status={status} />
    </span>
  );
}
