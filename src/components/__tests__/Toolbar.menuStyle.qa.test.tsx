// @vitest-environment jsdom
/**
 * 工具行两个 caret 菜单「改视觉 / 改图标」那轮的 **副作用证明**（v0.2.0，QA 复核）。
 *
 * 工程师的自述是「只改视觉与图标，不改功能、文案、id、aria-label」。所以本文件不重复
 * 测「点了弹哪个弹窗」（`Toolbar.test.tsx` / `SyncSplitModals.test.tsx` 已覆盖），
 * 只钉住**光看视觉改动就会被弄坏**的那几条链路：
 *
 * 1. **展开态成对**：`data-open` 与 `aria-expanded` 必须只亮被点的那一颗，
 *    同一时刻另一颗保持关闭；关闭后两者一起回落、菜单从 DOM 移除。
 *    （样式全靠这两个属性驱动：`.tool-split[data-open="1"]` 铺底色、
 *    `.tool-caret[aria-expanded="true"] svg` 旋转；属性不回落 → 箭头一直朝上。）
 * 2. **键盘不退化**：打开后焦点落在第一行，`↑`/`↓` 不逃出菜单，`Enter` 能触发，
 *    `Esc` 能关闭。
 * 3. **无障碍不退化**：图标槽 `aria-hidden`、图标 svg 的 `viewBox` / 有效线宽、
 *    两个菜单的图标不是同一个形状、`id` / `aria-label` / `title` / 文案一字未变。
 *
 * v0.2.1 的变更：推送菜单多了一项「一键推送」（在「撤销提交」之前，中间一条分隔线）。
 * 本文件凡是用 `firstRow` 隐式代表「那一项」的断言，都改成按文案点名（`rowByLabel`），
 * 并补上「新项走 IPC 而不是弹窗」的分叉断言 —— 行序变了，语义没变。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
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

/** caret 弹出的那份菜单（按结构认 `.menu-tool`，不靠可访问名）。 */
function toolMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.menu.menu-tool');
}

/** 两个 `.tool-split` 的 `data-open`，按「先获取更新、后推送」的顺序返回。 */
function openFlags(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.tool-split')).map(
    (node) => node.getAttribute('data-open') ?? '<缺属性>',
  );
}

/** 菜单里第一条 `[data-row="1"]` 行（**可能是 disabled 的**，正是「不给它抢焦点」要验的）。 */
function firstRow(menu: HTMLElement): HTMLElement {
  const row = menu.querySelector<HTMLElement>('[data-row="1"]');
  if (row === null) {
    throw new Error('菜单里没有 [data-row="1"]');
  }
  return row;
}

/**
 * 按文案取菜单行（v0.2.1）。
 *
 * 推送那颗菜单现在有两行（「一键推送」+「撤销提交」），`firstRow` 不再等于
 * 「那一项」。凡是钉住某一条具体链路的断言都要按文案点名，否则会因为行序变化而误判。
 */
function rowByLabel(menu: HTMLElement, text: string): HTMLElement {
  const row = Array.from(menu.querySelectorAll<HTMLElement>('[data-row="1"]')).find(
    (node) => node.querySelector('.mi-main')?.textContent === text,
  );
  if (row === undefined) {
    throw new Error(`菜单里没有「${text}」`);
  }
  return row;
}

/** 菜单里全部行文案（按渲染顺序）。 */
function labels(menu: HTMLElement): string[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('.menu-item .mi-main')).map(
    (node) => node.textContent ?? '',
  );
}

beforeEach(() => {
  resetStore();
});

/* ------------------------------ 1. 展开态成对 ------------------------------ */

