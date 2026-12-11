/**
 * 弹窗外壳与几件共用零件（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 拆 `Modal.tsx` 时只做移动，不动结构：17 个弹窗的根节点一直是同一套
 * `div.modal > (div.modal-h + div.modal-b + div.modal-f)`，输入框旁边的勾选框
 * 也一直是同一段 `span.chk-box > svg`，`k / v` 两列行也一直是 `PlanRow`。
 * 这些是**真正重复**的部分，收到这里，避免 17 份拷贝各写各的。
 *
 * 三条约定（拆分时立的，后续加弹窗也照办）：
 * 1. 这个文件只放**没有业务语义**的零件 —— 不认识 store、不认识 git、不发 IPC；
 * 2. 所有类名与 DOM 层级必须与拆分前逐字一致（`.modal` / `.modal-h` / `.sub` /
 *    `.modal-b` / `.modal-f` / `.chk-box` / `.tag-opt` / `.reset-row`），
 *    因为 `styles.css` 与现有用例都按这些类名找节点；
 * 3. 正文与按钮区由调用方给全，外壳**不猜**内容（不同弹窗的 `.err` 位置不同，
 *    有的在正文中间、有的根本没有，塞进外壳就会改变 DOM）。
 */
import type { ReactElement, ReactNode } from 'react';

/** `ModalShell` 的入参。 */
export interface ModalShellProps {
  /**
   * 根节点上的 `data-region`（用例与样式钩子用它定位某个弹窗）。
   * 省略 = 不写这个属性（React 对 `undefined` 不会输出 attribute，与拆分前一致）。
   */
  region?: string;
  /** 标题。用 `ReactNode` 是因为部分标题里夹着分支名 / 提交信息（例如「删除分支 main？」） */
  title: ReactNode;
  /**
   * 标题右侧那句小字。省略时**不渲染** `<span className="sub">` ——
   * 多数弹窗有它，`ConfirmHistoryModal` 没有，不能无条件输出一个空的 span。
   */
  sub?: ReactNode;
  /** 底部按钮区（`.modal-f` 的内容） */
  footer: ReactNode;
  /** 正文（`.modal-b` 的内容） */
  children: ReactNode;
}

/**
 * 弹窗外壳：`div.modal` + 标题行 + 正文 + 按钮区。
 *
 * 用独立的 `footer` 而不是让调用方自己写 `.modal-f`，是为了让「按钮永远在最下面」
 * 这件事只有一处实现；正文与按钮的**具体内容**仍留在各弹窗里。
 */
export function ModalShell({ region, title, sub, footer, children }: ModalShellProps): ReactElement {
  return (
    <div className="modal" data-region={region}>
      <div className="modal-h">
        {title}
        {sub === undefined ? null : <span className="sub">{sub}</span>}
      </div>
      <div className="modal-b">{children}</div>
      <div className="modal-f">{footer}</div>
    </div>
  );
}

/**
 * 自绘勾选框里的那个对勾（`span.chk-box > svg`）。
 *
 * 原生 `<input type="checkbox">` 的外观由 WebView 决定，跟不了主题；所以项目里
 * 一律把 input 隐掉、另画一个方框 + 对勾。同一段 SVG 出现三次（删除分支 /
 * 删除标签 / 新建标签），拆到这个文件里只写一遍。
 *
 * 外层 `span.chk-box` 与 `aria-hidden` 一起搬过来：对勾是纯装饰，读屏只需要 input。
 */
export function CheckTick(): ReactElement {
  return (
    <span className="chk-box" aria-hidden="true">
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.9"
        strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.4 6.2l2.3 2.3 4.7-4.9" />
      </svg>
    </span>
  );
}

/** `TagOptionRow` 的入参。 */
export interface TagOptionRowProps {
  /** `input` 的 id；`label` 的 `htmlFor` 指向它（点整行都能切换） */
  id: string;
  /** 不可勾（置灰）。为真时外层是 `'tag-opt is-off'`，**优先于** `on` */
  off: boolean;
  /** 已勾。外层是 `'tag-opt is-on'` */
  on: boolean;
  /** input 的选中状态 */
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  /** 勾选框右侧那一行标题 */
  label: ReactNode;
  /**
   * 标题下面的说明文字。
   *
   * 可选：常显的解释只是噪音（新建标签那条已经去掉），只有「为什么这一行是灰的」
   * 这种**不解释就看不懂**的情形才传。不传时那一行 DOM 整个不渲染，
   * 否则会多出一行空行把勾选行撑高。
   */
  hint?: ReactNode;
}

/**
 * 「远端那一格」勾选行（v0.3.17 从标签的两个弹窗里抽出来）。
 *
 * 「新建标签（可选同步推送）」与「删除标签（可选同时删远端）」长得一样：
 * 一个自绘勾选框 + 一行标题 + 一行说明，置灰时换成 `is-off`。
 * 抽成一件而不是复制两份：两处的**置灰理由**不同（一个是没有远端、一个是远端没有同名标签），
 * 但「置灰长什么样」必须一致 —— 复制两份迟早会在其中一处改了样式、另一处没改。
 *
 * 只抽外壳：勾选与否、能不能勾、说明写什么，全部由调用方决定。
 */
export function TagOptionRow({
  id,
  off,
  on,
  checked,
  disabled,
  onChange,
  label,
  hint,
}: TagOptionRowProps): ReactElement {
  return (
    <div className={off ? 'tag-opt is-off' : on ? 'tag-opt is-on' : 'tag-opt'}>
      <label className="modal-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
        />
        <CheckTick />
        <span className="tag-opt-t">{label}</span>
      </label>
      {hint === undefined ? null : <div className="tag-opt-hint">{hint}</div>}
    </div>
  );
}

/** `PlanRow` 的入参。 */
export interface PlanRowProps {
  /** 左列（`.reset-k`） */
  label: string;
  /** 右列（`.reset-v`） */
  children: ReactNode;
}

/**
 * `k / v` 两列里的一行（v0.3.1 起被「强制更新」「撤销提交」共用）。
 *
 * 这套两列表格最早是重置弹窗的排版（`.reset-rows` / `.reset-row`），后来强制更新
 * 与撤销提交都复用它 —— 同一个信息密度、同一张脸，用户不需要重新学怎么读。
 */
export function PlanRow({ label, children }: PlanRowProps): ReactElement {
  return (
    <div className="reset-row">
      <span className="reset-k">{label}</span>
      <span className="reset-v">{children}</span>
    </div>
  );
}
