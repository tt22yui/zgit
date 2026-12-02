/**
 * 「提交飞进历史页签」的回执（`.vs-btn.is-taken`）CSS 契约（v0.3.17 · 计划第 26 条）。
 *
 * 为什么这一类断言值得写：这个类在 `useCommitStuff` 里被挂了很久，但样式表里**一条规则
 * 都没有**（`.tool-split.is-taken` 才有）—— 于是「提交落进页签」这件事零反馈，却没有任何
 * 用例会红。下面这些是补上之后**一改就坏**的结构关系：
 *
 * 1. 只用 `box-shadow` 泛光，**不许**铺 `::after` 覆盖层：`.vs-btn` 里是裸文本节点
 *    （`<svg>` + 「变更 / 历史」），定位伪元素画在内联内容之上，会把标签文字压暗；
 * 2. **不画线**：规则里不许出现 `border*` / `text-decoration*`
 *    （「按钮上不画线」是仓库硬契约，`ChangeList.tree.qa` / `dropdownTight` 有守卫）；
 * 3. **不改布局**：不许碰 width / height / padding / margin / inset，否则工具栏会抖；
 * 4. 首尾两帧等于两种静息态（未激活 = 无阴影、`.is-active` = `--shadow-tab`），
 *    动画收尾时才不会「跳」一下；
 * 5. 时长与既有 `takenSplit` 一致（320ms / `var(--ease-out)`），只用令牌；
 * 6. 泛光色是 `--accent-line`（0.55 / 0.38 / 0.38），**不是** `--accent-weak`
 *    （16% / 10%，压在按钮底色上几乎看不见 —— 见 `styles.css` 里 `--accent-prog`
 *    与 `.btn-prog` 两处既有结论）。这条有反证用例守着，别让下一个人改回去。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const raw = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8').replace(
  /\r\n/g,
  '\n',
);
const code = raw.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明（同选择器出现多次时按顺序拼接）。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    parts.push(m[1] ?? '');
  }
  return parts.join('\n');
}

/** 取一条 `@keyframes` 的正文（带花括号配平，帧里的 `{}` 不会被切断）。 */
function keyframesBody(name: string): string {
  const start = code.indexOf(`@keyframes ${name}`);
  expect(start, `找不到 @keyframes ${name}`).toBeGreaterThan(-1);
  const begin = code.indexOf('{', start);
  let depth = 0;
  for (let index = begin; index < code.length; index += 1) {
    if (code[index] === '{') {
      depth += 1;
    } else if (code[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return code.slice(begin + 1, index);
      }
    }
  }
  return '';
}

/** 一条规则里出现过的属性名（`a: b;` 形式，keyframes 之外的普通声明块）。 */
function props(body: string): string[] {
  return body
    .split(';')
    .map((part) => part.split(':')[0]?.trim() ?? '')
    .filter((name) => name !== '');
}

describe('页签落点回执 · 规则存在且只动允许的属性', () => {
  it('`.vs-btn.is-taken` 有 `animation`，时长与 takenSplit 一致（320ms / --ease-out）', () => {
    const body = decls('.vs-btn.is-taken');
    expect(body, '找不到 .vs-btn.is-taken 规则').not.toBe('');
    expect(body).toMatch(/animation:\s*vsTaken\s+320ms\s+var\(--ease-out\)/);
  });

  it('激活态单独一条 `animation-name`：首帧要带 --shadow-tab，否则收尾会跳一下', () => {
    expect(decls('.vs-btn.is-active.is-taken')).toMatch(/animation-name:\s*vsTakenOn/);
    expect(keyframesBody('vsTakenOn')).toContain('var(--shadow-tab)');
  });

  it('规则只写 animation / animation-name，不碰布局也不画线', () => {
    const taken = props(decls('.vs-btn.is-taken'));
    const active = props(decls('.vs-btn.is-active.is-taken'));
    expect(taken).toEqual(['animation']);
    expect(active).toEqual(['animation-name']);
    // 「按钮上不画线」：任何 border* / text-decoration* 都算违约
    const all = `${decls('.vs-btn.is-taken')}\n${decls('.vs-btn.is-active.is-taken')}`;
    expect(all).not.toMatch(/border/i);
    expect(all).not.toMatch(/text-decoration/i);
    expect(all).not.toMatch(/(?:^|[;{\s])(?:width|height|padding|margin|inset|top|left)\s*:/);
  });

  it('走元素自身的 box-shadow 泛光，不铺 ::after 覆盖层（裸文本会被压暗）', () => {
    expect(keyframesBody('vsTaken')).toContain('box-shadow');
    expect(keyframesBody('vsTakenOn')).toContain('box-shadow');
    expect(code).not.toContain('.vs-btn.is-taken::after');
    expect(code).not.toContain('.vs-btn::after');
  });
});

describe('页签落点回执 · 首尾帧等于静息态', () => {
  it('未激活：0% / 100% 都是零尺寸阴影，收尾回到「无阴影」', () => {
    const body = keyframesBody('vsTaken');
    const frames = [...body.matchAll(/(\d+)%\s*\{([^}]*)\}/g)];
    expect(frames.length).toBe(4);
    const first = frames[0]?.[2] ?? '';
    const last = frames[frames.length - 1]?.[2] ?? '';
    // 零尺寸的阴影画不出任何东西 → 与 `.vs-btn` 的静息（无 box-shadow）一致
    expect(first).toMatch(/box-shadow:\s*0 0 0 0 /);
    expect(last).toMatch(/box-shadow:\s*0 0 0 0 /);
  });

  it('激活态：每一帧都先铺 --shadow-tab，泛光只叠在后面', () => {
    const body = keyframesBody('vsTakenOn');
    const frames = [...body.matchAll(/(\d+)%\s*\{([^}]*)\}/g)];
    expect(frames.length).toBe(4);
    for (const frame of frames) {
      expect(frame[2]).toMatch(/box-shadow:\s*var\(--shadow-tab\)/);
    }
  });
});