describe('展开态：data-open 与 aria-expanded 成对，互不串台', () => {
  it('打开「获取更新」菜单 → 只有前一颗 data-open="1"，推送那颗仍是 0', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    // 初始态：两颗都是关闭，两个 caret 的 aria-expanded 都是 false
    expect(openFlags()).toEqual(['0', '0']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('false');

    await userEvent.click(byId('syncMenuBtn'));

    expect(openFlags()).toEqual(['1', '0']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('true');
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('false');
  });

  it('打开「推送」菜单 → 只有后一颗 data-open="1"，获取更新那颗是 0（不一起亮）', async () => {
    // HEAD 标成未推送 → 「撤销提交」可用，菜单里有一行能聚焦
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));

    expect(openFlags()).toEqual(['0', '1']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('true');
  });

  it('开着 A 直接点 B → 旧的关、新的开（同一次点击内完成，不出现两颗都亮）', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(byId('pushMenuBtn'));

    expect(openFlags()).toEqual(['0', '1']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('true');
    // 菜单只剩一份（不是两份叠着）
    expect(document.querySelectorAll('.menu.menu-tool')).toHaveLength(1);
  });

  it('Esc 关闭后：两个属性一起回落，菜单从 DOM 移除', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    expect(toolMenu()).not.toBeNull();

    await userEvent.keyboard('{Escape}');

    expect(openFlags()).toEqual(['0', '0']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(toolMenu()).toBeNull();
  });

  it('点菜单项之后属性也回落（不是「关菜单忘了复位」）', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(document.querySelector('.menu-tool .menu-item') as HTMLElement);

    expect(openFlags()).toEqual(['0', '0']);
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
    expect(toolMenu()).toBeNull();
  });
});

/* ------------------------------ 2. 键盘可达 ------------------------------ */

describe('键盘：焦点落第一行、↑↓ 不逃逸、Enter 触发、Esc 关闭', () => {
  it('打开后焦点在「获取更新」；↑ / ↓ 逐项移动，不跑回 body', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    const menu = toolMenu() as HTMLElement;
    expect(menu).not.toBeNull();
    /*
     * v0.2.5：拉取菜单从「单项」变成「获取更新 + 分隔线 + 强制更新」，所以 ↑↓ 不再
     * 「循环回自己」，而是真的在多项之间走 —— 断言按文案点名。
     * v0.2.6：中间插入「变基更新」（分隔线之前），下行路径变成三项。
     * v0.3.7：再插入「合并更新」（排在变基之前），下行路径变成四项。
     */
    expect(document.activeElement).toBe(rowByLabel(menu, '获取更新'));

    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rowByLabel(menu, '合并更新'));

    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rowByLabel(menu, '变基更新'));

    // 分隔线不抢焦点：再按一次直接落到分隔线之后的「强制更新」
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rowByLabel(menu, '强制更新'));

    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rowByLabel(menu, '变基更新'));

    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rowByLabel(menu, '合并更新'));

    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rowByLabel(menu, '获取更新'));
    // 焦点没掉到别处（「逃逸」的典型症状是 activeElement 变成 body）
    expect(document.activeElement).not.toBe(document.body);
  });

  it('Enter 命中「强制更新」→ 开强制更新弹窗，并关闭菜单', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    // 第一行是「获取更新」（动作），危险项在分隔线之后
    expect(document.activeElement).toBe(rowByLabel(toolMenu() as HTMLElement, '获取更新'));
    // ↓ 三次：越过「合并更新」「变基更新」才到危险项
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowDown}');

    await userEvent.keyboard('{Enter}');

    expect(useAppStore.getState().overlay).toEqual({ kind: 'forceUpdate' });
    expect(toolMenu()).toBeNull();
  });

  it('Enter 命中「获取更新」→ 走 allBranches 的拉取（不弹窗）', async () => {
    installMockGit({ ahead: 0 });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    expect(document.activeElement).toBe(rowByLabel(toolMenu() as HTMLElement, '获取更新'));

    await userEvent.keyboard('{Enter}');

    await waitFor(() => {
      expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
    });
    // 「获取更新」是动作：不开任何弹窗
    expect(useAppStore.getState().overlay).toBeNull();
    expect(toolMenu()).toBeNull();
  });

  it('推送菜单的 Enter 走到撤销弹窗（图标/样式改动没有把 key 弄错）', async () => {
    // v0.2.1：推送菜单第一行变成「一键推送」（点击直接发 IPC），所以要 ↓ 到撤销那一行
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    expect(document.activeElement).toBe(firstRow(toolMenu() as HTMLElement));

    /*
     * v0.3.18：「强制推送」插在「一键推送」与「撤销提交」之间，所以要多按一次 ↓。
     * 这一行默认是可聚焦的（假后端给的是 `ahead` 态，强推可用）。
     */
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toBe(
      rowByLabel(toolMenu() as HTMLElement, '撤销提交'),
    );

    await userEvent.keyboard('{Enter}');

    expect(useAppStore.getState().overlay).toEqual({ kind: 'undoCommit' });
  });

  it('推送菜单第一行的 Enter 发 push_all（不是弹窗）', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0', 'v1.1.0'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    expect(document.activeElement).toBe(firstRow(toolMenu() as HTMLElement));

    await userEvent.keyboard('{Enter}');

    await waitFor(() => {
      expect(useAppStore.getState().toasts[0]?.title).toBe('已推送 1 个提交、2 个标签');
    });
    // 关键分叉：「一键推送」是动作，不该开任何弹窗
    expect(useAppStore.getState().overlay).toBeNull();
  });

  it('焦点只落在可用项：撤销项禁用时不抢焦点，落在「一键推送」上', async () => {
    // 默认 log 的 HEAD 是「已推送」→ 撤销项 disabled；
    // 「一键推送」现在不再依赖「本地有标签」（它还要推提交），所以它是可聚焦的那一行
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    const menu = toolMenu();
    expect(menu).not.toBeNull();
    expect(rowByLabel(menu as HTMLElement, '撤销提交')).toBeDisabled();
    // 不把焦点塞给 disabled 的那一行，也不丢回 body
    expect(document.activeElement).toBe(rowByLabel(menu as HTMLElement, '一键推送'));
  });
});

