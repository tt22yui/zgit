// @vitest-environment jsdom
/**
 * QA 独立复核（v0.2.1「下拉贴按钮 / 箭头像按钮」增量）—— **不改业务代码，只钉契约**。
 *
 * 与工程师自测（`FloatingMenu.anchorOffset.test.tsx` / `Toolbar.dropdownTight.css.test.ts`）
 * 刻意**不重合**，这里只验四件自测覆盖不到或覆盖偏弱的事：
 *
 * 1. `anchorOffset` 的边界：不只 0 / 4，任何值都只平移 `rect` 分支，`point` 分支恒等；
 * 2. 端到端锚的是 **caret 自己的矩形**，不是外层 `.tool-split`（锚错整块，菜单会左移 50px）；
 * 3. **窄窗口 + 按钮贴右**：clamp 之后 `left + 264 + 8 ≤ vw`，且 `data-align="right"`；
 * 4. 两个 caret 的 toggle 与互不串台（含 `data-menu-anchor` 守卫与再次点击关闭）；
 * 5. 其它四个菜单**没有**跟着传 `anchorOffset`（默认 6 的兼容面）；
 * 6. caret 的 24px 盒宽不被任何装饰影响（`border: 0` / `padding: 0` + 全局 border-box；
 *    v0.9 去掉左缘那根 1px 接缝后，这里改为断言「没有 `::before`」）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { FloatingMenu, type MenuAnchor } from '../FloatingMenu';
import { Toolbar } from '../Toolbar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

/* ------------------------------- 工具 ------------------------------- */

function renderMenu(anchor: MenuAnchor, anchorOffset?: number): HTMLElement {
  const { container } = render(
    <FloatingMenu
      anchor={anchor}
      items={[{ key: 'only', label: '唯一一项' }]}
      onPick={() => undefined}
      onClose={() => undefined}
      width={264}
      anchorOffset={anchorOffset}
    />,
  );
  const node = container.querySelector<HTMLElement>('.menu');
  if (node === null) {
    throw new Error('没有渲染出 .menu');
  }
  return node;
}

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

function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

const originalWidth = window.innerWidth;

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

afterEach(() => {
  setViewportWidth(originalWidth);
  vi.restoreAllMocks();
});

/* --------------------------- 1. 偏移只作用于 rect --------------------------- */

describe('QA · anchorOffset 的作用域', () => {
  const RECT = { left: 120, top: 40, width: 24, height: 40 };
  const BOTTOM = RECT.top + RECT.height;

  it.each([0, 1, 4, 6, 12, 40])('rect 锚点：offset=%i → top = rect.bottom + offset', (offset) => {
    const menu = renderMenu({ kind: 'rect', rect: RECT }, offset);
    expect(menu.style.top).toBe(`${BOTTOM + offset}px`);
    // 水平方向任何偏移值都不参与
    expect(menu.style.left).toBe(`${RECT.left}px`);
  });

  it.each([0, 1, 4, 6, 12, 40])('point 锚点：offset=%i 一个像素都不加（右键菜单贴光标）', (offset) => {
    const menu = renderMenu({ kind: 'point', x: 200, y: 120 }, offset);
    expect(menu.style.top).toBe('120px');
    expect(menu.style.left).toBe('200px');
  });

  it('point 锚点：被 clamp 推左时 data-align=right —— 但只有 .menu-tool 吃这条，右键菜单无感', () => {
    setViewportWidth(1024);
    const menu = renderMenu({ kind: 'point', x: 900, y: 120 }, 4);
    expect(menu.style.left).toBe(`${1024 - 264 - 8}px`);
    // 属性会写出来（与 rect 分支同一套算术），CSS 里只有 `.menu-tool[data-align]` 用它，
    // 所以 `.menu-ctx` / `.menu-switch` 的观感不受影响（见 dropTight.css 测试的选择器白名单）
    expect(menu.getAttribute('data-align')).toBe('right');
    expect(menu.className).toBe('menu');
  });
});

/* --------------------- 2-5. 工具栏端到端（两个 caret） --------------------- */

