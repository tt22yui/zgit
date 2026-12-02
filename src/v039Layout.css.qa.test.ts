/**
 * v0.3.9 布局改动的 **CSS 契约**（QA 补）。
 *
 * jsdom 不跑 CSS，所以「标签条搬进标题栏」这一轮的几条硬约束在组件测试里是**测不出来**的：
 * 该有的行没了、该没的线还在、省略号因为缺 `min-width: 0` 不生效 —— 这些全都只在
 * 真实 WebView 里看得见。这里按仓库既有做法（`tabStrip.css.test.ts` / `theme.tokens.test.ts`）
 * 把结论读成断言，至少让「有人顺手改回去」的时候能红。
 *
 * 覆盖：
 * 1. 视图切换（变更 / 历史）**不是实心按钮**：激活态无整块底色；2026-11-16 起改成
 *    「底槽 + 抬起小卡」（v0.3.17 起槽 40px / 卡 36px，槽用 `--bg-sub`、卡用 `--bg-raise`），
 *    上一版的下划线 `::after` 已删除；
 * 2. 对比窗口标题栏：高度仍 38px、`.diff-tabs` 不再自带下边框与底色；
 *    v0.4.4 起 `.p` / `.ctx` 两条规则已删除，`.diff-tools` 从「标签条下面的
 *    独立一行」退成「标题栏里的一段」，`.dt-btn` 从文字胶囊改成 24×24 方图标；
 * 3. 工具行：主按钮固定 96px、`.tool-caret` 自己不铺底色（底色由 `.tool-split` 统一给）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里大量出现「原先写的是 …」，那是历史说明，不是生效的样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个**精确选择器**的声明块（支持逗号分组；`@media` 里的同名规则也会被取到）。 */
function block(selector: string): string {
  const target = selector.replace(/\s+/g, '');
  const found: string[] = [];
  for (const piece of code.split('}')) {
    const brace = piece.indexOf('{');
    if (brace < 0) {
      continue;
    }
    const selectors = piece
      .slice(0, brace)
      .split(',')
      .map((one) => one.trim().replace(/\s+/g, ''));
    if (selectors.includes(target)) {
      found.push(piece.slice(brace + 1));
    }
  }
  return found.join('\n');
}

/** 整个样式表里是否出现过这个选择器（含分组内的成员）。 */
function hasSelector(selector: string): boolean {
  const target = selector.replace(/\s+/g, '');
  return code.split('}').some((piece) => {
    const brace = piece.indexOf('{');
    if (brace < 0) {
      return false;
    }
    return piece
      .slice(0, brace)
      .split(',')
      .map((one) => one.trim().replace(/\s+/g, ''))
      .includes(target);
  });
}

describe('视图切换（变更 / 历史）· 标签观感而非按钮', () => {
  it('激活态不再有整块底色（否则一行里出现三种「按钮」）', () => {
    const active = block('.vs-btn.is-active');
    expect(active).not.toBe('');
    expect(active).not.toMatch(/background:\s*var\(--accent-fill\)/);
    expect(active).toContain('font-weight: 600');
  });

  it('激活态是槽里抬起的小卡：槽 40px + 卡 36px（v0.3.17 起与 `.tool-2l` 同高），下划线指示器已删除', () => {
    const slot = block('.view-switch');
    // 槽必须用 `--bg-sub`：石墨 / 暖沙下 `--bg-input` 与 `--bg-raise` 同值，卡会消失
    expect(slot).toContain('background: var(--bg-sub)');
    expect(slot).not.toContain('var(--bg-input)');
    expect(slot).toContain('height: 40px');

    const card = block('.vs-btn.is-active');
    expect(card).toContain('background: var(--bg-raise)');
    expect(card).toContain('border-color: var(--border)');
    expect(card).toContain('box-shadow: var(--shadow-tab)');

    // 卡 36px：槽 40 − 1×2 边框 − 2×2 内边距 = 内容盒 34，卡比它高 2px、居中压进 padding 区
    // （与改前的 30/26 完全同比例）。工具行实际 52px（4245 行覆盖 645 行），槽上下各留 6px
    expect(block('.vs-btn')).toContain('height: 36px');
    // 下划线是上一版的语言（v0.3.8），这版用「抬起的小卡」表达激活，别再回来
    expect(hasSelector('.vs-btn::after')).toBe(false);
    expect(hasSelector('.vs-btn.is-active::after')).toBe(false);
  });

  // QA 补（v0.3.17 复审）：上面那条只钉了「槽 40 / 卡 36」。把左右 padding 改回 10、
  // 字号改回 `--fs-sm`、图标改回 14，测试仍然是绿的 —— 这三项是第 10 条明确要一起改的，
  // 补在这里。窄屏那条也必须留：`.vs-btn` 是 `@media` 里的**第一条规则**，
  // 上面的 `block()` 解析器取不到（`indexOf('{')` 先撞到 `@media` 的 `{`），只能按原文匹配。
  it('槽 40 的配套项：padding 12 / 字号 `--fs-md` / 图标 16，窄屏仍是 padding 10、高度不缩', () => {
    const card = block('.vs-btn');
    expect(card).toContain('padding: 0 12px');
    expect(card).toContain('font-size: var(--fs-md)');
    const icon = block('.vs-btn svg');
    expect(icon).toContain('width: 16px');
    expect(icon).toContain('height: 16px');

    // 1000px 断点不止一处（`.app` 那边也有一个），所以逐个找、只要有一处带这条即可
    const narrows = [...code.matchAll(/@media\s*\(max-width:\s*1000px\)\s*\{[\s\S]*?\n\}/gu)].map(
      (match) => match[0],
    );
    expect(narrows.some((one) => one.includes('.vs-btn { padding: 0 10px; }'))).toBe(true);
    // 「与 `.tool-2l` 同高」是 40 的由来。
    // 注意：`.toolbar` 有两条同名规则（645 行 48px、4250 行 52px），后一条生效，
    // 所以这里不断言工具行高度 —— 断 48 会因为前一条残留的声明而永真。
    expect(block('.btn.tool-2l')).toContain('height: 40px');
  });

  it('`.vs-btn.is-active:active` 这条规则**不存在**（按下去不该突然变实心）', () => {
    expect(hasSelector('.vs-btn.is-active:active')).toBe(false);
    // 但同组里其它两条实心选中态仍在（别把整条规则删了）
    expect(hasSelector('.seg button.is-on:active')).toBe(true);
    expect(hasSelector('.set-nav-item.is-on:active')).toBe(true);
  });
});

