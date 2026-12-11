/**
 * 泳道名条的 **CSS 契约测试**（v0.3.17，计划第 21 条 · 方案 B 无引线）。
 *
 * 原型 `prototype/lane-branch-name-v2.html` 定的形态里有四个数、两个令牌族和一条禁令，
 * 这四类东西一旦漂了，jsdom 是看不出来的（它没有布局，也没有颜色合成）：
 *
 * 1. **10 个令牌**：5 条泳道 × （16% 淡底 / 34% 描边）—— 名条只读它们，不在 JS 里拼 rgba；
 * 2. **三套主题同值**：这 10 个令牌必须只在 `:root` 声明一次，任何 `[data-theme]` 都不许覆盖
 *    （泳道调色板本来就与主题无关，tint/line 只是它的 alpha 变体）；
 * 3. **几何**：高 16 / 圆角 3 / 字号 11 / 最宽 210（超出按 `text-overflow` 截断，title 给全名）；
 * 4. **禁令**：`color-mix()` —— 旧 WebView2 不认（第 3 条刚从对比视图的轨道上全换掉）。
 *
 * 只读 `src/styles.css`，不需要 DOM。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 泳道调色板（与 `:root` 的 `--lane-N` 一一对应，5 条）。 */
const LANE_RGB = [
  '76, 141, 255',
  '47, 191, 135',
  '240, 160, 67',
  '183, 133, 245',
  '239, 106, 106',
] as const;

/** 取某个选择器出现的**所有**规则体（同名规则可能有多处）。 */
function ruleBodies(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g');
  const bodies: string[] = [];
  for (;;) {
    const match = matcher.exec(css);
    if (match === null) {
      return bodies;
    }
    bodies.push(match[1] as string);
  }
}

/** 取一套主题块里的令牌（按文件顺序后写覆盖先写，与浏览器同特异性规则一致）。 */
function themeTokens(theme: 'dark' | 'light' | 'warm'): Record<string, string> {
  const tokens: Record<string, string> = {};
  const needle = `[data-theme="${theme}"]`;
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (;;) {
    const match = rule.exec(css);
    if (match === null) {
      return tokens;
    }
    if (!(match[1] as string).includes(needle)) {
      continue;
    }
    for (const decl of (match[2] as string).split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) {
        continue;
      }
      const prop = decl.slice(0, at).trim();
      const value = decl.slice(at + 1).trim();
      if (prop.startsWith('--') && value !== '') {
        tokens[prop] = value;
      }
    }
  }
}

function rootTokens(): Record<string, string> {
  const tokens: Record<string, string> = {};
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (;;) {
    const match = rule.exec(css);
    if (match === null) {
      return tokens;
    }
    if ((match[1] as string).trim() !== ':root') {
      continue;
    }
    for (const decl of (match[2] as string).split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) {
        continue;
      }
      const prop = decl.slice(0, at).trim();
      const value = decl.slice(at + 1).trim();
      if (prop.startsWith('--') && value !== '') {
        tokens[prop] = value;
      }
    }
  }
}

describe('名条令牌：5 条泳道 × 两档', () => {
  it(':root 声明了 --lane-N-tint（16%）与 --lane-N-line（34%），RGB 与泳道色同源', () => {
    const tokens = rootTokens();
    LANE_RGB.forEach((rgbValue, lane) => {
      const tint = tokens[`--lane-${lane}-tint`];
      const line = tokens[`--lane-${lane}-line`];
      expect(tint, `缺少 --lane-${lane}-tint`).toBeDefined();
      expect(line, `缺少 --lane-${lane}-line`).toBeDefined();
      // 与泳道色是同一组 RGB，只是多了 alpha —— 否则名条与泳道会对不上色
      expect(tint).toContain(rgbValue);
      expect(line).toContain(rgbValue);
      expect(Number.parseFloat(/,\s*([0-9.]+)\s*\)/.exec(tint as string)?.[1] ?? '0')).toBeCloseTo(0.16, 3);
      expect(Number.parseFloat(/,\s*([0-9.]+)\s*\)/.exec(line as string)?.[1] ?? '0')).toBeCloseTo(0.34, 3);
    });
  });

  it('三套主题同值：这 10 个令牌不许在任何 [data-theme] 块里重声明', () => {
    for (const theme of ['dark', 'light', 'warm'] as const) {
      const tokens = themeTokens(theme);
      for (let lane = 0; lane < LANE_RGB.length; lane += 1) {
        for (const suffix of ['tint', 'line'] as const) {
          const key = `--lane-${lane}-${suffix}`;
          expect(tokens[key], `${theme} 不该覆盖 ${key}（泳道调色板与主题无关）`).toBeUndefined();
        }
      }
    }
  });
});

