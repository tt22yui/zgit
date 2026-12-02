// @vitest-environment jsdom
/**
 * 工具行两个 caret 菜单的**外观契约**（v0.2.0）。
 *
 * 这一轮只动了视觉与图标（不改文案、不改 id / aria-label、不改点击后的行为），
 * 所以用例也钉在「能被样式选中的结构」上：
 *
 * 1. 菜单里每一项前面都有一个 `.mi-ico` 图标槽，槽里真的有 `svg`
 *    —— 槽位是 `.menu-item .mi-ico { width:16px; flex:none }` 定宽对齐用的，
 *    少了它要么文字参差、要么整段左缩进；两颗菜单的图标还必须**不是**同一个形状
 *    （「强制更新」是双下箭头 + 粗底线，「撤销」是向左回转的弯箭头）；
 * 2. `aria-expanded` 在开 / 关两个方向上都要翻转 —— 展开态的箭头样式
 *    （`.tool-caret[aria-expanded="true"]` 旋转 + 亮底）全靠这个属性驱动，
 *    属性不回落，箭头就会一直朝上、那块底色也一直亮着。
 *
 * 取元素一律走 `#id`：那些 id 是既有用例和样式共同的锚点，本轮明确不许改。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    overlay: null,
    busy: null,
    bgSync: null,
    toasts: [],
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

function byId(id: string): HTMLElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLElement;
}

/** caret 弹出的那份菜单（结构上认 `.menu-tool`，不靠可访问名）。 */
function menuNode(): HTMLElement {
  const node = document.querySelector('.menu.menu-tool');
  if (node === null) {
    throw new Error('没有 .menu-tool（caret 菜单没打开）');
  }
  return node as HTMLElement;
}

/** 菜单里所有可点项（不含分隔线与分组标题）。 */
function menuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('.menu-item'));
}

beforeEach(() => {
  resetStore();
});

describe('caret 菜单的图标列', () => {
  it('「获取更新」菜单每项都有 .mi-ico 图标槽，槽里含 svg 且与推送菜单的图标不同形状', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));

    const syncItems = menuItems(menuNode());
    expect(syncItems.length).toBeGreaterThan(0);
    for (const item of syncItems) {
      const slot = item.querySelector<HTMLElement>('.mi-ico');
      expect(slot).not.toBeNull();
      // 图标是纯装饰，文字已经说明了动作 —— 别让读屏软件再念一遍路径
      expect(slot?.getAttribute('aria-hidden')).toBe('true');
      expect(slot?.querySelector('svg')).not.toBeNull();
    }
    const syncIcon = menuNode().querySelector('.mi-ico svg');
    const syncMarkup = syncIcon?.outerHTML ?? '';

    // 同一颗 caret 再点一次收起，然后开推送那颗 —— 两个菜单的图标不能是同一份形状
    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(byId('pushMenuBtn'));

    const pushItems = menuItems(menuNode());
    expect(pushItems.length).toBeGreaterThan(0);
    for (const item of pushItems) {
      expect(item.querySelector('.mi-ico svg')).not.toBeNull();
    }
    const pushMarkup = menuNode().querySelector('.mi-ico svg')?.outerHTML ?? '';

    expect(syncMarkup).not.toBe('');
    expect(pushMarkup).not.toBe('');
    expect(pushMarkup).not.toBe(syncMarkup);
  });

  it('展开时 #syncMenuBtn 的 aria-expanded 为 true，点外部关闭后回到 false', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');

    await userEvent.click(byId('syncMenuBtn'));
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('.menu.menu-tool')).not.toBeNull();

    // 点菜单外面（`FloatingMenu` 的 document mousedown 逻辑）→ 关闭
    await userEvent.click(document.body);

    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.menu.menu-tool')).toBeNull();
  });
});
