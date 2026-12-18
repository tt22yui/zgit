/**
 * 历史行底色的 CSS 契约（v0.3.7）。
 *
 * 现象：在历史列表里选中一条提交，整行**没有**选中底色，只剩最左边那根 2px 竖线；
 * 悬停也毫无反应 —— 看起来就是「选中框没了」。
 *
 * 原因：底色有两处声明，同特异性、后者赢：
 *   `.hist-row { background: var(--row-bg); }`      ← 历史列表那节（v0.3.7 把状态色搬进变量）
 *   `.hist-row { background: var(--bg); }`          ← 「历史行图层」那节，文件更靠后
 * 后一条赢，于是 `:hover` / `.is-sel` 设的 `--row-bg` 永远没人读。顺带还破了
 * 「空心泳道节点 fill 与行底色同源」：节点读 `--row-bg`（当时默认 `--bg-sub`）、
 * 行底却是 `--bg`，圆心上印出一个更亮的「芯」。
 *
 * jsdom 不跑 CSS，只能把源码事实钉住：
 * 1. 所有作用在行本身（不含子元素）的 `background` 必须且只能读 `--row-bg`；
 * 2. 三档状态的差异只写在 `--row-bg` 上（hover / 选中各一档）；
 * 3. 默认值等于列表底色 `--bg`，与真正画出来的行底一致。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8').replace(
  /\r\n/g,
  '\n',
);
/** 剥掉注释：注释里会写 `background: var(--bg)` 这种反面教材，那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
}

/** 全部规则（本文件没有嵌套块，扁平匹配够用）。 */
function allRules(): Rule[] {
  const out: Rule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    out.push({ selector: (m[1] ?? '').trim(), body: m[2] ?? '' });
  }
  return out;
}

/**
 * 选择器是否**作用在行本身**（而不是行内的某个子元素）。
 *
 * 只认 `.hist-row` + 可选的 `:hover` / `.is-sel` 这类伪类或状态类，
 * 一旦出现空格 / `>` 就是子元素规则，`background: inherit` 那些不该算进来。
 */
function targetsRowItself(selector: string): boolean {
  return /^\.hist-row((?::[a-z-]+(?:\([^)]*\))?)|(?:\.is-[a-z-]+))*$/.test(selector);
}

/** 行本身的所有 `background` 声明（`background-color` 不算：这里要求写整条）。 */
function rowBackgroundDecls(): { selector: string; value: string }[] {
  const out: { selector: string; value: string }[] = [];
  for (const rule of allRules()) {
    for (const selector of rule.selector.split(',').map((s) => s.trim())) {
      if (!targetsRowItself(selector)) {
        continue;
      }
      const re = /(?:^|[\s;])background\s*:\s*([^;]+);/g;
      for (let m = re.exec(rule.body); m !== null; m = re.exec(rule.body)) {
        out.push({ selector, value: (m[1] ?? '').trim() });
      }
    }
  }
  return out;
}

/** 某条规则的全部声明体（同选择器可能有多处，按文件顺序）。 */
function bodiesOf(selector: string): string[] {
  const hits = allRules()
    .filter((rule) => rule.selector.split(',').map((s) => s.trim()).includes(selector))
    .map((rule) => rule.body);
  expect(hits.length, `找不到 ${selector} 规则`).toBeGreaterThan(0);
  return hits;
}

describe('历史行底色', () => {
  it('行本身的 background 全部读 `--row-bg`（不许再写死任何令牌）', () => {
    const decls = rowBackgroundDecls();
    expect(decls.length).toBeGreaterThan(0);
    for (const decl of decls) {
      expect(decl.value, `${decl.selector} 的 background 写死了令牌`).toBe('var(--row-bg)');
    }
  });

  it('三种状态只改 `--row-bg`：默认 = 列表底色，hover / 选中各一档', () => {
    expect(bodiesOf('.hist-row').join('\n')).toMatch(/--row-bg:\s*var\(--bg\)\s*;/);
    expect(bodiesOf('.hist-row:hover').join('\n')).toMatch(/--row-bg:\s*var\(--bg-hover\)\s*;/);
    expect(bodiesOf('.hist-row.is-sel').join('\n')).toMatch(
      /--row-bg:\s*var\(--bg-active\)\s*;/,
    );
  });

  it('状态规则自己不再写 background（写了就会和图层规则打架）', () => {
    for (const selector of ['.hist-row:hover', '.hist-row.is-sel']) {
      expect(bodiesOf(selector).join('\n')).not.toMatch(/(?:^|[\s;])background\s*:/);
    }
  });
});

/**
 * 历史行 / 悬停的圆角（v1.2.9，原型 `prototype/hist-head-select.html` 选的 R6）。
 *
 * 做法是「行上写半径 + 每个格各自 `border-radius: inherit`」，**不是**给行套一层
 * `overflow: hidden`。后者会连带裁掉两样东西：
 *   - 泳道格里「当前位置」那枚箭头（负 x，落在行的左内边距里）；
 *   - 伸进描述列的合并曲线。
 * 三个格铺的都是不透明的 `--row-bg`，不跟着圆的话四角会各盖出一个小方块，
 * 行上的圆角等于白写 —— 所以「行」与「格」必须绑在一起改。
 */
describe('历史行圆角', () => {
  it('行上写 6px', () => {
    expect(bodiesOf('.hist-row').join('\n')).toMatch(/border-radius:\s*6px\s*;/);
  });

  it('五个格一律 `border-radius: inherit`（少一个就多一个方角）', () => {
    for (const cell of ['.g', '.m', '.time', '.author', '.hash']) {
      expect(
        bodiesOf(`.hist-row > ${cell}`).join('\n'),
        `.hist-row > ${cell} 没跟上行上的圆角`,
      ).toMatch(/border-radius:\s*inherit\s*;/);
    }
  });

  it('不许用 `overflow: hidden` 换圆角（会裁掉负 x 的箭头与穿列的曲线）', () => {
    expect(bodiesOf('.hist-row').join('\n')).not.toMatch(/(?:^|[\s;])overflow\s*:/);
  });
});

/**
 * 连续选中行融合圆角（v1.2.12）。
 *
 * 多选时每行各自 6px 圆角会在接缝处凹出四个小角，看起来是一串圆角条而不是一条
 * 连续选中块。做法是相邻选中的行把相接那一侧的角收平（上接收上角、下接收下角），
 * 五个格子靠既有的 `border-radius: inherit` 自动跟上。
 */
describe('连续选中行融合圆角', () => {
  it('与上 / 下选中邻行相接的一侧圆角收平', () => {
    const up = bodiesOf('.hist-row.is-sel.is-sel-up').join('\n');
    expect(up).toMatch(/border-top-left-radius:\s*0\s*;/);
    expect(up).toMatch(/border-top-right-radius:\s*0\s*;/);

    const down = bodiesOf('.hist-row.is-sel.is-sel-down').join('\n');
    expect(down).toMatch(/border-bottom-left-radius:\s*0\s*;/);
    expect(down).toMatch(/border-bottom-right-radius:\s*0\s*;/);
  });

  it('只收接缝侧，不把另一侧也清零（整段首尾仍是圆角）', () => {
    const up = bodiesOf('.hist-row.is-sel.is-sel-up').join('\n');
    expect(up).not.toMatch(/border-bottom-(?:left|right)-radius/);

    const down = bodiesOf('.hist-row.is-sel.is-sel-down').join('\n');
    expect(down).not.toMatch(/border-top-(?:left|right)-radius/);
  });
});