describe('名条几何：高 16 / 圆角 3 / 字号 11 / 最宽 210', () => {
  const bodies = ruleBodies('.nametag');
  const rule = bodies[0] ?? '';

  it('存在 .nametag 规则，且几何与原型逐项一致', () => {
    expect(bodies.length, '缺少 .nametag 规则').toBeGreaterThan(0);
    expect(rule).toContain('height: 16px');
    expect(rule).toContain('border-radius: 3px');
    expect(rule).toContain('font-size: var(--fs-xs)');
    expect(rule).toContain('max-width: 210px');
    // 截断三件套：不换行 + 隐藏溢出 + 省略号（title 给全名）
    expect(rule).toContain('white-space: nowrap');
    expect(rule).toContain('overflow: hidden');
    expect(rule).toContain('text-overflow: ellipsis');
    /*
     * 省略号只对**块容器里的行内内容**生效：`display: inline-flex` 的子项是 flex item，
     * 超宽会被硬裁（原型里的 `inline-flex` 是靠 JS 掐字符才截断的，我们不做 JS 截断）。
     * 这一条防的正是「换成 inline-flex 之后看着还在、其实不再出省略号」。
     */
    expect(rule).toContain('display: inline-block');
    expect(rule).not.toContain('inline-flex');
  });

  it('字号走 11px 的令牌；圆角 3px 与 chip 同一处字面量（`--r-sm` 是 4px，别串）', () => {
    const tokens = rootTokens();
    expect(tokens['--fs-xs']).toBe('11px');
    /*
     * 圆角故意不用 `--r-sm`（4px）：名条与 chip 在同一行上挨着排，两个圆角差 1px 更显眼。
     * `.ref` 自己也是 `border-radius: 3px` 的字面量 —— 这条断言把两者钉成同一个数。
     */
    expect(tokens['--r-sm']).not.toBe('3px');
    expect(ruleBodies('.ref')[0] ?? '').toContain('border-radius: 3px');
  });

  it('底色与描边只读令牌（--name-bg / --name-line），组件侧不拼颜色', () => {
    expect(rule).toContain('var(--name-bg');
    expect(rule).toContain('var(--name-line');
    // 1px 描边走 inset 阴影：不吃盒模型宽度，也不会把 16px 撑破
    expect(rule).toContain('inset 0 0 0 1px');
  });

  it('名条占位、不绝对定位；右对齐靠提交信息吃剩余宽度（v1.2.8）', () => {
    expect(rule).not.toContain('position: absolute');
    /*
     * v1.2.8：徽标（名条 / 当前 / ref chip）整体挪到行尾右对齐，名条不再「贴泳道列 2px」。
     * 那条 `margin-left: 2px` 已随位置一起删掉 —— 它留在这里只会把行尾那一簇往右顶 2px，
     * 而间距本来就由 `.m` 的 `gap: 6px` 管。这条断言防的是「谁又照着旧注释加回来」。
     */
    expect(ruleBodies('.hist-row .m .nametag')).toHaveLength(0);
    /*
     * 右对齐的机制（jsdom 没有布局，只能读源码钉住）：
     * 提交信息是 `.m` 里**唯一**吃剩余宽度的子项，其余徽标一律 `flex: none` ——
     * 少了 `flex: 1 1 auto`，徽标会缩回行首挤着排名；少了 `min-width: 0`，
     * flex 的最小内容宽会顶住，长提交信息不再出省略号（而是把徽标推出列外）。
     */
    const msg = ruleBodies('.hist-row .msg')[0] ?? '';
    expect(msg, '缺少 `.hist-row .msg` 规则').not.toBe('');
    expect(msg).toContain('flex: 1 1 auto');
    expect(msg).toContain('min-width: 0');
    expect(rule, '徽标必须 `flex: none`，否则会被一起拉扯').toContain('flex: none');
  });
});

describe('名条禁令：不许 color-mix()', () => {
  it('.nametag 规则与 10 个令牌里都没有 color-mix（旧 WebView2 不认）', () => {
    const tokens = rootTokens();
    for (const [name, value] of Object.entries(tokens)) {
      if (/^--lane-\d+-(tint|line)$/.test(name)) {
        expect(value, `${name} 不许用 color-mix`).not.toContain('color-mix');
      }
    }
    for (const body of ruleBodies('.nametag')) {
      expect(body).not.toContain('color-mix');
    }
  });
});