/* --------------------------- 3. 结构与文案冻结 --------------------------- */

describe('id / aria-label / 气泡文案一字未变（视觉改动不许动它们）', () => {
  /*
   * v0.3.18：这两颗 caret 的原生 `title` 换成了自绘 tooltip（T05 批量迁移），
   * 所以这里断的是**气泡文案**而不是 `title` 属性 —— 用户看到的字一个都没变，
   * 变的只是谁负责画那个气泡。`id` / `aria-haspopup` / `aria-label` / `data-menu-anchor`
   * 仍然逐项钉住。
   */
  it('四个锚点按钮的 id、aria-haspopup、aria-label、气泡文案保持原值', async () => {
    installMockGit({});
    await openRepo();
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );

    expect(byId('syncAllBtn').tagName).toBe('BUTTON');
    expect(byId('pushBtn').tagName).toBe('BUTTON');

    const syncCaret = byId('syncMenuBtn');
    expect(syncCaret.getAttribute('aria-haspopup')).toBe('menu');
    expect(syncCaret.getAttribute('aria-label')).toBe('拉取 · 更多操作');
    expect(syncCaret.getAttribute('data-menu-anchor')).toBe('sync');

    const pushCaret = byId('pushMenuBtn');
    expect(pushCaret.getAttribute('aria-haspopup')).toBe('menu');
    expect(pushCaret.getAttribute('aria-label')).toBe('推送 · 更多操作');
    expect(pushCaret.getAttribute('data-menu-anchor')).toBe('push');

    // 气泡文案（原 `title` 的原话，一个字没改）
    fireEvent.mouseOver(syncCaret);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('拉取选项');
    });
    fireEvent.mouseOver(pushCaret);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('推送选项');
    });
    expect(syncCaret.getAttribute('title')).toBeNull();
    expect(pushCaret.getAttribute('title')).toBeNull();
  });

  /*
   * v0.3.1：菜单项文案去掉了句尾省略号（`强制更新…` → `强制更新`、`撤销提交…` → `撤销提交`），
   * 按钮忙碌文案同理（`推送中…` → `推送中`）。所以下面钉的是**当前定稿清单**，
   * 顺序仍然是需求的一部分（常规动作在前、危险动作在后）。
   */
  it('主按钮的可见文案与菜单项文案清单（v0.3.1 已去掉句尾省略号）', async () => {
    installMockGit({ ahead: 1 });
    await openRepo();
    render(<Toolbar />);

    expect(byId('syncAllBtn').querySelector('.tl-main')?.textContent).toBe('拉取');
    // v0.2.4（方案 B）：ahead 数字内联在 `.tl-main` 里，所以这里用「以文案开头」而不是全等
    expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toMatch(/^推送/);

    await userEvent.click(byId('syncMenuBtn'));
    // v0.2.5：拉取菜单 = 「获取更新」+ 分隔线 +「强制更新」（常规动作在前）
    // v0.2.6：中间插入「变基更新」（git pull --rebase），仍在分隔线之前
    // v0.3.7：变基之前再插一项「合并更新」（git pull --no-rebase），按「动得越少越靠前」排
    expect(labels(toolMenu() as HTMLElement)).toEqual([
      '获取更新',
      '合并更新',
      '变基更新',
      '强制更新',
    ]);

    await userEvent.click(byId('syncMenuBtn'));
    await userEvent.click(byId('pushMenuBtn'));
    /*
     * v0.2.1：推送菜单从「只有撤销」变成「一键推送 + 分隔线 + 撤销提交」。
     * 这里钉住**整份文案清单与顺序**（顺序也是需求的一部分：标签在撤销之前）。
     */
    // v0.3.18：「强制推送」自成一组，插在「一键推送」之后
    expect(labels(toolMenu() as HTMLElement)).toEqual(['一键推送', '强制推送', '撤销提交']);
  });

  it('每个菜单项的文字都是 .mi-main 里的唯一文本节点（图标槽不掺文字）', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    for (const item of Array.from(document.querySelectorAll('.menu-tool .menu-item'))) {
      const slot = item.querySelector('.mi-ico');
      expect(slot).not.toBeNull();
      // 槽里只有 svg，没有文字：读屏念的是 label，不是图标
      expect((slot as HTMLElement).textContent).toBe('');
      expect((item.querySelector('.mi-main') as HTMLElement).textContent).not.toBe('');
    }
  });
});