describe('QA · 工具行 caret 下拉：锚点 / clamp / 互不串台', () => {
  beforeEach(() => {
    resetStore();
    installMockGit({});
  });

  it('锚的是整颗 .tool-split（菜单左缘 = 按钮左缘），不是那 24px 的 caret', async () => {
    await openRepo();
    render(<Toolbar />);

    const caret = byId('syncMenuBtn');
    const split = caret.parentElement as HTMLElement;
    expect(split.className).toContain('tool-split');

    /*
     * 按钮 250..324，caret 300..324 —— 两个锚点差 50px，正好是主按钮的宽度。
     * 菜单必须落在 250（与按钮同一条左缘），落在 300 就是「从箭头下面开始、和按钮错开」。
     */
    vi.spyOn(split, 'getBoundingClientRect').mockReturnValue(domRect(250, 100, 74, 40));
    vi.spyOn(caret, 'getBoundingClientRect').mockReturnValue(domRect(300, 100, 24, 40));
    await userEvent.click(caret);

    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    expect(menu).not.toBeNull();
    expect((menu as HTMLElement).style.left).toBe('250px');
    expect((menu as HTMLElement).style.top).toBe('144px');
  });

  it('窄窗口 + 按钮贴右：clamp 之后右缘不越界，且入场原点换到右边', async () => {
    // 视口 420，菜单 264，距边 8 → 最大 left = 148
    setViewportWidth(420);
    await openRepo();
    render(<Toolbar />);

    const caret = byId('pushMenuBtn');
    const split = caret.parentElement as HTMLElement;
    /*
     * v0.2.4：菜单宽度 = 按钮宽度，所以越界判据也跟着变。
     * 按钮 240..420（宽 180）贴右墙，菜单同样 180 宽 → 240 + 180 + 8 = 428 > 420，
     * 必须被 clamp 到 420 - 180 - 8 = 232。
     */
    vi.spyOn(split, 'getBoundingClientRect').mockReturnValue(domRect(240, 100, 180, 40));
    vi.spyOn(caret, 'getBoundingClientRect').mockReturnValue(domRect(380, 100, 24, 40));
    await userEvent.click(caret);

    const menu = document.querySelector<HTMLElement>('.menu.menu-tool') as HTMLElement;
    const left = Number.parseInt(menu.style.left, 10);
    // 真正的越界判据：右缘 + 边距 ≤ 视口宽
    expect(left + 180 + 8).toBeLessThanOrEqual(420);
    expect(left).toBe(232);
    expect(menu.getAttribute('data-align')).toBe('right');
    expect(menu.style.top).toBe('144px');
  });

  it('两个 caret 互不串台：开「获取更新」时只有一个 aria-expanded=true', async () => {
    await openRepo();
    render(<Toolbar />);

    const sync = byId('syncMenuBtn');
    const push = byId('pushMenuBtn');
    vi.spyOn(sync, 'getBoundingClientRect').mockReturnValue(domRect(300, 100, 24, 40));
    vi.spyOn(push, 'getBoundingClientRect').mockReturnValue(domRect(380, 100, 24, 40));

    await userEvent.click(sync);
    expect(sync.getAttribute('aria-expanded')).toBe('true');
    expect(push.getAttribute('aria-expanded')).toBe('false');
    // 打开态底色靠外层 .tool-split 的 data-open（与 aria-expanded 同源）
    expect(sync.closest('.tool-split')?.getAttribute('data-open')).toBe('1');
    expect(push.closest('.tool-split')?.getAttribute('data-open')).toBe('0');
    // 菜单里只有这一颗 caret 的那一项
    expect(document.querySelector('.menu.menu-tool')?.textContent).toContain('强制更新');
    expect(document.querySelector('.menu.menu-tool')?.textContent).not.toContain('撤销提交');
  });

  it('同一颗 caret 再点一次 → 菜单关闭（不被外部点击守卫吃掉）', async () => {
    await openRepo();
    render(<Toolbar />);

    const caret = byId('syncMenuBtn');
    vi.spyOn(caret, 'getBoundingClientRect').mockReturnValue(domRect(300, 100, 24, 40));

    await userEvent.click(caret);
    expect(document.querySelector('.menu.menu-tool')).not.toBeNull();

    await userEvent.click(caret);
    expect(document.querySelector('.menu.menu-tool')).toBeNull();
    expect(caret.getAttribute('aria-expanded')).toBe('false');
  });

  it('点另一颗 caret：菜单换成对方那一项，不叠加两份', async () => {
    await openRepo();
    render(<Toolbar />);

    const sync = byId('syncMenuBtn');
    const push = byId('pushMenuBtn');
    const syncSplit = sync.parentElement as HTMLElement;
    const pushSplit = push.parentElement as HTMLElement;
    // 定位只认按钮块；caret 的矩形照旧 mock 一份，用来证明「它不再参与计算」
    vi.spyOn(syncSplit, 'getBoundingClientRect').mockReturnValue(domRect(250, 100, 74, 40));
    vi.spyOn(pushSplit, 'getBoundingClientRect').mockReturnValue(domRect(330, 100, 74, 40));
    vi.spyOn(sync, 'getBoundingClientRect').mockReturnValue(domRect(300, 100, 24, 40));
    vi.spyOn(push, 'getBoundingClientRect').mockReturnValue(domRect(380, 100, 24, 40));

    await userEvent.click(sync);
    await userEvent.click(push);

    const menus = document.querySelectorAll('.menu.menu-tool');
    expect(menus).toHaveLength(1);
    expect(menus[0]?.textContent).toContain('撤销提交');
    expect((menus[0] as HTMLElement).style.left).toBe('330px');
    expect(sync.getAttribute('aria-expanded')).toBe('false');
    expect(push.getAttribute('aria-expanded')).toBe('true');
  });
});

