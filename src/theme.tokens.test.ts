/**
 * 主题令牌的**设计契约**（2026-11-10，浅色降亮 + 新增暖沙）。
 *
 * 为什么单开这个文件：`styles.css` 里的颜色是三层引用（令牌 → 语义 → 组件），
 * 改一个 `--bg` 会连带影响十几处对比度关系，而分散在各组件测试里的断言只钉住了
 * 其中几条（引导线、分裂按钮底色）。这里把「一条主题必须满足什么」集中钉一遍：
 *
 * 1. **层级不能反**：`--bg-sub < --bg < --bg-raise`。
 *    第一版降亮草稿把 `--bg-sub` 设成接近白，侧栏（用 `--bg-sub`）反而成了全屏最亮
 *    的地方，降亮等于白做 —— 这条就是防它复发的。
 * 2. **四档文字压三种承载底都要过 AA**（4.5:1）。底色一变，最紧的往往是
 *    `--text-3` 压在 `--bg-active`（选中行）上，只测画布会漏。
 * 3. **语义色跟着底色走**：`--add` / `--del` 压各自的底色、填充按钮的白字压
 *    `--accent-fill`，都不能低于 4.5。
 *
 * 覆盖三套主题：dark / light（石墨）/ warm（暖沙）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 取出某套主题的令牌表。
 *
 * 不能用 `indexOf('[data-theme="warm"] {')` 那种精确匹配：与另一套主题共用的块
 * 写成 `[data-theme="light"], [data-theme="warm"] { … }`（tag 分组色条就是这种）。
 * 这里按「选择器里出现过这个主题名」来判断，并按文件顺序后写覆盖先写 —— 与浏览器
 * 对同特异性规则的处理一致。
 */