/* ------------------------- 4. 264px 里塞得下最长那条 ------------------------- */

/**
 * 粗估一段文案在 12.5px 下占多宽。
 *
 * jsdom 没有排版引擎，量不出真实宽度，所以按字体口径估：CJK 一字 ≈ 一个字号（12.5px），
 * 拉丁字母 / 数字 / 半角标点 ≈ 0.55 个字号。误差 ~10%，用来判断「会不会换行 / 撑破」
 * 足够 —— 真要贴边才需要精确值，而正常文案离贴边还很远（见下面的余量断言）。
 */
function estimateWidth(text: string): number {
  const cjk = /[\u3000-\u9fff\uff00-\uffef]/;
  let total = 0;
  for (const char of text) {
    total += cjk.test(char) ? 12.5 : 12.5 * 0.55;
  }
  return total;
}

describe('浮层尺寸：.menu-tool 264px 容得下最长一条，不换行也不溢出', () => {
  it('五个标签都是 4 个字（等宽），按 264px 预算校验：图标槽 + 两侧内边距之外仍有富余', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    /*
     * v0.3.1 之前最长的标签是「撤销提交…」（5 个字符，带省略号），所以这条用例按它点名做
     * 宽度预算；去掉句尾省略号之后，五个标签（获取更新 / 变基更新 / 强制更新 / 一键推送 /
     * 撤销提交）全是 4 个字、等宽 —— 拿其中任意一条算都等价，仍按文案点名取「撤销提交」。
     */
    const label = rowByLabel(toolMenu() as HTMLElement, '撤销提交').querySelector<HTMLElement>(
      '.mi-main',
    );
    expect(label).not.toBeNull();
    const text = label?.textContent ?? '';
    expect(text).toBe('撤销提交');
    expect(Array.from(text)).toHaveLength(4);

    // 264 = 面板宽；16 = `.menu` 左右 padding 各 8；16 = 图标槽；9 = 行内 gap；20 = 行左右 padding 各 10
    const available = 264 - 16 - 16 - 9 - 20;
    const used = estimateWidth(text);
    expect(used, `文案约 ${used.toFixed(1)}px，可用 ${available}px`).toBeLessThan(available);
    // 余量要够松：以后再加个把字也不至于把这一行挤成两行
    expect(available - used).toBeGreaterThan(40);
  });

  it('推送菜单里每一行（含新增的「一键推送」）都在 264px 内放得下', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    const menu = toolMenu() as HTMLElement;
    const available = 264 - 16 - 16 - 9 - 20;
    for (const text of labels(menu)) {
      const used = estimateWidth(text);
      expect(used, `「${text}」约 ${used.toFixed(1)}px，可用 ${available}px`).toBeLessThan(available);
    }
  });

  it('每一项都是一行（.mi-main 里没有 <br> / 没有换行符）', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    for (const label of Array.from(document.querySelectorAll<HTMLElement>('.menu-tool .mi-main'))) {
      expect(label.innerHTML).not.toContain('<br');
      expect((label.textContent ?? '').includes('\n')).toBe(false);
    }
  });
});