describe('对比窗口标题栏 · 标签条搬进来之后', () => {
  it('标题栏高度仍是 38px（标签变高会把窗口三键顶歪）', () => {
    expect(block('.diff-win-bar')).toContain('height: 38px');
  });

  it('`.diff-tabs` 不再自带下边框与底色（它已经在标题栏里了）', () => {
    const tabs = block('.diff-tabs');
    expect(tabs).toContain('border-bottom: 0');
    expect(tabs).not.toMatch(/border-bottom:\s*1px/);
    expect(tabs).toContain('background: transparent');
    // 高度跟随父级，不再自占 32px 一行
    expect(tabs).toContain('height: 100%');
    expect(tabs).not.toContain('height: 32px');
  });

  it('v0.4.4：`.p` / `.ctx` 两条规则已删除，标签条仍能吃掉剩余空间', () => {
    // 标题栏只剩「标签条 → 差异工具条 → 三键」；`.p`（左上角文件名）与
    // `.ctx`（标签条右侧的 git 提交摘要）连同规则一起删了
    expect(hasSelector('.diff-win-bar .p')).toBe(false);
    expect(hasSelector('.diff-win-bar .ctx')).toBe(false);
    // 但把工具条推到右端的那条力还在：标签条 `flex-grow` 吃光剩余空间
    expect(block('.diff-tabs')).toContain('flex: 1 1 auto');
    expect(block('.diff-tabs')).toContain('min-width: 0');
  });

  it('v0.4.4：`.diff-tools` 退掉「独立一行」的三件套，`.dt-btn` 改成 24×24 方图标', () => {
    const tools = block('.diff-tools');
    expect(tools).not.toBe('');
    // 这三条是它作为标签条下面一行时的遗留：留着会顶破 38px 的标题栏
    expect(tools).not.toContain('height: 34px');
    expect(tools).not.toContain('border-bottom');
    expect(tools).not.toContain('background');
    expect(tools).toContain('padding: 0');
    // 标签条不可滚动 / 没有标签时的贴右兜底
    expect(tools).toContain('margin-left: auto');
    expect(tools).toContain('gap: 4px');

    const button = block('.dt-btn');
    expect(button).toContain('width: 24px');
    expect(button).toContain('height: 24px');
    expect(button).toContain('place-items: center');
    // 文字按钮遗留的内边距与字号必须去掉，否则方框会被撑成胶囊
    expect(button).not.toContain('padding: 0 8px');
    expect(button).not.toContain('font-size');

    // 重算中不再换文案（图标按钮没有文案可换），改成呼吸动画
    expect(hasSelector('.dt-btn.is-busy')).toBe(true);
  });
});

describe('工具行 · 忙碌文案与固定宽度', () => {
  it('主按钮固定 96px（宽度与文案解耦，进度文案不再把 caret 顶走）', () => {
    expect(block('.tool-split > .btn.tool-2l')).toContain('width: 96px');
  });

  it('`.tool-caret` 自己不铺底色（底色由 `.tool-split` 统一负责）', () => {
    expect(block('.tool-caret')).toContain('background: transparent');
  });

  it('`.tool-busy` 覆盖层不吃点击（否则忙碌时点不开箭头菜单）', () => {
    const busy = block('.tool-busy');
    expect(busy).toContain('pointer-events: none');
    expect(busy).toContain('position: absolute');
    // z-index 要压过 `.tool-caret` 的 1，否则文案会被箭头区盖住
    expect(busy).toContain('z-index: 2');
  });
});
