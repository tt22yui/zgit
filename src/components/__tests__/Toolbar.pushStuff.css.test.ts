/**
 * 推送「整束塞入」的 CSS 契约（v0.3.10）。
 *
 * jsdom 量不出卡片飞得顺不顺，但下面这几条是「改一处就连带翻车」的结构关系：
 *
 * 1. `.push-stuff` 必须是 `position: fixed; inset: 0; pointer-events: none` ——
 *    卡片按视口坐标起飞，浮层一旦变成普通流元素，整组坐标就全错；
 * 2. 它的层级 150 必须**低于** tooltip（190）与弹窗（200）：推送失败时错误弹窗
 *    要压在还没收干净的卡片上面；
 * 3. 「接住了」的回执是**整颗按钮泛光**（`.tool-split::after` + `.is-taken`），
 *    `::after` 只动 `opacity` —— 主元素那条 `animation` 留给 `is-thunk` 的轻沉，
 *    两者不能抢同一个属性（同一个元素上两条 `animation` 简写只有最后一条生效）。
 *    v0.3.17（计划第 29 条）：按钮上沿那条槽口亮线已按用户要求删除；
 * 4. 卡片 / 捆只用主题令牌上色（`--bg-raise` / `--accent` / `--border`），
 *    自带色值会在三套主题里各错一次；
 * 5. 失败态与成功态各有一条：`.is-rejected` / `.is-stuffed`，而且都是**底色**
 *    不是描边 —— 按钮上不画线是仓库硬契约。
 *
 * 解析方式照抄 `Toolbar.progFill.css.test.ts`：剥注释 → 顺序扫规则。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里写 `150` / `#fff` 是在解释，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  body: string;
  media: string | null;
}

function parseRules(source: string): Rule[] {
  const rules: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      const prelude = source.slice(start, index).trim();
      if (prelude.startsWith('@')) {
        stack.push(prelude);
        start = index + 1;
        continue;
      }
      let depth = 0;
      let close = index;
      for (; close < source.length; close += 1) {
        if (source[close] === '{') {
          depth += 1;
        } else if (source[close] === '}') {
          depth -= 1;
          if (depth === 0) {
            break;
          }
        }
      }
      rules.push({
        selector: prelude,
        body: source.slice(index + 1, close),
        media: stack.length > 0 ? (stack[stack.length - 1] ?? null) : null,
      });
      start = close + 1;
      index = close;
      continue;
    }
    if (char === '}' && stack.length > 0) {
      stack.pop();
      start = index + 1;
    }
  }
  return rules;
}

const rules = parseRules(code);

function rule(selector: string): Rule {
  const found = rules.find((item) => item.selector === selector);
  if (found === undefined) {
    throw new Error(`找不到规则 ${selector}`);
  }
  return found;
}

/**
 * 取 `@keyframes <name>` 的声明体（没有返回 null）。
 *
 * 只能从原文正则取：`parseRules` 把 `@keyframes` 当成 at-rule 压栈、不产出 rule
 * （见它的 `prelude.startsWith('@')` 分支），所以拿不到 body。
 */
function keyframes(name: string): string | null {
  const match = new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(code);
  return match === null ? null : (match[1] ?? '');
}

describe('推送动效 · CSS 契约', () => {
  it('浮层：fixed 全屏、不拦鼠标、层级压在 tooltip 与弹窗之下', () => {
    const body = rule('.push-stuff').body;
    expect(body).toContain('position: fixed');
    expect(body).toContain('inset: 0');
    expect(body).toContain('pointer-events: none');

    const z = /z-index:\s*(\d+)/.exec(body)?.[1];
    expect(z).toBeDefined();
    // tooltip 190 / modal-host 200 是既有契约，动效必须更低
    expect(Number(z)).toBeLessThan(190);
  });

  it('接住回执：整颗泛光盖在按钮本体上、不吃点击、平时不可见', () => {
    // `::after` 用 `inset: 0` 铺满整颗 —— 这要求分段按钮自己是定位祖先
    expect(rule('.tool-split').body).toContain('position: relative');
    const body = rule('.tool-split::after').body;
    expect(body).toContain('inset: 0');
    expect(body).toContain('border-radius: inherit');
    expect(body).toContain('pointer-events: none');
    expect(body).toContain('opacity: 0');
    // 泛光只用令牌，不写字面色值
    expect(body).toContain('var(--accent-weak)');
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('泛光只动 opacity：不与 `is-thunk` 的 animation 抢同一个属性', () => {
    // `::after` 那条 keyframes 里不许出现 transform（那是主元素轻沉负责的）
    const taken = keyframes('takenSplit');
    expect(taken).not.toBeNull();
    expect(taken).toMatch(/opacity/);
    expect(taken).not.toMatch(/transform/);
    // 落点类只挂在 `::after` 上，.tool-split 本体不额外加 animation
    expect(rules.find((item) => item.selector === '.tool-split.is-taken')).toBeUndefined();
    expect(rule('.tool-split.is-taken::after').body).toContain('animation: takenSplit 320ms');
    // 轻沉仍然是主元素那条
    expect(rule('.tool-split.is-thunk').body).toContain('animation: psThunk');
  });

  it('卡片与捆只用主题令牌上色，不写死色值', () => {
    const card = rule('.ps-card').body;
    expect(card).toContain('var(--bg-raise)');
    expect(card).toContain('var(--accent)');
    const bundle = rule('.ps-bundle').body;
    expect(bundle).toContain('var(--bg-raise)');
    expect(bundle).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(card).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('成功 / 失败都是底色，不画描边（按钮上不画线）', () => {
    expect(rule('.tool-split.is-stuffed').body).toContain('background: var(--accent-weak)');
    expect(rule('.tool-split.is-rejected').body).toContain('background: var(--del-bg)');
    for (const selector of ['.tool-split.is-stuffed', '.tool-split.is-rejected']) {
      expect(rule(selector).body).not.toContain('border');
    }
  });

  it('三条关键帧都在：整颗泛光、按钮沉、数字弹', () => {
    for (const name of ['takenSplit', 'psThunk', 'psCountPop']) {
      expect(code).toContain(`@keyframes ${name}`);
    }
    // 槽口那条已删
    expect(code).not.toContain('@keyframes psSlotHit');
  });

  it('关掉动效时，泛光与轻沉一律停掉', () => {
    const reduced = rules.filter(
      (item) =>
        item.media === '@media (prefers-reduced-motion: reduce)' &&
        item.selector.includes('.tool-split.is-taken::after'),
    );
    expect(reduced.length).toBeGreaterThan(0);
    expect(reduced[0]?.body).toContain('animation: none');
    expect(reduced[0]?.selector).toContain('.tool-split.is-thunk');
  });

  /*
   * v0.3.17（QA P4）：工具行的忙碌钩子不许再变回死钩子。
   *
   * `Toolbar` 在拉取 / 推送忙碌时给按钮挂 `is-busy`（并同步 `aria-busy`），但那条
   * 按钮是 `.btn.tool-2l`（透明底、禁用只压 opacity），原来只有
   * `.btn.primary[disabled].is-busy` 命中 —— 挂上去没有任何规则生效。
   * 这里钉住「补的那条只改光标」：底色 / 透明度一律不许动，否则一排工具栏会被
   * 画出两颗主 CTA。
   */
  it('工具行的 `is-busy` 只有光标语义，不改底色与透明度', () => {
    const body = rule('.btn.tool-2l.is-busy').body;
    expect(body).toContain('cursor: progress');
    expect(body).not.toContain('background');
    expect(body).not.toContain('opacity');
    expect(body).not.toContain('color');
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
