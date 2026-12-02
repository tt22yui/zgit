// @vitest-environment jsdom
/**
 * D 区变更列表的**树视图**（v0.3.1 QA 补测）。
 *
 * 为什么单独一个文件：`ChangeList.tsx` 这次新增的全是树相关代码（`buildChgRows` 的
 * 渲染、两个框各自的开关、目录折叠、冲突置顶），而 `lib/chgTree.test.ts` 只测了纯函数
 * ——「纯函数对」不等于「界面上真的按目录分组了」。这个文件补的就是这一段。
 *
 * 覆盖：
 * 1. **默认平铺**（`prefs.changeTreeUnstaged/Staged` 都是 false）—— 升级上来的老用户
 *    看到的必须还是逐行列表；同时确认「全部暂存」已经从文字链变成有边界的小按钮；
 * 2. 两个框的树开关**各自独立**、各自持久化到 `prefs`；
 * 3. 树模式下目录行出现、点一下折叠、子文件消失；
 * 4. 冲突行置顶且**不进树**；
 * 5. 130 个文件 + 树模式时仍然把「文件数 + 目录行数」交给虚拟滚动（`enabled=true`）。
 *
 * 第 5 条只能在 jsdom 里验「虚拟器被正确喂了参数」：jsdom 没有任何尺寸度量，
 * `getVirtualItems()` 恒为空，组件会走全量渲染兜底（见 `ChangeList.tsx` 的 `virtual`
 * 注释）。真机上的 DOM 行数受控由 `@tanstack/react-virtual` 保证，这里不重复它的活。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

/**
 * 把虚拟器换成「记录参数 + 给一行」的假实现。
 *
 * `vi.mock` 会被提升到文件顶部，所以只影响本文件；其它 ChangeList 用例仍在
 * 真实 `useVirtualRows` 上跑。
 */
const virtualCalls: { count: number; enabled: boolean }[] = [];
vi.mock('../../hooks/useVirtualRows', () => ({
  useVirtualRows: (options: { count: number; enabled: boolean }) => {
    virtualCalls.push({ count: options.count, enabled: options.enabled });
    return {
      getVirtualItems: () => [],
      getTotalSize: () => 0,
    };
  },
}));

import { ChangeList } from '../ChangeList';
import { change, installMockGit } from '../../test/gitMock';
import { CHG_ROOT_PATH } from '../../lib/chgTree';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { FileChange } from '../../lib/types';

/* ==================================================================== *
 * styles.css 的最小读取（只取「某条选择器的声明体 / 某个令牌的值」）
 * ==================================================================== */

