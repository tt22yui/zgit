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
        <span className="set-select-text">{current?.label ?? placeholder}</span>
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