describe('页签落点回执 · 皮肤只用令牌', () => {
  it('两条 keyframes 里没有字面色值 / color-mix', () => {
    const text = `${keyframesBody('vsTaken')}\n${keyframesBody('vsTakenOn')}`;
    expect(text).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(text).not.toMatch(/\brgba?\(/);
    expect(text).not.toMatch(/\bhsla?\(/);
    expect(text).not.toContain('color-mix');
    expect(text).toContain('var(--accent-line)');
  });

  /*
   * 反证：泛光**不许**用 `--accent-weak`。
   *
   * 那一档在本仓库已经被判定为「看不见」：0.16（暗色）/ 0.10（石墨、暖沙）压在按钮底色
   * 上几乎没变化 —— 见 `styles.css` 顶部 `--accent-prog` 处的注释（「用户只看到右端
   * 戳了一根蓝线，填充本身是隐形的」）与 `.btn-prog` 那条（「也不用 `--accent-weak`
   * （10% / 16%）：浓度太低，在按钮底色上几乎看不见」），当年进度填充就是为了这个
   * 专门开了 28% 的 `--accent-prog`。这里画的还是**外阴影**（散开之后更淡），
   * 用 0.10 的石墨 / 暖沙等于没亮 —— Bug 1 就只修了个类名。
   */
  it('泛光色不许回退成 --accent-weak（三套主题里两套只有 10%，等于没亮）', () => {
    for (const name of ['vsTaken', 'vsTakenOn']) {
      expect(keyframesBody(name), `${name} 里出现了 --accent-weak`).not.toContain(
        '--accent-weak',
      );
    }
    // 整段注释之外的规则文本也不许有（防止有人在 .vs-btn.is-taken 上另开一条）
    expect(decls('.vs-btn.is-taken')).not.toContain('--accent-weak');
    expect(decls('.vs-btn.is-active.is-taken')).not.toContain('--accent-weak');
  });

  it('外层扩散量收着（0.55 的浓度晕太大就读成 focus ring）', () => {
    const body = keyframesBody('vsTaken');
    // 26% 外层 14px/3px、58% 外层 9px/2px；内层 6px/1px 是「贴着按钮亮一下」的主体
    expect(body).toContain('0 0 14px 3px');
    expect(body).toContain('0 0 9px 2px');
    expect(body).toContain('0 0 6px 1px');
    expect(body).not.toContain('0 0 18px');
    expect(body).not.toContain('0 0 11px');
  });

  it('prefers-reduced-motion 下不播（与 tool-split 那几条同一处守卫）', () => {
    const rule =
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*?\.vs-btn\.is-taken[^{]*\{[^}]*\}/.exec(
        code,
      )?.[0] ?? '';
    expect(rule, 'prefers-reduced-motion 守卫里没有 .vs-btn.is-taken').not.toBe('');
    expect(rule).toContain('animation: none');
  });
});