/** 剥掉注释：注释里出现的 `1px 4px` / `#d8dae0` 是在解释历史，不是样式。 */
const cssCode = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 某个选择器的**所有**顶层规则体（`[data-theme="dark"]` 在文件里有两块）。 */
function blockBodies(selector: string): string[] {
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const at = cssCode.indexOf(`${selector} {`, from);
    if (at < 0) {
      return bodies;
    }
    const open = cssCode.indexOf('{', at);
    let depth = 0;
    let close = open;
    for (; close < cssCode.length; close += 1) {
      if (cssCode[close] === '{') {
        depth += 1;
      } else if (cssCode[close] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    bodies.push(cssCode.slice(open + 1, close));
    from = close + 1;
  }
}

/** 声明体里 `prop` 的第一处值（`width` 不能误命中 `min-width`）。 */
function declaredValue(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

/** 令牌在两套主题里的声明值（按主题名分组取第一个命中的块）。 */
function themeToken(theme: 'dark' | 'light', token: string): string | null {
  for (const body of blockBodies(`[data-theme="${theme}"]`)) {
    const value = declaredValue(body, token);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

/** `#rrggbb` 的相对亮度（WCAG 2.x）。 */
function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255);
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** 两个 `#rrggbb` 的对比度。 */
function contrast(foreground: string, background: string): number {
  const one = luminance(foreground);
  const two = luminance(background);
  const lighter = Math.max(one, two);
  const darker = Math.min(one, two);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 重置 store 的数据片 + 偏好（`prefs` 决定两个框的初始模式）。 */
function resetStore(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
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
    stashList: [],
    view: 'changes',
    overlay: null,
    busy: null,
    bgSync: null,
    statusLoading: false,
    activeFile: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    toasts: [],
    pendingStage: null,
    committing: false,
  });
}

async function openChanges(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/** 某个框的树/平铺开关（`data-pane` 是它唯一的稳定标记）。 */
function treeButton(pane: 'unstaged' | 'staged'): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.chg-view-btn[data-pane="${pane}"]`);
  if (node === null) {
    throw new Error(`没找到 ${pane} 框的树开关`);
  }
  return node;
}

/** 目录行的文本集合（`data-path` 是目录路径）。v0.9 起**排除**根行，专注真实目录。 */
function dirPaths(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.chg-dir:not(.is-root)')).map(
    (row) => row.dataset['path'] ?? '',
  );
}

/** 树顶根行（仓库文件夹名，v0.9）。平铺模式下应该不存在。 */
function rootRow(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.chg-dir.is-root');
}

/** 某一行上的引导线条数（`data-guide` 是给测试的可断言标记）。 */
function guideCount(row: Element | null): number {
  return row === null ? 0 : row.querySelectorAll('[data-guide]').length;
}

/** 按框分组的目录行（未暂存框在 DOM 里排在前面）。 */
function panes(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.chg-pane'));
}

beforeEach(() => {
  resetStore();
  virtualCalls.length = 0;
});

describe('ChangeList · 默认平铺（口径 2 / 口径 3）', () => {
  it('默认两个框都是平铺：没有任何目录行，且「全部暂存」是有边界的小按钮', async () => {
    installMockGit({
      files: [
        change('src/a.ts', false),
        change('src/b.ts', false),
        change('docs/c.md', true),
      ],
    });
    await openChanges();

    const { container } = render(<ChangeList />);

    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(false);
    expect(useAppStore.getState().prefs.changeTreeStaged).toBe(false);
    expect(container.querySelectorAll('.chg-dir')).toHaveLength(0);

    // 口径 3：不再是 `.link` 文字链，而是 `.chg-bulk` 按钮
    /*
     * 选择器收窄到 `.chg-head-actions`（v0.4.4）：组头左侧现在也有一簇图标按钮
     * （视图切换 + 全部展开 + 全部收起），虽然平铺视图下折叠那两颗不渲染，
     * 但「`.chg-pane` 里第一颗 `.chg-bulk`」这种写法靠的是「谁先出现在 DOM 里」，
     * 换个位置就会静默取错节点。这一颗本来就是右侧动作区里**唯一**的一颗，直接按区域取。
     */
    const bulk = container.querySelector('.chg-head-actions .chg-bulk');
    expect(bulk?.tagName).toBe('BUTTON');
    // v0.3.12：文案换成图标（三支并列箭头），可读名字由 aria-label / title 承担
    expect(bulk?.getAttribute('aria-label')).toBe('全部暂存');
    expect(bulk?.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('.chg-group-title .link')).toBeNull();
  });
});

describe('ChangeList · 树视图（口径 2）', () => {
  it('两个框各自独立：点未暂存的树开关不影响已暂存框', async () => {
    installMockGit({
      files: [change('src/a.ts', false), change('docs/c.md', true)],
    });
    await openChanges();

    const { container } = render(<ChangeList />);
    await userEvent.click(treeButton('unstaged'));

    // 只有未暂存框（第一个 pane）长了目录行：根行 + `src` = 2
    const [unstagedPane, stagedPane] = panes(container);
    expect(unstagedPane?.querySelectorAll('.chg-dir').length).toBe(2);
    expect(rootRow(unstagedPane as HTMLElement)).not.toBeNull();
    expect(stagedPane?.querySelectorAll('.chg-dir').length).toBe(0);
    // 开关状态也各自记账
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(true);
    expect(useAppStore.getState().prefs.changeTreeStaged).toBe(false);

    // 再把已暂存框也切成树：两个框都开，互不干扰
    await userEvent.click(treeButton('staged'));
    expect(useAppStore.getState().prefs.changeTreeStaged).toBe(true);
    expect(dirPaths(container)).toEqual(expect.arrayContaining(['src', 'docs']));

    // 关掉未暂存框 → 只有它回到平铺
    await userEvent.click(treeButton('unstaged'));
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(false);
    expect(useAppStore.getState().prefs.changeTreeStaged).toBe(true);
  });

  it('树模式下目录行可折叠：点一下，子树整棵消失；再点回来', async () => {
    installMockGit({
      files: [change('src/deep/a.ts', false), change('src/deep/b.ts', false)],
    });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    const { container } = render(<ChangeList />);
    // 单链压缩：src/deep 合成一行
    expect(dirPaths(container)).toEqual(['src/deep']);
    expect(container.querySelectorAll('.chg-pane [data-path="src/deep/a.ts"]').length).toBe(1);

    const dirRow = container.querySelector<HTMLElement>('.chg-dir[data-path="src/deep"]');
    expect(dirRow).not.toBeNull();
    // 无障碍：目录行是 button + aria-expanded（v0.9 补上后者）
    expect(dirRow?.getAttribute('role')).toBe('button');
    expect(dirRow?.getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(dirRow as HTMLElement);

    // 目录行还在（要能点回来），文件行没了
    expect(dirPaths(container)).toEqual(['src/deep']);
    expect(container.querySelector('[data-path="src/deep/a.ts"]')).toBeNull();
    expect(container.querySelector('[data-path="src/deep/b.ts"]')).toBeNull();
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src/deep']);
    expect(
      container.querySelector('.chg-dir[data-path="src/deep"]')?.getAttribute('aria-expanded'),
    ).toBe('false');

    await userEvent.click(container.querySelector('.chg-dir[data-path="src/deep"]') as HTMLElement);
    expect(container.querySelector('[data-path="src/deep/a.ts"]')).not.toBeNull();
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
  });

  it('冲突行置顶平铺、不进树（冲突时先看见它，而不是被折进目录）', async () => {
    installMockGit({
      files: [
        change('src/conflict.ts', false, 'U'),
        change('src/other.ts', false),
        change('docs/s.md', false),
      ],
    });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    const { container } = render(<ChangeList />);
    const pinned = container.querySelector('.chg-pinned');
    expect(pinned).not.toBeNull();
    // 冲突行在置顶区里，且不在目录树里
    expect(pinned?.querySelector('[data-path="src/conflict.ts"]')).not.toBeNull();
    expect(container.querySelector('.chg-rows [data-path="src/conflict.ts"]')).toBeNull();
    // 另一个文件照旧按目录分组
    expect(dirPaths(container)).toEqual(['docs', 'src']);
  });
});

describe('ChangeList · 树模式的虚拟化参数（口径 6 / 树回归）', () => {
  it('130 个文件 + 树模式 → 交给虚拟器的 count = 文件数 + 目录行数 + 根行，且 enabled=true', async () => {
    const files: FileChange[] = Array.from({ length: 130 }, (_unused, index) =>
      change(`src/d${index % 4}/f${index}.ts`, false),
    );
    installMockGit({ files });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    render(<ChangeList />);
    /*
     * v0.4.11：130 行超过「文件过多」阈值（50）→ 自动切树 + 全部收起。
     * 这条用例量的是「树展开后喂给虚拟器的行数」，所以先全部展开。
     */
    fireEvent.click(screen.getAllByLabelText(/全部展开/)[0] as Element);

    // 两个框各算一次；未暂存框那个是真有内容的（已暂存框 count=0）
    const busy = virtualCalls.filter((call) => call.count > 0);
    const last = busy[busy.length - 1];
    // 行数 = 根行（v0.9）+ 目录行（`src` + 4 个 `src/dN`）+ 130 个文件行 = 136
    expect(last?.count).toBe(136);
    expect(last?.enabled).toBe(true);
  });

  /*
   * 「平铺 130 行」这一档已经不可达（v0.4.11）：超过 50 行就强制树视图 + 全部收起，
   * 视图切换按钮同时被禁用 —— 所以这里只剩「小列表不该启用虚拟化」那半边。
   * 大列表的虚拟化由上面那条（树 + 全部展开）覆盖。
   */
  it('小列表不启用虚拟化', async () => {
    installMockGit({ files: [change('a.ts', false), change('b.ts', false)] });
    await openChanges();
    render(<ChangeList />);
    expect(virtualCalls.every((call) => call.enabled === false)).toBe(true);
  });
});

/* ==================================================================== *
 * v0.9 · 参照同类客户端的变更树（根行 / 引导线 / 无目录前缀 / 状态徽标）
 * ==================================================================== */

describe('ChangeList · 树视图观感 · 对齐同类客户端（v0.9）', () => {
  it('根行只在树模式出现，名字是仓库文件夹名；平铺模式没有它', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();

    // 平铺：一条目录行都没有（更不会有根行）
    const flat = render(<ChangeList />);
    expect(rootRow(flat.container)).toBeNull();
    expect(flat.container.querySelectorAll('.chg-dir')).toHaveLength(0);
    flat.unmount();

    // 树：根行 = 仓库文件夹名「fake-repo」（`openRepo('D:/tmp/fake-repo')`）
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });
    const tree = render(<ChangeList />);
    const root = rootRow(tree.container);
    expect(root).not.toBeNull();
    expect(root?.dataset['path']).toBe('');
    expect(root?.textContent).toContain('fake-repo');
    // 根行在 `src` 目录行之前（depth 0 打头）
    const dirs = Array.from(tree.container.querySelectorAll<HTMLElement>('.chg-dir'));
    expect(dirs[0]?.classList.contains('is-root')).toBe(true);
  });

  it('折叠根行 = 折叠全部：目录行与文件行一起消失，根行自己留着', async () => {
    installMockGit({
      files: [change('src/a.ts', false), change('docs/b.md', false)],
    });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    const { container } = render(<ChangeList />);
    expect(dirPaths(container)).toEqual(['docs', 'src']);

    await userEvent.click(rootRow(container) as HTMLElement);

    // 只剩根行
    expect(container.querySelectorAll('.chg-rows .chg-dir')).toHaveLength(1);
    expect(rootRow(container)).not.toBeNull();
    expect(container.querySelector('.chg-rows [data-path="src/a.ts"]')).toBeNull();
    expect(container.querySelector('.chg-rows [data-path="docs/b.md"]')).toBeNull();
    // 哨兵空串进折叠表（不是某个真实目录）
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['']);

    await userEvent.click(rootRow(container) as HTMLElement);
    expect(dirPaths(container)).toEqual(['docs', 'src']);
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
  });

  it('引导线条数 == 行深度（根行 0 条、一级 1 条、二级 2 条）', async () => {
    installMockGit({ files: [change('a/deep/x.ts', false), change('b.md', false)] });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    const { container } = render(<ChangeList />);
    // 根行 depth 0
    expect(guideCount(rootRow(container))).toBe(0);
    // `a/deep` 是 depth 1 的目录行
    const first = container.querySelector<HTMLElement>('.chg-dir[data-path="a/deep"]');
    expect(guideCount(first)).toBe(1);
    // 文件 `a/deep/x.ts` 是 depth 2
    expect(guideCount(container.querySelector('[data-path="a/deep/x.ts"]'))).toBe(2);
    // 根级文件 `b.md` 是 depth 1
    expect(guideCount(container.querySelector('[data-path="b.md"]'))).toBe(1);

    // 引导线是绝对定位的装饰：不影响行高（行内 padding-left 才是缩进）
    const style = first?.getAttribute('style') ?? '';
    expect(style).toContain('padding-left: 26px'); // 10 + 1 * 16
    expect(
      container.querySelector('[data-path="a/deep/x.ts"]')?.getAttribute('style') ?? '',
    ).toContain('padding-left: 42px'); // 10 + 2 * 16
  });

  it('树模式下文件行不带目录前缀；平铺模式仍带（路径信息不能一起丢）', async () => {
    installMockGit({ files: [change('src/deep/a.ts', false)] });
    await openChanges();

    const flat = render(<ChangeList />);
    const flatPath = flat.container.querySelector('[data-path="src/deep/a.ts"] .p');
    expect(flatPath?.querySelector('.dir')?.textContent).toBe('src/deep/');
    expect(flatPath?.textContent).toBe('src/deep/a.ts');
    flat.unmount();

    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });
    const tree = render(<ChangeList />);
    const treePath = tree.container.querySelector('.chg-rows [data-path="src/deep/a.ts"] .p');
    // 目录已经由层级表达 → 只剩文件名
    expect(treePath?.querySelector('.dir')).toBeNull();
    expect(treePath?.textContent).toBe('a.ts');
  });

  it('状态徽标：14×14 的 `st is-badge <状态>`，块里是图示而非字母（data-status / aria-label 可读）', async () => {
    installMockGit({
      files: [
        change('a.ts', false, 'A'),
        change('m.ts', false, 'M'),
        change('d.ts', false, 'D'),
        change('r.ts', false, 'R'),
      ],
    });
    await openChanges();

    const { container } = render(<ChangeList />);
    const badge = (path: string): Element | null =>
      container.querySelector(`[data-path="${path}"] .st`);

    for (const [path, status, label] of [
      ['a.ts', 'A', '新增'],
      ['m.ts', 'M', '修改'],
      ['d.ts', 'D', '删除'],
      ['r.ts', 'R', '重命名'],
    ] as const) {
      const node = badge(path);
      expect(node?.classList.contains('st')).toBe(true);
      expect(node?.classList.contains('is-badge')).toBe(true);
      // 状态自成一个类名，CSS 靠它挑底色（`.st.is-badge.A` 等）
      expect(node?.classList.contains(status)).toBe(true);
      // 不再有字母文本；语义由 data-status / aria-label 提供
      expect(node?.textContent).toBe('');
      expect(node?.getAttribute('data-status')).toBe(status);
      expect(node?.getAttribute('aria-label')).toBe(label);
      expect(node?.querySelector('svg')).not.toBeNull();
    }
  });
});

/* ==================================================================== *
 * v0.9 复核修（QA 的 P1-1 / P2-1 / P2-2 / P2-5）
 * ==================================================================== */

describe('引导线令牌：浅色下必须有足够墨量（P1-1）', () => {
  it('`--chg-guide` 在深 / 浅两套主题里都有定义', () => {
    expect(themeToken('dark', '--chg-guide')).toBe('#5f6673');
    // 2026-11-10 降亮：底色从纯白压到 #e6e9ee，引导线跟着压深一档（2.34 → 2.56 压画布）
    expect(themeToken('light', '--chg-guide')).toBe('#8b95a3');
  });

  it('`.chg-guide` 用 `--chg-guide`，不再用 `--border-strong`', () => {
    const body = blockBodies('.chg-guide')[0] ?? '';
    const image = declaredValue(body, 'background-image') ?? '';
    expect(image).toContain('var(--chg-guide)');
    expect(image).not.toContain('var(--border-strong)');
    // 顺手钉住 `--border-strong` 本身没被改（它服务按钮 / 输入框描边）
    expect(themeToken('dark', '--border-strong')).toBe('#5f6673');
    expect(themeToken('light', '--border-strong')).toBe('#b0b9c5');
  });

  it('浅色引导线压 `--bg` 与 `--bg-hover` 都 ≥ 2.1:1（描边灰够不上这条线）', () => {
    const guide = themeToken('light', '--chg-guide') as string;
    const bg = themeToken('light', '--bg') as string;
    const hover = themeToken('light', '--bg-hover') as string;
    // 两档都过线：hover 是用户扫列表时最常停留的状态，不能只有静止态达标
    expect(contrast(guide, bg)).toBeGreaterThanOrEqual(2.1);
    expect(contrast(guide, hover)).toBeGreaterThanOrEqual(2.1);
    /*
     * 对照：描边灰**过不了引导线这条线**，这正是 P1-1 的「为什么」。
     * 阈值不写死具体数值（旧版断言 < 1.5，那是白底时代的数字）：底色一改，
     * `--border-strong` 的相对量就变了。钉住「低于 2.1」才是不随底色漂移的那条规则。
     */
    expect(contrast(themeToken('light', '--border-strong') as string, bg)).toBeLessThan(2.1);
    // 深色侧同理（3:1 档）
    expect(contrast(themeToken('dark', '--chg-guide') as string, themeToken('dark', '--bg') as string))
      .toBeGreaterThanOrEqual(3);
  });
});

describe('点距与行高对齐（P2-1）', () => {
  it('`background-size` 是 1px 5px，且 30（行高）% 5 === 0', () => {
    const guide = blockBodies('.chg-guide')[0] ?? '';
    expect(declaredValue(guide, 'background-size')).toBe('1px 5px');

    // v0.3.18：行高搬进共用的几何基类 `.list-row`（`.chg-row` 现在只挂它、不再自己声明）
    const rowHeight = Number(
      /^(\d+)px$/.exec(declaredValue(blockBodies('.list-row')[0] ?? '', 'height') ?? '')?.[1],
    );
    expect(rowHeight).toBe(30);
    const period = 5;
    // 整除 → 每行的点相位一致，相邻行之间没有「密一下 / 疏一下」的抖动
    expect(rowHeight % period).toBe(0);
  });
});

describe('徽标不把文件名挤右（P2-2）', () => {
  it('`.st.is-badge` 用 `margin: 0 -1px` 把 14px 占位收回 12（与 caret 同宽）', () => {
    const badge = blockBodies('.st.is-badge')[0] ?? '';
    expect(declaredValue(badge, 'margin')).toBe('0 -1px');
    // 尺寸没变（14 的方块，视觉不变，只是占位收 2px）
    expect(declaredValue(badge, 'width')).toBe('14px');
    // caret 宽度不许动：引导线几何按它算（12 / 2 = 6）
    expect(declaredValue(blockBodies('.chg-caret')[0] ?? '', 'width')).toBe('12px');
  });
});

describe('根行折叠不粘（P2-5）', () => {
  it('从平铺切回树 → 清掉根哨兵，其它目录的折叠记忆保留', () => {
    // 先折叠根，再「切到平铺再切回来」
    useAppStore.setState({ chgCollapsed: { unstaged: [CHG_ROOT_PATH, 'src'], staged: [] } });

    act(() => {
      useAppStore.getState().toggleChgView('unstaged');
    });

    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(true);
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src']);

    // 再切一次（树 → 平铺）不该顺手改动折叠表：用户没点任何目录
    act(() => {
      useAppStore.getState().toggleChgView('unstaged');
    });
    expect(useAppStore.getState().prefs.changeTreeUnstaged).toBe(false);
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual(['src']);
    // 另一个框全程没被碰
    expect(useAppStore.getState().chgCollapsed.staged).toEqual([]);
  });

  it('UI 路径同样生效：折叠根 → 切平铺 → 切回树，整棵树重新展开', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openChanges();
    useAppStore.setState({
      prefs: { ...useAppStore.getState().prefs, changeTreeUnstaged: true },
    });

    const { container } = render(<ChangeList />);
    await userEvent.click(rootRow(container) as HTMLElement);
    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([CHG_ROOT_PATH]);

    await userEvent.click(treeButton('unstaged')); // → 平铺
    await userEvent.click(treeButton('unstaged')); // → 树

    expect(useAppStore.getState().chgCollapsed.unstaged).toEqual([]);
    // 文件行回来了（不再只有一根收起的光杆根节点）
    expect(container.querySelector('.chg-rows [data-path="src/a.ts"]')).not.toBeNull();
  });
});
