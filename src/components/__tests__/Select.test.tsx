// @vitest-environment jsdom
/**
 * 自绘下拉（v0.1.9）。
 *
 * 取代原生 `<select>` 的动机：弹出面板是系统控件画的，CSS 管不到圆角 / 高亮 / 暗色。
 * 这里钉住的是交互契约 —— 打开、打勾、点选回调、选同一项不回调、Esc 关闭。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { Select } from '../Select';

const OPTIONS = [
  { value: 'vscode', label: 'Visual Studio Code' },
  { value: 'sublime', label: 'Sublime Text' },
  { value: 'system', label: '系统默认程序' },
];

describe('Select · 自绘下拉', () => {
  it('按钮显示当前值，点击后展开选项', async () => {
    render(<Select ariaLabel="外部编辑器" value="sublime" options={OPTIONS} onChange={() => {}} />);

    const button = screen.getByRole('button', { name: '外部编辑器' });
    expect(button).toHaveTextContent('Sublime Text');
    expect(button).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Visual Studio Code' })).toBeInTheDocument();
  });

  it('当前项带 ✓（is-checked），其余不带', async () => {
    const { container } = render(
      <Select ariaLabel="外部编辑器" value="sublime" options={OPTIONS} onChange={() => {}} />,
    );
    await userEvent.click(screen.getByRole('button', { name: '外部编辑器' }));

    const checked = container.ownerDocument.querySelectorAll('.menu-select .is-checked');
    expect(checked).toHaveLength(1);
    expect(checked[0]?.textContent).toBe('Sublime Text');
  });

  it('点另一项 → onChange(新值)，面板收起', async () => {
    const onChange = vi.fn();
    render(<Select ariaLabel="外部编辑器" value="sublime" options={OPTIONS} onChange={onChange} />);

    const button = screen.getByRole('button', { name: '外部编辑器' });
    await userEvent.click(button);
    await userEvent.click(screen.getByRole('button', { name: 'Visual Studio Code' }));

    expect(onChange).toHaveBeenCalledWith('vscode');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('点当前项不触发 onChange（否则父层会把「没变」也写一次盘）', async () => {
    const onChange = vi.fn();
    render(<Select ariaLabel="外部编辑器" value="sublime" options={OPTIONS} onChange={onChange} />);

    await userEvent.click(screen.getByRole('button', { name: '外部编辑器' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sublime Text' }));

    expect(onChange).not.toHaveBeenCalled();
  });

  it('Esc 收起面板', async () => {
    render(<Select ariaLabel="外部编辑器" value="sublime" options={OPTIONS} onChange={() => {}} />);

    const button = screen.getByRole('button', { name: '外部编辑器' });
    await userEvent.click(button);
    expect(screen.getByRole('button', { name: 'Visual Studio Code' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Visual Studio Code' })).toBeNull();
  });
});