/* ---------------------------- 5. 图标本身的口径 ---------------------------- */
describe('图标：aria-hidden、24 viewBox、15px 下有效线宽 ≥1px、两颗不同形', () => {
  /** 取当前打开菜单里那一项的图标 svg。 */
  function menuIcon(): SVGElement {
    const svg = document.querySelector<SVGElement>('.menu-tool .mi-ico svg');
    if (svg === null) {
      throw new Error('菜单项里没有图标 svg');
    }
    return svg;
  }

  /** 取某一行的图标 svg（v0.2.1：推送菜单有多行，得按文案点名）。 */
  function iconOfLabel(text: string): SVGElement {
    const svg = rowByLabel(toolMenu() as HTMLElement, text).querySelector<SVGElement>('.mi-ico svg');
    if (svg === null) {
      throw new Error(`「${text}」没有图标 svg`);
    }
    return svg;
  }

  it('图标槽 aria-hidden；svg 自己也是 aria-hidden（两层都不会被念成内容）', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    const slot = document.querySelector('.menu-tool .mi-ico');
    expect(slot?.getAttribute('aria-hidden')).toBe('true');
    expect(menuIcon().getAttribute('aria-hidden')).toBe('true');
  });

  it('「强制更新」图标：24 viewBox、stroke 1.6/2.2，缩到 15px 后有效线宽 ≥1px', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    // v0.2.5：拉取菜单第一项已变成「获取更新」（16 viewBox 的工具图标），
    // 强制更新的图标按文案点名取
    const svg = iconOfLabel('强制更新');
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');

    const widths = Array.from(svg.querySelectorAll('path')).map((path) =>
      Number(path.getAttribute('stroke-width')),
    );
    expect(widths.length).toBeGreaterThan(0);
    // 15px 渲染宽 = CSS 里 `.menu-item svg { width: 15px }`
    const scale = 15 / 24;
    const effective = widths.map((width) => width * scale);
    for (const [index, width] of effective.entries()) {
      // 有效线宽 < 1px 在 1x 屏上会糊成灰边，这是「15px 图标能不能看清」的下限
      expect(width, `第 ${index} 条 path 有效线宽 ${width.toFixed(2)}px`).toBeGreaterThanOrEqual(1);
    }
    // 底线刻意粗一档（2.2 vs 1.6）—— 这是它和 IconUpdateAll 区分开的唯一手段
    expect(Math.max(...widths)).toBeGreaterThan(Math.min(...widths));
  });

  it('「撤销」图标：24 viewBox、stroke 1.6，有效线宽 ≥1px', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('pushMenuBtn'));
    // v0.2.1：第一行是「一键推送」（16 viewBox 的小图标），撤销图标按文案点名
    const svg = iconOfLabel('撤销提交');
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');

    const widths = Array.from(svg.querySelectorAll('path')).map((path) =>
      Number(path.getAttribute('stroke-width')),
    );
    expect(widths.length).toBeGreaterThan(0);
    for (const width of widths) {
      expect(width * (15 / 24)).toBeGreaterThanOrEqual(1);
    }
  });

  it('两颗菜单的第一项图标 outerHTML 不同（不是同一个形状）', async () => {
    installMockGit({ ahead: 1, unpushed: ['9b43b16aa'], tags: ['v1.0.0'] });
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    const force = menuIcon().outerHTML;
    await userEvent.click(byId('syncMenuBtn'));

    await userEvent.click(byId('pushMenuBtn'));
    const tags = menuIcon().outerHTML;

    expect(force).not.toBe('');
    expect(tags).not.toBe('');
    expect(tags).not.toBe(force);
    // 路径数据也必须不同，光 class 不同不算「一眼能分开」
    expect(tags.replace(/class="[^"]*"/g, '')).not.toBe(force.replace(/class="[^"]*"/g, ''));

    // 同一份菜单里三颗图标也各不相同（标签 / 撤销属于两种语义）
    const undo = iconOfLabel('撤销提交').outerHTML;
    expect(undo).not.toBe(tags);
  });
});