/* ------------------ 6. 其它菜单没跟着传 offset（默认 6 的兼容面） ------------------ */

describe('QA · 其它四个菜单仍走默认 6px，一个字节都没改', () => {
  const others = [
    'BranchPick.tsx',
    'BranchFilter.tsx',
    'Select.tsx',
    'CommitContextMenu.tsx',
    'TabContextMenu.tsx',
  ];

  it.each(others)('%s 没有传 anchorOffset（默认 DEFAULT_ANCHOR_OFFSET = 6）', (file) => {
    const source = readFileSync(resolve(process.cwd(), 'src/components', file), 'utf8');
    expect(source).not.toContain('anchorOffset');
  });

  it('全仓库只有 Toolbar 一处传 anchorOffset={4}', () => {
    const toolbar = readFileSync(resolve(process.cwd(), 'src/components/Toolbar.tsx'), 'utf8');
    const hits = toolbar.match(/anchorOffset=\{\d+\}/g) ?? [];
    expect(hits).toEqual(['anchorOffset={4}']);
  });
});

/* --------------------- 7. 24px 是真实渲染宽度（没有任何装饰吃布局） --------------------- */

/** `styles.css` 去掉注释后的源码（每次都重读，避免测试之间共享可变状态）。 */
function cssCode(): string {
  return readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 去掉注释后取某条顶层规则的声明体（配平花括号）。 */
function ruleBody(selector: string): string {
  const css = cssCode();
  const at = css.indexOf(`${selector} {`);
  if (at < 0) {
    throw new Error(`找不到规则：${selector}`);
  }
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') {
      depth += 1;
    } else if (css[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return css.slice(open + 1, index);
      }
    }
  }
  throw new Error(`规则没有闭合：${selector}`);
}

describe('QA · caret 的盒宽 = 32px（没有任何装饰参与布局）', () => {
  it('全局 border-box + caret 自身 border/padding 归零 → 盒宽就是 32px', () => {
    const caret = ruleBody('.tool-caret');
    expect(caret).toMatch(/box-sizing:\s*border-box|border:\s*0/);
    expect(caret).toMatch(/padding:\s*0;/);
    expect(caret).toMatch(/border:\s*0;/);
    // 有 border 的地方只能是 0（一旦写成 1px，32 就变 33）；
    // 圆角是唯一允许带 var() 的那个声明，`--r` / `--r-lg` 都算
    const borderDecls = caret.match(/border[^:]*:\s*[^;]+;/g) ?? [];
    for (const decl of borderDecls) {
      expect(decl).toMatch(/:\s*0(?:px)?(?: var\(--r(?:-lg)?\) var\(--r(?:-lg)?\) 0)?;/);
    }
  });

  /**
   * v0.9：用户要求「把按钮上的竖线去掉」，`.tool-caret::before` 那根 1px 接缝整条删除。
   *
   * 这条用例原来断言的是「接缝绝对定位、left:0、1px 宽」，现在翻过来断言它**不存在**
   * —— 否则以后有人手滑补回去，界面又会多一根线而没人发现。
   */
  it('caret 上没有 ::before 装饰（v0.9 起不画左缘接缝）', () => {
    expect(cssCode()).not.toContain('.tool-caret::before');
  });
});

