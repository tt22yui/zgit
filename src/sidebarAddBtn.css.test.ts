/**
 * 侧栏分区头 `+`（`.add-btn`）的 **CSS 契约测试**（v0.3.2）。
 *
 * 这轮用户的原话是「新建分支、新建贮藏改成一直展示」——病根就一条：
 * `.side-title .add-btn` 上写着 `opacity: 0`，靠 `.side-section:hover / :focus-within`
 * 才浮出来。jsdom 不跑 CSS，所以「是不是一直看得见」在组件测试里**验不出来**，
 * 只有把源码事实钉住才挡得住回退。
 *
 * 断言只锁结果：常显（`opacity: 1` + 不再有悬停才现的规则）、禁用态有明确表达
 * （`--text-disabled` + `cursor: not-allowed`）、悬停有底色变化。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** `core.autocrlf` 检出时是 CRLF，统一换行符再匹配。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写 `opacity: 0` 解释历史，不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个**单一选择器**规则的声明体；找不到返回 null。 */
function block(selector: string): string | null {
  const at = code.indexOf(`${selector} {`);
  if (at < 0) {
    return null;
  }
  const open = code.indexOf('{', at);
  const close = code.indexOf('}', open);
  return code.slice(open + 1, close);
}

/** 某个声明体里 `prop` 的值（`width` 不会误命中 `min-width`）。 */
function declared(body: string, prop: string): string | null {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`).exec(body);
  return match === null ? null : (match[1] as string).trim();
}

describe('侧栏 `+` 常显（v0.3.2）', () => {
  it('.side-title .add-btn 的 opacity 是 1（不是靠悬停才现的 0）', () => {
    const body = block('.side-title .add-btn');
    expect(body, '找不到 .side-title .add-btn 规则').not.toBeNull();
    expect(declared(body as string, 'opacity')).toBe('1');
  });

  it('悬停才现的旧规则已经删掉（`:hover` / `:focus-within` 不再改 opacity）', () => {
    /*
     * 原来的写法是 `.side-section:hover .add-btn, .side-section:focus-within .add-btn
     * { opacity: 1 }`。只要这条还在，就说明「平时看不见」这条规则没有被真正拆掉。
     */
    expect(code).not.toMatch(/\.side-section:hover\s+\.add-btn/);
    expect(code).not.toMatch(/\.side-section:focus-within\s+\.add-btn/);
  });

  it('悬停给底色 + 提亮文字（常在的按钮必须有可点的反馈）', () => {
    const body = block('.side-title .add-btn:hover:not(:disabled)');
    expect(body).not.toBeNull();
    expect(declared(body as string, 'background')).toBe('var(--bg-hover)');
    expect(declared(body as string, 'color')).toBe('var(--text)');
  });

  it('禁用态：--text-disabled + not-allowed（不是「消失」，也不能看着能点）', () => {
    const body = block('.side-title .add-btn:disabled');
    expect(body, '找不到 .side-title .add-btn:disabled 规则').not.toBeNull();
    expect(declared(body as string, 'color')).toBe('var(--text-disabled)');
    expect(declared(body as string, 'cursor')).toBe('not-allowed');
  });

  it('悬停规则带 `:not(:disabled)`：禁用时不该亮起来', () => {
    // 少了它，禁用按钮悬停仍是 --bg-hover + 提亮文字，看着完全可用
    expect(block('.side-title .add-btn:hover')).toBeNull();
  });
});
