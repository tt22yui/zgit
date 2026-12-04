/**
 * 自绘下拉选择（v0.1.9）。
 *
 * 取代原生 `<select>`：`<select>` 的**弹出面板**是 WebView2 / 系统层绘制的，
 * 圆角、阴影、hover 黄条、蓝色选中态全都不受 CSS 控制，`color-scheme: dark`
 * 只能让面板「大致」跟到暗色，跟应用里的 `FloatingMenu` 差得很远。
 *
 * 这里只包一层 `FloatingMenu`：定位、越界回收、外部点击关闭、Esc 优先级全是现成的。
 * 设置页那三个「选程序」都是十来项，单选、不需要搜索、不需要分组，够用。
 *
 * 键盘：Tab 进按钮 → Enter / Space 打开 → Tab 落在菜单项上（都是原生 button）
 * → Enter 选中。Esc 由 `FloatingMenu` 在 capture 阶段收掉。
 */
import { useRef, useState, type ReactElement } from 'react';

import { FloatingMenu } from './FloatingMenu';
import { IconChevron } from './Icons';

export interface SelectOption {
  value: string;
  label: string;
  /**
   * 行首色标（`CSS color`，令牌或字面量都行；v0.3.20 克隆弹窗的「分组」用它）。
   *
   * `undefined` = 这一项**没有颜色**（例如「不分组」）。没有颜色不等于「不该占位」：
   * 只要这一层里有别的项带色标，空的那一项也得留出同样的 9px 槽位，否则它的文字会比
   * 上下各行左移 18px（9px 方块 + 9px `gap`）。槽位由这里传 `swatch` / 留空决定，
   * 具体画法见 `FloatingMenu` 的 `swatchEmpty`。
   */
  swatch?: string;
}

export interface SelectProps {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  /** 无名可显示时的兜底文案（`value` 不在 `options` 里才会用到） */
  placeholder?: string;
  /** 读屏用的名字：这个下拉在选什么 */
  ariaLabel: string;
  disabled?: boolean;
  /** 按钮的额外类名，默认复用设置页的 `.set-select` */
  className?: string;
}

export function Select({
  value,
  options,
  onChange,
  placeholder = '请选择',
  ariaLabel,
  disabled = false,
  className = 'set-select',
}: SelectProps): ReactElement {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  /** 打开时记下按钮矩形：面板要贴着它、并跟它同宽 */
  const [anchor, setAnchor] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const current = options.find((option) => option.value === value);
  /**
   * 这一组选项里有没有**色标列**。
   *
   * 有列时，没有颜色的那一项（「不分组」）也要画一个空槽（虚线小方框）：
   * 少画一个 9px 方块就是整行文字左移 18px，菜单和按钮上的当前值都会看起来「错位」。
   * 一层里没有任何色标时一个槽都不画 —— 别处的下拉（设置页选程序）排版零变化。
   */
  const swatchColumn = options.some((option) => option.swatch !== undefined);
  /** 当前值有没有颜色（`current` 为空时按「没有」处理：占位文案不该带色标） */
  const currentSwatch = current?.swatch;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`${className} set-select-btn`}
        aria-haspopup="listbox"
        aria-expanded={anchor !== null}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          const node = btnRef.current;
          if (node === null) {
            return;
          }
          if (anchor !== null) {
            setAnchor(null);
            return;
          }
          const box = node.getBoundingClientRect();
          setAnchor({ left: box.left, top: box.top, width: box.width, height: box.height });
        }}
      >
        <span className="set-select-text">
          {currentSwatch !== undefined ? (
            <span
              className="sel-swatch"
              style={{ background: currentSwatch }}
              aria-hidden="true"
            />
          ) : swatchColumn && current !== undefined ? (
            /* 有颜色列、但当前值没有颜色 → 虚线空槽（与菜单里那一行同形） */
            <span className="sel-swatch is-empty" aria-hidden="true" />
          ) : null}
          <span className="set-select-label">{current?.label ?? placeholder}</span>
        </span>
        <IconChevron className="set-select-caret" />
      </button>
      {anchor === null ? null : (
        <FloatingMenu
          anchor={{ kind: 'rect', rect: anchor }}
          className="menu menu-select"
          role="listbox"
          // 跟按钮同宽：面板比按钮窄会显得「飘」，宽了又像另一个控件
          style={{ width: `${anchor.width}px` }}
          items={options.map((option) => ({
            key: option.value,
            label: option.label,
            checked: option.value === value,
            swatch: option.swatch,
            // 这一层有色标列、这行却没有颜色（「不分组」）→ 占住槽位，文字才与上下对齐
            swatchEmpty: swatchColumn && option.swatch === undefined,
          }))}
          onClose={() => {
            setAnchor(null);
          }}
          onPick={(key) => {
            setAnchor(null);
            // 选中同一项不回调：否则父层会把「没变」也当成一次修改落盘
            if (key !== value) {
              onChange(key);
            }
          }}
        />
      )}
    </>
  );
}
