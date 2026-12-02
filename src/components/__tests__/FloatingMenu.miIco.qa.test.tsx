// @vitest-environment jsdom
/**
 * `FloatingMenu` 新增的「行首图标列」的**对齐契约**（v0.2.0 QA）。
 *
 * 这一层最容易顺手把别的菜单一起改坏：`.menu-item` 是**全站**菜单项共用的类，
 * 一旦「每个 `.menu-item` 前面都塞一个槽」，仓库列表 / 分支切换 / 各种右键菜单
 * 的文字全部会右移 25px（16px 槽 + 9px gap）。实现声称按「整层有没有图标」判断，
 * 本文件不靠读源码，直接按渲染结果证伪：
 *
 * 1. 整层都没图标 → 一个 `.mi-ico` 都不许出现（其余菜单零变化）；
 * 2. 整层里只要有**一项**带图标 → 同层每一行都要有槽，没图标的那行是
 *    `.mi-ico.is-empty` 空气槽（文字左缘才能是一条线）；
 * 3. 子菜单是**独立一层**：父行有图标不会替子行补槽，反之亦然；
 * 4. 分割线 / 分组标题不是行，永远不参与图标列；
 * 5. 槽一律 `aria-hidden="true"`，且不带任何文字。
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';

import { FloatingMenu, type MenuItem } from '../FloatingMenu';

/** 一个「看起来像图标」的小 svg（形状不重要，只要能被 `.mi-ico svg` 选中）。 */
const fakeIcon = (name: string): ReactElement => (
  <svg viewBox="0 0 24 24" data-icon={name}>
    <path d="M4 4h16" stroke="currentColor" strokeWidth="1.6" />
  </svg>
);

function renderMenu(items: MenuItem[]): HTMLElement {
  const { container } = render(
    <FloatingMenu
      anchor={{ kind: 'point', x: 10, y: 10 }}
      items={items}
      onPick={vi.fn()}
      onClose={vi.fn()}
      className="menu menu-ctx menu-tool"
      width={264}
    />,
  );
  const menu = container.querySelector<HTMLElement>('.menu');
  if (menu === null) {
    throw new Error('没有渲染出 .menu');
  }
  return menu;
}

/** 菜单里所有「行」（`.menu-item`，含 has-sub 的 div）。 */
function rows(scope: ParentNode): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('.menu-item'));
}

