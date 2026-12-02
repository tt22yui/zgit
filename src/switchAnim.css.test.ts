/**
 * v0.1.8 分支切换动画的 **CSS 契约测试**（QA 终轮）。
 *
 * 动画能不能播，vitest 看不见（jsdom 不跑 CSS）。但「两个数值必须相等」「归零必须待在
 * `@media` 里面」这类事情是纯文本约束，读源文件比对最可靠 —— 也正好能挡住
 * 「以后只改一处数值」「顺手把 `animation: none` 加回来」这两类回退。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
const css = readFileSync(cssPath, 'utf8');

/**
 * v0.1.8 这一段：从它自己的 banner 到**下一条 banner**（v0.1.9）。
 *
 * 原来是 `css.slice(start)` 直接切到文件尾 —— 那句「后面没别的段落」在 v0.3.4 起不成立了：
 * 启动层在自己的 reduced-motion 块里用 `animation: none`（它没有「推进状态」的问题，
 * 是一次性入场动画），直接切尾会把别人的段落算进本段的契约里。
 * 这里按 banner 收口，断言一条没少。
 */
const start = css.indexOf('v0.1.8 · 分支切换动画');
const nextBanner = css.indexOf('/* ==========================================================================', start + 1);
const section = nextBanner === -1 ? css.slice(start) : css.slice(start, nextBanner);

/** 取某个规则块的选择器 + 声明体（只取第一处）。 */
function ruleOf(source: string, selector: string): string {
  const index = source.indexOf(selector);
  expect(index, `找不到规则：${selector}`).toBeGreaterThan(-1);
  const open = source.indexOf('{', index);
  const close = source.indexOf('}', open);
  return source.slice(open + 1, close);
}

/** 提取 `@media (prefers-reduced-motion: reduce)` 块的**内部**文本（大括号配对）。 */
function reducedMotionBlocks(source: string): string[] {
  const blocks: string[] = [];
  const marker = '@media (prefers-reduced-motion: reduce)';
  let from = 0;
  for (;;) {
    const at = source.indexOf(marker, from);
    if (at === -1) {
      return blocks;
    }
    const open = source.indexOf('{', at);
    let depth = 0;
    let index = open;
    for (; index < source.length; index += 1) {
      if (source[index] === '{') {
        depth += 1;
      } else if (source[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    blocks.push(source.slice(open + 1, index));
    from = index + 1;
  }
}

describe('styles.css · 分支切换动画契约', () => {
  it('入场动画起点与压暗值同值（0.55），改一处必须改两处', () => {
    const dim = ruleOf(section, '.panel-body.is-switching .hist-rows');
    const dimValue = /opacity:\s*([\d.]+)/.exec(dim)?.[1];
    const enter = ruleOf(section, '@keyframes histSwitchIn');
    const fromValue = /from\s*\{[^}]*opacity:\s*([\d.]+)/.exec(enter)?.[1];

    expect(dimValue).toBeDefined();
    expect(fromValue).toBeDefined();
    expect(Number(fromValue)).toBe(Number(dimValue));
    // 起点不能是 0：压暗节点会被 key 换掉，从 0 起步等于硬闪一帧空白
    expect(Number(fromValue)).toBeGreaterThan(0);
  });

  it('压暗归零只在 reduced-motion 里，正常模式仍是 0.55', () => {
    const mediaText = reducedMotionBlocks(css).join('\n');
    // 归零必须在 @media 内部
    expect(mediaText).toContain('.panel-body.is-switching .hist-rows { opacity: 1; }');

    // @media 外部（把两个 media 块挖掉后）不能再出现 opacity: 1 的压暗覆盖
    let outside = css;
    for (const block of reducedMotionBlocks(css)) {
      outside = outside.replace(block, '');
    }
    expect(outside).not.toContain('.panel-body.is-switching .hist-rows { opacity: 1; }');
    expect(ruleOf(section, '.panel-body.is-switching .hist-rows')).toContain('opacity: 0.55');
  });

  it('reduced-motion 靠压缩时长收尾，没有 animation: none（否则状态卡住不推进）', () => {
    // 注释里出现了 `animation: none` 这个词（说明为什么不能用它），比对前先剥掉注释
    const code = section.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toContain('animation: none');
    const mediaText = reducedMotionBlocks(code).join('\n');
    expect(mediaText).toContain('animation-duration: 0.01ms !important');
    expect(mediaText).toContain('transition-duration: 0.01ms !important');
    // 压暗的 120ms delay 必须一起归零，否则灰会拖到新内容上
    expect(mediaText).toContain('transition-delay: 0s !important');
  });

  it('侧栏弹出挂在 is-switch-pop 上，没有回到「is-current 挂载即播」', () => {
    expect(section).toContain('.branch-row.is-switch-pop .b-ico svg');
    expect(section).not.toContain('.branch-row.is-current .b-ico svg');
  });

  it('keyframes 不撞名，且高亮过渡写在 .branch-row 基类上', () => {
    for (const name of ['histSwitchIn', 'branchCheckPop']) {
      const hits = css.split(`@keyframes ${name}`).length - 1;
      expect(hits, `${name} 重复定义`).toBe(1);
    }
    // P3-4：过渡必须在基类，否则切分支时高亮淡入有过渡、淡出瞬变
    const base = ruleOf(css, '.branch-row {');
    expect(base).toContain('transition:');
    expect(base).toContain('background');
  });
});
