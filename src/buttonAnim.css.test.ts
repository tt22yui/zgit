/**
 * 工具行四键「点击动画」的 **CSS 契约测试**（v0.3.2）。
 *
 * vitest 看不见动画（jsdom 不跑 CSS），但下面这几件事是纯文本约束，读源文件最可靠：
 * 1. 三个 keyframes 各只有一份（撞名会让后定义的静默覆盖先定义的，且没人会发现）；
 * 2. 三档 `data-fx` 都真的挂在选择器上 —— 少一档，那颗按钮点了还是没反应；
 * 3. `--dur-turn` 三套主题无关、只声明一次（它是时长，不进主题块）；
 * 4. 刷新那条必须带 `:not(.spin)`：忙碌时 `.spin`（0,1,0）会被本规则（0,3,1）顶掉，
 *    转一圈后停住 → 用户以为刷新卡死；
 * 5. reduced-motion **不许写 `animation: none`** —— 项目既有做法是压缩时长收尾
 *    （见 `switchAnim.css.test.ts` 的同名理由：`none` 会让状态卡在中途不推进）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('styles.css · 工具行四键点击动画契约', () => {
  it('三个 keyframes 各定义一次，且名字带 btn 前缀（不与既有动画撞名）', () => {
    for (const name of ['btnPressSpring', 'btnTurnOnce', 'btnNudgeDown']) {
      const hits = count(code, `@keyframes ${name}`);
      expect(hits, `${name} 定义了 ${hits} 次`).toBe(1);
    }
  });

  it('三档 data-fx 都挂在选择器上（缺一档 = 那颗按钮点了没反应）', () => {
    // pop 走通用规则，另外两档各自一条
    expect(code).toContain('.btn.is-anim svg:not(.spin)');
    expect(code).toContain('.btn.is-anim[data-fx="turn"]');
    expect(code).toContain('.btn.is-anim[data-fx="nudge"]');
  });

  it('转一圈用 --dur-turn，且该令牌只在 :root 声明一次', () => {
    const turn = /\.btn\.is-anim\[data-fx="turn"\][^{]*\{[^}]*animation:\s*btnTurnOnce\s+var\(--dur-turn\)/.test(code);
    expect(turn, '刷新那条必须用 --dur-turn，不能写字面量').toBe(true);
    expect(count(code, '--dur-turn:'), '--dur-turn 只该声明一次（时长不分主题）').toBe(1);
  });

  it('刷新那条带 :not(.spin) 守卫，忙碌态不会被一圈动画顶掉', () => {
    const rule = /\.btn\.is-anim\[data-fx="turn"\][^{]*\{[^}]*\}/.exec(code)?.[0] ?? '';
    expect(rule).toContain(':not(.spin)');
    // 通用弹簧那条同样要守卫，否则它在忙碌时会以 0,3,1 顶掉 .spin 的 0,1,0
    const generic = /\.btn\.is-anim svg[^{]*\{[^}]*\}/.exec(code)?.[0] ?? '';
    expect(generic).toContain(':not(.spin)');
  });

  it('reduced-motion 靠压缩时长收尾，本段没有 animation: none', () => {
    // 只查本段：文件别处（`.btn-prog-indet`）确实有 `animation: none`，那是另一件事
    const start = code.indexOf('@keyframes btnPressSpring');
    const end = code.indexOf('.btn.is-anim[data-fx="nudge"]', start);
    const section = code.slice(start, end === -1 ? start + 2000 : end + 300);
    expect(section.length, '找不到点击动画那一段').toBeGreaterThan(200);
    expect(section).not.toContain('animation: none');
    expect(code).toContain('animation-duration: 0.01ms !important');
  });
});