describe('图标列：整层判定', () => {
  it('整层都没有图标 → DOM 里一个 .mi-ico 都没有（其余菜单排版零变化）', () => {
    const menu = renderMenu([
      { key: 'clone', label: '克隆仓库…' },
      { key: 'open', label: '打开仓库文件夹…' },
      { key: 'pick', label: '某个候选', checked: true },
    ]);

    expect(menu.querySelectorAll('.mi-ico')).toHaveLength(0);
    // 行还是老结构：文本节点直接是 .mi-main
    for (const row of rows(menu)) {
      expect(row.querySelector('.mi-main')).not.toBeNull();
      expect(row.firstElementChild?.className).not.toContain('mi-ico');
    }
  });

  it('整层里只有一项带图标 → 同层每一行都有槽，没图标的补 .is-empty 空气槽', () => {
    const menu = renderMenu([
      { key: 'force', label: '强制更新', icon: fakeIcon('force'), danger: true },
      { key: 'plain', label: '普通项（无图标）' },
      { key: 'off', label: '禁用项（无图标）', disabled: true },
    ]);

    const [force, plain, off] = rows(menu);
    expect(force).toBeDefined();
    expect(plain).toBeDefined();
    expect(off).toBeDefined();

    // 有图标的那行：槽里就有那个 svg
    const forceSlot = (force as HTMLElement).querySelector<HTMLElement>('.mi-ico');
    expect(forceSlot).not.toBeNull();
    expect(forceSlot?.classList.contains('is-empty')).toBe(false);
    expect(forceSlot?.querySelector('svg[data-icon="force"]')).not.toBeNull();

    // 无图标 / 禁用项：槽在，但是空的（对齐用，不占内容）
    for (const row of [plain as HTMLElement, off as HTMLElement]) {
      const slot = row.querySelector<HTMLElement>('.mi-ico');
      expect(slot, '同一层里没图标的行必须补空气槽，否则文字左缘会参差').not.toBeNull();
      expect(slot?.classList.contains('is-empty')).toBe(true);
      expect(slot?.childElementCount).toBe(0);
      expect(slot?.textContent).toBe('');
    }
  });

  it('每行最多一个槽，且槽排在文字之前（图标 → 文字，不是文字 → 图标）', () => {
    const menu = renderMenu([
      { key: 'a', label: 'A', icon: fakeIcon('a') },
      { key: 'b', label: 'B' },
    ]);

    for (const row of rows(menu)) {
      expect(row.querySelectorAll('.mi-ico')).toHaveLength(1);
      const children = Array.from(row.children).map((node) => node.className);
      const iconAt = children.findIndex((name) => name.includes('mi-ico'));
      const mainAt = children.findIndex((name) => name.includes('mi-main'));
      expect(iconAt).toBe(0);
      expect(mainAt).toBeGreaterThan(iconAt);
    }
  });

  it('槽一律 aria-hidden="true"（不会被读屏念成内容）', () => {
    const menu = renderMenu([
      { key: 'a', label: 'A', icon: fakeIcon('a') },
      { key: 'b', label: 'B' },
    ]);

    const slots = Array.from(menu.querySelectorAll('.mi-ico'));
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      expect(slot.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('色标项：色标先、图标槽后（两列都不抢对方的位置）', () => {
    const menu = renderMenu([
      { key: 'g1', label: '分组 my', icon: fakeIcon('g'), swatch: '#3b82f6' },
      { key: 'g2', label: '新建分组…', swatch: '#94a3b8' },
    ]);

    const [withBoth, swatchOnly] = rows(menu);
    const order = Array.from((withBoth as HTMLElement).children).map((node) => node.className);
    expect(order[0]).toContain('mi-swatch');
    expect(order[1]).toContain('mi-ico');
    expect(order[2]).toContain('mi-main');

    // 只有色标的行也补了图标空气槽 —— 同一层里有图标，它就得对齐
    const slot = (swatchOnly as HTMLElement).querySelector('.mi-ico');
    expect(slot?.classList.contains('is-empty')).toBe(true);
  });
});

describe('图标列：子菜单是独立一层', () => {
  /** 父行（`.has-sub`）的子菜单容器。 */
  function subOf(row: HTMLElement): HTMLElement {
    const sub = row.querySelector<HTMLElement>('.sub');
    if (sub === null) {
      throw new Error('父行里没有 .sub');
    }
    return sub;
  }

  it('父层有图标、子层没有 → 父行有槽，子行一个槽都不补', () => {
    const menu = renderMenu([
      {
        key: 'move',
        label: '移动到分组',
        icon: fakeIcon('move'),
        children: [
          { key: 'g1', label: 'my' },
          { key: 'g2', label: 'work' },
        ],
      },
    ]);

    const [parent] = rows(menu);
    const parentSlot = (parent as HTMLElement).querySelector(':scope > .mi-ico');
    expect(parentSlot).not.toBeNull();

    const sub = subOf(parent as HTMLElement);
    expect(sub.querySelectorAll('.mi-ico')).toHaveLength(0);
  });

  it('父层无图标、子层有 → 父行不补槽，子行各自有槽', () => {
    const menu = renderMenu([
      {
        key: 'move',
        label: '移动到分组',
        children: [
          { key: 'g1', label: 'my', icon: fakeIcon('g1') },
          { key: 'g2', label: 'work' },
        ],
      },
    ]);

    const [parent] = rows(menu);
    expect((parent as HTMLElement).querySelector(':scope > .mi-ico')).toBeNull();

    const subRows = Array.from(subOf(parent as HTMLElement).querySelectorAll<HTMLElement>('.menu-item'));
    expect(subRows).toHaveLength(2);
    for (const row of subRows) {
      expect(row.querySelector('.mi-ico')).not.toBeNull();
    }
    // 子层里没图标的那一项 = 空气槽
    expect(subRows[1]?.querySelector('.mi-ico')?.classList.contains('is-empty')).toBe(true);
  });
});

describe('图标列：非行的项不参与', () => {
  it('分割线 / 分组标题不渲染图标槽，也不会被当成行', () => {
    const menu = renderMenu([
      { key: 'a', label: 'A', icon: fakeIcon('a') },
      { key: 'sep1', label: '', sep: true },
      { key: 'grp', label: '分组标题', group: true },
      { key: 'b', label: 'B' },
    ]);

    const sep = menu.querySelector('.menu-sep');
    const group = menu.querySelector('.mb-group');
    expect(sep).not.toBeNull();
    expect(group).not.toBeNull();
    expect(sep?.querySelector('.mi-ico')).toBeNull();
    expect(group?.querySelector('.mi-ico')).toBeNull();
    // 它们没有 data-row（键盘导航也不会停在上面）
    expect(sep?.hasAttribute('data-row')).toBe(false);
    expect(group?.hasAttribute('data-row')).toBe(false);
    // 只有两行菜单项
    expect(rows(menu)).toHaveLength(2);
  });
});