function themeTokens(theme: 'dark' | 'light' | 'warm'): Record<string, string> {
  const tokens: Record<string, string> = {};
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  const needle = `[data-theme="${theme}"]`;
  for (;;) {
    const match = rule.exec(css);
    if (match === null) {
      return tokens;
    }
    const selector = match[1] as string;
    if (!selector.includes(needle)) {
      continue;
    }
    const body = match[2] as string;
    for (const decl of body.split(';')) {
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

function rgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

function luminance(hex: string): number {
  const [red, green, blue] = rgb(hex).map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(a: string, b: string): number {
  const one = luminance(a);
  const two = luminance(b);
  const lighter = Math.max(one, two);
  const darker = Math.min(one, two);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * 任意 CSS 颜色（`#rrggbb` 或 `rgba(r, g, b, a)`）→ 分量。
 *
 * 令牌里既有十六进制也有半透明 rgba（`--accent-weak` / `--accent-line` 都是后者）。
 */
function parseColor(value: string): { r: number; g: number; b: number; a: number } {
  const rgba = /rgba?\(([^)]+)\)/i.exec(value);
  if (rgba !== null) {
    const parts = (rgba[1] as string).split(',').map((part) => Number.parseFloat(part.trim()));
    return {
      r: parts[0] ?? 0,
      g: parts[1] ?? 0,
      b: parts[2] ?? 0,
      a: parts[3] ?? 1,
    };
  }
  const [red, green, blue] = rgb(value);
  return { r: red * 255, g: green * 255, b: blue * 255, a: 1 };
}

/**
 * 把半透明前景**压到不透明底色上**，返回 `#rrggbb`。
 *
 * 对比度只能在不透明色上算：`--accent-weak` 这类 10%~16% 的淡底，直接拿 rgba 去算会
 * 得到一个既不是底、也不是前景的假色。芯片底 = 「淡蓝叠在行底上」，必须先合成。
 */
function over(fg: string, base: string): string {
  const top = parseColor(fg);
  const bottom = parseColor(base);
  const mix = (a: number, b: number): number => Math.round(a * top.a + b * (1 - top.a));
  const hex = (channel: number): string => channel.toString(16).padStart(2, '0');
  return `#${hex(mix(top.r, bottom.r))}${hex(mix(top.g, bottom.g))}${hex(mix(top.b, bottom.b))}`;
}

/** 取 `rgba(r, g, b, a)` 的 alpha（令牌浓度都写成显式 rgba，见 `--accent-prog` 说明）。 */
function alphaOf(value: string): number {
  const match = /rgba\([^)]*,\s*([0-9.]+)\s*\)/.exec(value);
  return match === null ? 1 : Number.parseFloat(match[1] as string);
}

/**
 * 取出 `:root` 里的令牌 —— 那批**不分主题**的值（泳道调色板、反白墨、遮罩、阴影的墨）。
 *
 * 与 `themeTokens` 分开是必须的：`themeTokens` 只扫 `[data-theme="x"]` 块，
 * 而这类令牌故意只声明一次，三套主题共享。
 */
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

/** 三套主题都必须声明的令牌（漏一个，那一套就会掉回浏览器默认色）。 */
const REQUIRED = [
  '--bg',
  '--bg-sub',
  '--bg-raise',
  '--bg-split',
  '--bg-hover',
  '--bg-active',
  '--bg-press',
  '--bg-input',
  '--hunk-bg',
  '--border',
  '--border-strong',
  '--chg-guide',
  '--text',
  '--text-2',
  '--text-3',
  '--text-disabled',
  '--accent',
  '--accent-fill',
  '--accent-text',
  '--accent-prog',
  '--rt-prog',
  '--add',
  '--add-bg',
  '--del',
  '--del-bg',
  '--warn',
  '--ring',
  '--switch-off',
  '--shadow',
  '--tag-local-bg',
] as const;

const THEMES = ['dark', 'light', 'warm'] as const;

describe('主题令牌：三套主题各自完整', () => {
  for (const theme of THEMES) {
    it(`${theme} 声明了全部 ${REQUIRED.length} 个核心令牌`, () => {
      const tokens = themeTokens(theme);
      const missing = REQUIRED.filter((token) => tokens[token] === undefined);
      expect(missing, `${theme} 缺少：${missing.join(' / ')}`).toEqual([]);
    });
  }
});

describe('两套浅色主题：面片层级不能反（sub < bg < raise）', () => {
  for (const theme of ['light', 'warm'] as const) {
    it(`${theme} 的 sub / bg / raise 由深到浅`, () => {
      const tokens = themeTokens(theme);
      const sub = luminance(tokens['--bg-sub'] as string);
      const bg = luminance(tokens['--bg'] as string);
      const raise = luminance(tokens['--bg-raise'] as string);
      // bg-sub 必须比 bg 深：它服务标题栏 / 侧栏 / 状态栏，是「墙上最远的那一层」
      expect(sub, `${theme}: --bg-sub 不能亮于 --bg`).toBeLessThan(bg);
      // raise 必须比 bg 亮：弹窗 / 菜单 / 当前标签要「浮起来」
      expect(raise, `${theme}: --bg-raise 必须亮于 --bg`).toBeGreaterThan(bg);
    });

    it(`${theme} 的 hover 比画布深、active 比 hover 深或等深`, () => {
      const tokens = themeTokens(theme);
      const bg = luminance(tokens['--bg'] as string);
      const hover = luminance(tokens['--bg-hover'] as string);
      const active = luminance(tokens['--bg-active'] as string);
      expect(hover, `${theme}: hover 行必须比画布深`).toBeLessThan(bg);
      // active 带蓝调，允许比 hover 略亮（蓝的亮度权重低），但不能亮过画布
      expect(active, `${theme}: 选中行不能亮过画布`).toBeLessThanOrEqual(bg);
    });
  }
});

/*
 * 按下态令牌 `--bg-press`（v0.3.2）。
 *
 * 它存在的唯一理由是「按下必须和 hover 拉开肉眼可辨的一档」。旧实现直接复用
 * `--border`：暗色下压 `--bg-hover` 的明度差只有 0.012，46×44 的窗口三键按下去
 * 看不出任何变化 —— 这就是用户反馈的「点了没反应」。所以这里不测绝对值，
 * 只钉两件事：
 * 1. **三套主题都得有**（漏一套，那一套的按下态会掉回 hover 色，等于没写）；
 * 2. **与 `--bg-hover` 的明度差 ≥ 0.025**。方向不钉：暗色按下是更亮的一层，
 *    浅色是更深的一层，硬写大小关系会把三套主题锁死在同一套明暗逻辑里。
 */
describe('按下态令牌 --bg-press', () => {
  const MIN_STEP = 0.025;

  for (const theme of THEMES) {
    it(`${theme} 声明了 --bg-press，且与 --bg-hover 拉开 ≥ ${MIN_STEP} 明度差`, () => {
      const tokens = themeTokens(theme);
      const press = tokens['--bg-press'];
      expect(press, `${theme} 缺少 --bg-press`).toBeDefined();
      const step = Math.abs(luminance(press as string) - luminance(tokens['--bg-hover'] as string));
      expect(step, `${theme}: 按下与 hover 只差 ${step.toFixed(3)}，读不出「按到了」`).toBeGreaterThanOrEqual(
        MIN_STEP,
      );
    });

    it(`${theme} 的正文压 --bg-press ≥ 4.5:1（按下时图标和文案要读得清）`, () => {
      const tokens = themeTokens(theme);
      const ratio = contrast(tokens['--text'] as string, tokens['--bg-press'] as string);
      expect(ratio, `${theme}: 正文压按下底只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe('两套浅色主题：文字四档 × 三种承载底都过 WCAG AA', () => {
  const SURFACES = ['--bg', '--bg-sub', '--bg-hover', '--bg-active'] as const;
  const TEXTS = ['--text', '--text-2', '--text-3'] as const;

  for (const theme of ['light', 'warm'] as const) {
    for (const text of TEXTS) {
      for (const surface of SURFACES) {
        it(`${theme}: ${text} 压 ${surface} ≥ 4.5:1`, () => {
          const tokens = themeTokens(theme);
          const ratio = contrast(tokens[text] as string, tokens[surface] as string);
          expect(ratio, `${theme} ${text} / ${surface} 只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
});

/*
 * `--text-disabled`（v0.3.1，菜单禁用条目专用）。
 *
 * 这档灰的存在理由就是「跟三级文字分得开」：菜单里不可用的条目（例如「强制更新」
 * 在没有 remote 时、危险项被禁用时）要读起来是「别点我」，而不是「能点、只是淡了点」。
 * 所以这里钉三件事：
 * 1. 三套主题都得有 —— 漏一套，那套的禁用条目会掉回继承色（≈ 正文色，比能点还亮）；
 * 2. **不能等于 `--text-3`** —— 一旦有人图省事合并回去，这条会红（这是本用例的主目的）；
 * 3. 压菜单底（`--bg-raise`）必须比 `--text-3` 更淡，且**低于** AA 4.5。
 *    低于 AA 是有意的（WCAG 1.4.3 把 disabled 控件排除在对比度要求外）：禁用项若
 *    还有 4.5 以上，它就跟正常条目分不出来，恰好是用户这次要修的那个毛病。
 */
describe('禁用态文字令牌 --text-disabled', () => {
  const MENU_SURFACE = '--bg-raise';

  for (const theme of THEMES) {
    it(`${theme} 声明了 --text-disabled，且不等于 --text-3（不许合并回三级文字）`, () => {
      const tokens = themeTokens(theme);
      const disabled = tokens['--text-disabled'];
      expect(disabled, `${theme} 缺少 --text-disabled`).toBeDefined();
      expect(disabled, `${theme} 的 --text-disabled 与 --text-3 撞值了`).not.toBe(tokens['--text-3']);
    });

    it(`${theme} 的 --text-disabled 比 --text-3 更淡（压菜单底 --bg-raise）`, () => {
      const tokens = themeTokens(theme);
      const disabled = contrast(tokens['--text-disabled'] as string, tokens[MENU_SURFACE] as string);
      const tertiary = contrast(tokens['--text-3'] as string, tokens[MENU_SURFACE] as string);
      expect(
        disabled,
        `${theme}: 禁用灰 ${disabled.toFixed(2)}:1 并不比三级文字 ${tertiary.toFixed(2)}:1 淡`,
      ).toBeLessThan(tertiary);
      // 低于 AA 是设计意图：它必须「一眼看出不能点」，而不是「还是能读的正文字」
      expect(disabled, `${theme}: 禁用灰不该过 4.5:1，否则读起来像可用`).toBeLessThan(4.5);
    });
  }
});

/*
 * 进度填充令牌 `--accent-prog`（v0.2.7，进度铺满整颗分段按钮那轮）。
 *
 * 它存在是因为 `--accent-weak`（10% / 16%）压在按钮底色上几乎看不见 ——
 * 用户的实际反馈是「只看到右端戳了一根蓝线」，填充本身是隐形的。
 * 这里钉三件事，防的都是同一类翻车：
 * 1. **三套主题都得有** —— 漏一套，那套的进度条会掉回 `background: none`，
 *    填充整层消失，只剩一条前沿亮线（正是这次要修的观感）；
 * 2. **三值互不相同** —— 三套主题的 `--accent` 基色不同（亮蓝 / 深蓝 / 靛蓝），
 *    复制粘贴同一个值会让某一套的填充和前沿线明显不同族；
 * 3. **不等于 `--accent-weak`** —— 一旦有人图省事合并回去，浓度又回到隐形档。
 */
describe('进度填充令牌 --accent-prog', () => {
  for (const theme of THEMES) {
    it(`${theme} 声明了 --accent-prog，且不等于 --accent-weak`, () => {
      const tokens = themeTokens(theme);
      const prog = tokens['--accent-prog'];
      expect(prog, `${theme} 缺少 --accent-prog（进度填充会整层消失）`).toBeDefined();
      expect(prog, `${theme} 的 --accent-prog 与 --accent-weak 撞值了`).not.toBe(
        tokens['--accent-weak'],
      );
    });
  }

  it('三套主题的 --accent-prog 互不相同（各跟各的 --accent 基色）', () => {
    const values = THEMES.map((theme) => themeTokens(theme)['--accent-prog']);
    expect(new Set(values).size, `三套主题的 --accent-prog 出现了重复值：${values.join(' / ')}`).toBe(
      3,
    );
  });
});

/*
 * 标签载入填充 `--rt-prog`（v0.3.3，标签用整块填充替代转圈那轮）。
 *
 * 为什么不复用 `--accent-prog`：两者铺的载体不同 —— 28–40px 的按钮上 28% 还只是
 * 一层底色，26px 的标签上同样的浓度会和「选中态」（`--bg-raise` + 描边 + 字重 600）
 * 抢语义。一旦有人图省事合并成一个值，标签就又变成「看起来被选中」。
 */
describe('标签载入填充令牌 --rt-prog', () => {
  for (const theme of THEMES) {
    it(`${theme} 声明了 --rt-prog，且比 --accent-prog 更淡`, () => {
      const tokens = themeTokens(theme);
      const veil = tokens['--rt-prog'];
      expect(veil, `${theme} 缺少 --rt-prog（填充层会整层消失，只剩一条前沿线）`).toBeDefined();
      expect(
        alphaOf(veil as string),
        `${theme} 的 --rt-prog 不比 --accent-prog 淡，标签上会和选中态抢语义`,
      ).toBeLessThan(alphaOf(tokens['--accent-prog'] as string));
    });
  }
});

describe('两套浅色主题：语义色', () => {  for (const theme of ['light', 'warm'] as const) {
    it(`${theme} 的 add / del 压各自底色与画布都 ≥ 4.5:1`, () => {
      const t = themeTokens(theme);
      expect(contrast(t['--add'] as string, t['--add-bg'] as string)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--del'] as string, t['--del-bg'] as string)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--add'] as string, t['--bg'] as string)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--del'] as string, t['--bg'] as string)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme} 的填充按钮：白字压 accent-fill ≥ 4.5:1`, () => {
      const t = themeTokens(theme);
      expect(contrast(t['--accent-text'] as string, t['--accent-fill'] as string)).toBeGreaterThanOrEqual(4.5);
    });
  }
});

/* ==========================================================================
   未推送区间的泳道浓度（v0.3.6）：从「整行换底」改成「压线的透明度」之后，
   这条契约替代了原来的 `--hist-unpushed` 对比度断言。
   ========================================================================== */
describe('未推送区间的泳道浓度', () => {
  it(':root 声明了 --lane-un-op，且落在「看得见但不抢戏」的区间', () => {
    const tokens = rootTokens();
    const raw = tokens['--lane-un-op'];
    expect(raw, '必须声明 --lane-un-op（三套主题共用一处分值）').toBeDefined();
    const value = Number.parseFloat(raw as string);
    expect(Number.isFinite(value), `--lane-un-op 必须是数字，实际是 ${String(raw)}`).toBe(true);
    /*
     * 下限 0.2：再低就与画布融成一体，读者会以为线断了 —— 那不是「淡」，是「没有」。
     * 上限 0.6：再高就和已推送分不出来，分界处的跳变消失，等于白做。
     */
    expect(value).toBeGreaterThanOrEqual(0.2);
    expect(value).toBeLessThanOrEqual(0.6);
  });

  it('行底不再承载「未推送」：列表里不许再出现整行换底的规则', () => {
    /* 旧实现给 `.hist-row.is-unpushed` 铺了一层 `--bg-raise` / `--hist-unpushed`。
       留着的话它会和新方案叠在一起 —— 又是一行两种底色，又要把 `:not(.is-sel)` 打补丁加回来。 */
    expect(css).not.toContain('--hist-unpushed');
    expect(css).not.toMatch(/\.hist-row\.is-unpushed[^{]*\{[^}]*background/);
  });
});

/* ==========================================================================
   「当前位置」与「上方退后」（v0.3.17，计划第 20 条 · 原型 head-reset-anim）
   —— 这一组钉的是**验收口径**，不是某个具体色号：
   条子够不够粗、实心徽标在每种主题下是否过 AA、三档淡化是否真的分得开。
   ========================================================================== */
describe('当前位置的竖条与实心徽标', () => {
  it(':root 声明了 --bar-w，且不细于 3px（2px 那一版「看着还是不明显」）', () => {
    const tokens = rootTokens();
    const raw = tokens['--bar-w'];
    expect(raw, '必须声明 --bar-w（历史行左缘那条位置条）').toBeDefined();
    const value = Number.parseFloat(raw as string);
    expect(Number.isFinite(value), `--bar-w 必须是数字，实际是 ${String(raw)}`).toBe(true);
    // 下限 3：2px 是这次要修掉的那一版（原型 data-bar 里 2 已被否掉）
    expect(value).toBeGreaterThanOrEqual(3);
    // 上限 4：再粗就比行首的状态徽标还抢眼，列表会变成一堵墙
    expect(value).toBeLessThanOrEqual(4);
  });

  it('位置条与「当前」徽标都真的用上了这两个令牌', () => {
    // 条子走 --bar-w（不许再写 2px 字面量）；徽标走实心底 --accent-fill + 反白字
    const bar = /\.hist-row\.is-head::before\s*\{[^}]*\}/.exec(css);
    expect(bar, '缺少 .hist-row.is-head::before 规则').not.toBeNull();
    expect(bar?.[0]).toContain('var(--bar-w)');
    expect(bar?.[0]).not.toContain('width: 2px');

    const badge = /\.ref\.cur\s*\{[^}]*\}/.exec(css);
    expect(badge, '缺少 .ref.cur 规则').not.toBeNull();
    expect(badge?.[0]).toContain('var(--accent-fill)');
    expect(badge?.[0]).toContain('var(--ink-inverse)');
    // 旧版是透明底 + 描边（4.0:1，低于 AA）—— 这条防它被改回去
    expect(badge?.[0]).not.toContain('background: transparent');
  });

  it.each(['dark', 'light', 'warm'] as const)(
    '%s 的「当前」徽标：反白字压实心底 ≥ 4.5:1（三套主题逐个算）',
    (theme) => {
      /* `--ink-inverse` 在 `:root` 里（三套主题共用），`--accent-fill` 按主题走 → 先合并再算 */
      const t = { ...rootTokens(), ...themeTokens(theme) };
      expect(contrast(t['--ink-inverse'] as string, t['--accent-fill'] as string)).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe('「上方退后」的三档淡化', () => {
  it('已丢弃比未推送更淡：--lane-orphan-op < --lane-un-op', () => {
    const tokens = rootTokens();
    const un = Number.parseFloat(tokens['--lane-un-op'] as string);
    const orphan = Number.parseFloat(tokens['--lane-orphan-op'] as string);
    expect(Number.isFinite(orphan), '--lane-orphan-op 必须是数字').toBe(true);
    /*
     * 三档必须按「还在路上 > 这条路不是当前的 / 还没推 > 哪个 ref 都不认」递减，
     * 否则三档里有两档读起来一样，「退后」就白做了。
     */
    expect(orphan).toBeLessThan(un);
  });

  it('「不在当前链上」复用未推送那一档浓度，且不动行底', () => {
    // 消息降一档（--text-2，压选中行的 --bg-active 仍过 6.6:1）
    const rule = /\.hist-row\.is-off \.msg\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .hist-row.is-off .msg 规则').not.toBeNull();
    expect(rule?.[0]).toContain('var(--text-2)');
    // 与「已丢弃」是两档：不许把它并进 .is-orphaned 里
    expect(css).toMatch(/\.hist-row\.is-off \.msg/);
    expect(css).toMatch(/\.hist-row\.is-orphaned \.msg/);
    // 不许给整行 opacity（会把泳道节点的「洞」也弄透，露出底下穿过去的线）
    expect(css).not.toMatch(/\.hist-row\.is-off\s*\{[^}]*opacity/);
  });
});

describe('落点动画的三条 keyframes（v0.3.17）', () => {
  it('位置条生长 / 徽标弹出 / 落点脉冲三条都在，且时长与原型一致', () => {
    expect(css).toMatch(/@keyframes barGrow\s*\{/);
    expect(css).toMatch(/@keyframes chipPop\s*\{/);
    expect(css).toMatch(/@keyframes landRing\s*\{/);
    // 200ms / 170ms / 430ms×2 —— 原型里的三个数，改之前先看 head-reset-anim.html
    expect(css, '位置条生长 200ms').toContain('barGrow 200ms');
    expect(css, '徽标弹出 170ms').toContain('chipPop 170ms');
    expect(css, '落点脉冲 430ms × 2').toContain('landRing 430ms ease-out 2');
  });

  it('`prefers-reduced-motion` 下全部跳过：全局「压成 0.01ms」那条规则仍在', () => {
    /*
     * 不为这三条动画单独写 reduced-motion 块：文件末尾已经有一条全局规则把
     * animation / transition 的时长与延迟都压到 0（`both` 的填充让它停在终态）。
     * 这条用例守的是那条规则本身 —— 它一旦被删，本条会红。
     */
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css, '全局 reduced-motion 把动画时长压到 0').toContain('animation-duration: 0.01ms !important');
    expect(css, '也压掉过渡延迟（错开）').toContain('transition-delay: 0ms !important');
  });
});

/* ==========================================================================
   分支 chip 与「当前位置」的分工（v0.3.17）
   —— 位置用实心（`.ref.cur`），身份用弱底（`.ref.head`）。两者曾经同色同形。
   ========================================================================== */
describe('当前分支 chip（.ref.head）降为弱底', () => {
  it('规则用 --accent-weak 底 + --text 字，不再用实心底与反白字', () => {
    const rule = /\.ref\.head\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .ref.head 规则').not.toBeNull();
    expect(rule?.[0]).toContain('var(--accent-weak)');
    expect(rule?.[0]).toContain('color: var(--text)');
    // 反白字是压深色填充的，弱底上会直接消失 —— 这条防它被改回去
    expect(rule?.[0]).not.toContain('var(--ink-inverse)');
    expect(rule?.[0]).not.toContain('var(--accent-fill)');
  });

  it.each(['dark', 'light', 'warm'] as const)(
    '%s：--text 压「弱底叠行底」在画布与选中行上都 ≥ 4.5:1',
    (theme) => {
      const t = { ...rootTokens(), ...themeTokens(theme) };
      for (const base of ['--bg', '--bg-active']) {
        const chip = over(t['--accent-weak'] as string, t[base] as string);
        const ratio = contrast(t['--text'] as string, chip);
        expect(ratio, `${theme} 的 ${base} 上只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});

/* ==========================================================================
   忙碌 / 禁用态的可读性（v0.3.17 · 计划第 29 条 + 本轮收口）
   —— 原来主按钮靠整颗 `opacity: .55` 表达禁用，白字跟着一起压暗，
      实测只有 2.6~3.1:1；而「提交中… / 推送中」正是最需要看清的那几秒。
      第 29 条改成实色白字，但那只对**忙碌**正确：空闲禁用（暂存区为空 /
      输入为空）涂成纯蓝会看着像可点 —— 现在由 `.is-busy` 分流。
   ========================================================================== */
describe('忙碌 / 禁用态的可读性', () => {
  it('忙碌态（`.is-busy`）保留实色底 + 反白字，且不用整体 opacity', () => {
    const rule = /\.btn\.primary\[disabled\]\.is-busy\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .btn.primary[disabled].is-busy 规则').not.toBeNull();
    expect(rule?.[0]).toContain('background: var(--accent-fill)');
    expect(rule?.[0]).toContain('color: var(--accent-text)');
    // 关键：只要出现 <1 的 opacity，白字就会被一起压暗（这条防它被改回去）
    expect(rule?.[0] ?? '').not.toMatch(/opacity:\s*0?\.\d/);
  });

  it('空闲禁用退回中性面片：不走实心蓝，也不用整体 opacity 表达禁用', () => {
    const rule = /\.btn\.primary\[disabled\]\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .btn.primary[disabled] 规则').not.toBeNull();
    const body = rule?.[0] ?? '';
    // 中性：面片 + 描边，而不是 CTA 的实心蓝（否则和「能点」分不出来）
    expect(body).toContain('background: var(--bg-hover)');
    expect(body).toContain('border-color: var(--border)');
    expect(body, '空闲禁用不该再用 --accent-fill 铺底').not.toContain('var(--accent-fill)');
    // 禁用不许整颗变透明：它会把同一颗按钮里的白字、图标一起压暗
    expect(body).toMatch(/opacity:\s*1\s*;/);
    expect(body).toContain('cursor: not-allowed');
  });

  it.each(['dark', 'light', 'warm'] as const)(
    '%s：忙碌态的主按钮文字（反白压实心蓝）≥ 4.5:1',
    (theme) => {
      const t = { ...rootTokens(), ...themeTokens(theme) };
      const ratio = contrast(t['--accent-text'] as string, t['--accent-fill'] as string);
      expect(ratio, `${theme} 只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(['dark', 'light', 'warm'] as const)(
    '%s：空闲禁用的主按钮文字压中性面片 ≥ 3:1（读得清，但不是「能点」）',
    (theme) => {
      const t = { ...rootTokens(), ...themeTokens(theme) };
      /*
       * 用的是 `--text-3` 而不是 `--text-disabled`：后者**故意**压在 AA 以下
       * （2.57~3.31:1），三套主题都够不到 3:1。禁用语义由中性面片 + 描边 +
       * `not-allowed` 承担，文字只需还能读（WCAG 也不要求禁用控件过 AA）。
       */
      const ratio = contrast(t['--text-3'] as string, t['--bg-hover'] as string);
      expect(ratio, `${theme} 只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(['dark', 'light', 'warm'] as const)(
    '%s：分段按钮上的忙碌文案（--text 压「进度层叠 --bg-split」）≥ 4.5:1',
    (theme) => {
      const t = { ...rootTokens(), ...themeTokens(theme) };
      // `.tool-busy` 的字压在 `.btn-prog-fill`（--accent-prog，28%）之上，再叠按钮底色
      const fill = over(t['--accent-prog'] as string, t['--bg-split'] as string);
      const ratio = contrast(t['--text'] as string, fill);
      expect(ratio, `${theme} 只有 ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('忙碌文案让开图标与 caret（左右各留一段，否则「↑写入对象 65%⌄」会压住两头）', () => {
    const rule = /\.tool-busy\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .tool-busy 规则').not.toBeNull();
    expect(rule?.[0]).toContain('padding: 0 34px 0 30px');
  });
});
