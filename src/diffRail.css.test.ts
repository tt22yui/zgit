/**
 * 右侧差异轨道的 CSS 契约（v0.3.14）。
 *
 * jsdom 不跑 CSS，量不出「轨道到底有多宽、能不能点中」，只能把源码里那几条
 * **一改就坏交互**的事实钉住：
 *
 * 1. 通道宽度唯一来源 `--dm-w: 18px`（原型 10px → 14px → 18px 两次加宽；轨道 / 预留通道都读它）；
 * 2. `.sbs` 必须隐藏原生滚动条 —— Chromium 自绘滚动条绘制在元素之上、命中测试优先，
 *    留着它轨道就收不到 `pointerdown`（原型靠合成事件自测，所以没暴露这个坑）；
 * 3. `.sbs-wrap` 用 `padding-right: var(--dm-w)` 让出通道，内容宽度与视觉一致；
 * 4. `.dm-thumb` 必须 `pointer-events: none`，否则滑块挡住标记的点按 / 悬停；
 * 5. `.dm` 不能有 `overflow: hidden`（会把 `.is-cur` 向两侧探出的标记裁掉）；
 * 6. 当前段（z-index 4）要压过视口带（z-index 3），滚动时不会「亮条消失」。
 *
 * v0.3.17：第 7 条 —— 四个墨色档必须是三套主题各自的**显式 rgba**，
 * 不许用 `color-mix()`（旧 WebView2 不认，而自定义属性上的「两行兜底」不生效，
 * 见 `styles.css` 里 `--dm-w` 下面那段说明）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8').replace(
  /\r\n/g,
  '\n',
);
/** 剥注释：注释里会写反面教材（例如「不能用 10px」），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明（同选择器出现多次时按顺序拼接，后写的自然在后）。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let match = re.exec(code); match !== null; match = re.exec(code)) {
    parts.push(match[1] ?? '');
  }
  return parts.join('\n');
}

function has(selector: string, property: string, value: RegExp | string): boolean {
  const body = decls(selector);
  const re =
    typeof value === 'string'
      ? new RegExp(`${property}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`)
      : new RegExp(`${property}\\s*:\\s*${value.source}\\s*;`);
  return re.test(body);
}

describe('轨道宽度 · 18px 单一来源', () => {
  it('`--dm-w` 是 18px（按同类客户端截图两次加宽）', () => {
    expect(code).toMatch(/--dm-w:\s*18px;/);
  });

  it('轨道宽度读 `--dm-w`，不写字面量', () => {
    expect(has('.dm', 'width', /var\(--dm-w\)/)).toBe(true);
  });

  it('`.sbs-wrap` 的右侧通道等于轨道宽度（否则内容被轨道压住）', () => {
    expect(has('.sbs-wrap', 'padding-right', /var\(--dm-w\)/)).toBe(true);
    expect(has('.sbs-wrap', 'position', 'relative')).toBe(true);
  });
});

describe('原生滚动条 · 必须让位', () => {
  it('.sbs 隐藏原生滚动条（scrollbar-width + webkit 零宽）', () => {
    expect(has('.sbs', 'scrollbar-width', 'none')).toBe(true);
    expect(has('.sbs::-webkit-scrollbar', 'width', /0(px)?/)).toBe(true);
  });
});

describe('轨道内部 · 交互不能互相挡', () => {
  it('自绘滑块不吃指针事件（否则标记点不到、悬停不亮）', () => {
    expect(has('.dm-thumb', 'pointer-events', 'none')).toBe(true);
  });

  it('轨道本身不能 overflow: hidden（会裁掉当前段探出的标记）', () => {
    expect(decls('.dm')).not.toMatch(/overflow\s*:/);
  });

  it('标记最小高度 ≥3px（14px 宽轨道上才点得中）', () => {
    expect(has('.dm-mark', 'min-height', /3px/)).toBe(true);
  });

  it('当前段的 z-index 高于视口带（滚动时亮条不会被盖住）', () => {
    const cur = Number(/z-index\s*:\s*(\d+)/.exec(decls('.dm-mark.is-cur'))?.[1] ?? 0);
    const band = Number(/z-index\s*:\s*(\d+)/.exec(decls('.dm-band'))?.[1] ?? 0);
    expect(cur).toBeGreaterThan(band);
  });
});

describe('主题 · 颜色走令牌', () => {
  it('四个墨色档都是**显式 rgba**，一处 `color-mix()` 都不许有（v0.3.17）', () => {
    /*
     * 为什么这条是硬约束：`--dm-*` 是自定义属性，值按 token 流原样存下，
     * `color-mix()` 在任何浏览器上都能通过声明期校验 —— 「前面一行 rgba 兜底」
     * 这种写法对自定义属性**不生效**，后一行照样赢。旧 WebView2 要到取值时才算出
     * 无效值，`background` 退回初值 transparent，结果是视口带与滑块一起消失。
     * 同 `--accent-prog`（docs/下一步计划.md「不能用 color-mix()」）那条教训。
     */
    expect(code).not.toMatch(/--dm-[a-z-]+:\s*color-mix\(/);
    for (const token of ['--dm-band', '--dm-band-line', '--dm-thumb', '--dm-thumb-hover']) {
      expect(code).toMatch(new RegExp(`${token}:\\s*rgba\\(`));
    }
  });

  it('三套主题各自给这四个档位（深色 / 石墨 / 暖沙都要成立）', () => {
    for (const theme of ['dark', 'light', 'warm'] as const) {
      const body = decls(`[data-theme="${theme}"]`);
      for (const token of ['--dm-band', '--dm-band-line', '--dm-thumb', '--dm-thumb-hover']) {
        expect(body, `${theme} 缺 ${token}`).toMatch(new RegExp(`${token}:\\s*rgba\\(`));
      }
    }
  });

  it('滑块比视口带浓一档（否则压在轨道底上像「没滚动条」）', () => {
    /*
     * 直接钉三组 alpha：带 7% / 带边线 26% / 滑块 32% / 拖动中 42%。
     * 顺序不能反 —— 滑块比带子还淡时，「有没有滚动条」这件事就要靠猜了。
     * 取值理由见 `styles.css` 深色块 `--dm-thumb` 上方的注释（26% 提到 32%）。
     */
    expect(code).toMatch(/--dm-band:\s*rgba\([^)]*0\.07\)/);
    expect(code).toMatch(/--dm-band-line:\s*rgba\([^)]*0\.26\)/);
    expect(code).toMatch(/--dm-thumb:\s*rgba\([^)]*0\.32\)/);
    expect(code).toMatch(/--dm-thumb-hover:\s*rgba\([^)]*0\.42\)/);
  });

  it('标记只用 `--add` / `--del`，不引入第三种色', () => {
    const body = decls('.dm-mark');
    expect(body).toMatch(/var\(--add\)/);
    expect(body).toMatch(/var\(--del\)/);
  });
});