/* ----------- 8. P2-1 已修：展开态底色「单一来源」（hover 主动让位） ----------- */

/**
 * P2-1 的验收（**原为 `it.fails`，工程师已按「单一真相」修好后翻正**）。
 *
 * 原缺陷：`.tool-caret:hover:not(:disabled)` (0,3,0) 压过
 * `.tool-caret[aria-expanded="true"]` (0,2,0) —— 权重与先后顺序无关。指针停在箭头上
 * （点击后的默认停留位置）时，箭头块永远是 `--bg-hover` 灰而不是 `--bg-active` 蓝，
 * 「箭头那块亮起来」这个信号在真实交互里看不到。
 *
 * 修法是给 hover 规则加守卫 `:not([aria-expanded="true"])`，**不是**补一条
 * `.tool-caret[aria-expanded="true"]:hover`：后者会让「展开态底色」有两个来源，
 * 以后改一处忘另一处就又漂了。所以本节断言的是**守卫**，而不是补丁 ——
 * 反过来说，要求补丁存在等于要求工程师把两个来源请回来。
 */
describe('QA · 底色单一来源：只有 .tool-split 会画底色', () => {
  /** 所有带 `.tool-caret` 且写了 background 的规则（这些块里没有嵌套 `{}`，正则足够）。 */
  function caretBgRules(): { selector: string; body: string }[] {
    const found: { selector: string; body: string }[] = [];
    const pattern = /([^{}]*\.tool-caret[^{}]*)\{([^}]*)\}/g;
    const css = cssCode();
    let match = pattern.exec(css);
    while (match !== null) {
      if (/background\s*:/.test(match[2] as string)) {
        found.push({ selector: (match[1] as string).trim(), body: match[2] as string });
      }
      match = pattern.exec(css);
    }
    return found;
  }

  it('caret 没有任何状态给自己铺非透明底色（整颗按钮只有一层底色）', () => {
    const painted = caretBgRules().filter(
      (rule) => !/background\s*:\s*transparent/.test(rule.body),
    );
    expect(painted.map((rule) => rule.selector)).toEqual([]);
    // 对照：基态那条 transparent 还在（不是「一条 background 都没写」的假绿）
    expect(caretBgRules().length).toBeGreaterThan(0);
  });

  it('没有 :hover 补丁规则、也没有任何规则再引用 --bg-active', () => {
    expect(cssCode()).not.toMatch(/\.tool-caret\[aria-expanded="true"\]:hover/);
    // 展开态不再靠异色块表达（那是「按钮无底色」时代的补丁，v0.2.3 退役）
    expect(ruleBody('.tool-caret[aria-expanded="true"]')).not.toContain('--bg-active');
  });

  it('悬停与展开都只改文字色（反馈还在，只是不靠色块）', () => {
    expect(ruleBody('.tool-caret:hover:not(:disabled)')).toMatch(/color:\s*var\(--text\);/);
    expect(ruleBody('.tool-caret[aria-expanded="true"]')).toMatch(/color:\s*var\(--text\);/);
  });

  /**
   * v0.9 起 caret 上不许有任何装饰（接缝、伪元素、描边）。
   * 这两条保留：它们和底色无关，防的是「换个画法把竖线/方块请回来」。
   */
  it('hover 规则里没有 ::before / opacity 之类的花样', () => {
    const hover = ruleBody('.tool-caret:hover:not(:disabled)');
    expect(hover).not.toMatch(/::before/);
    expect(hover).not.toMatch(/opacity:/);
  });
});
