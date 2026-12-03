/**
 * 弹窗里的**长名字不许顶出边框**（2026-12-03）。
 *
 * 症状：侧栏删标签时，`.modal-h` 的标题（`删除标签 <tag 名>？`）与 `.modal-b` 里的
 * `<code>` 是整串下划线、没有空格的「不可断词」，字不换行 → 名字顶到 420px 的右边框外面
 * 被裁掉半截，`.modal-b` 底下还多出一条横向滚动条。
 *
 * 为什么必须用 `anywhere` 而不是 `break-word`：`.tag-opt-t` 里的 `<code>` 是 **flex 项**，
 * `min-width` 自动值 = `min-content`；`break-word` **不参与**最小内容宽度计算，flex 项仍然
 * 撑在原宽度上、只是内容溢出。`anywhere` 参与，才真能缩到可用宽度里折行。
 *
 * 同时钉住两件**不能被顺手改掉**的事：正文还得能纵向滚（`.modal > .modal-b` 的
 * `overflow-y: auto`），圆角还得靠 `.modal` 的 `overflow: hidden` 收口。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写反例（`break-word` 为什么不够），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 取某个选择器的**所有**声明块（同一选择器在文件里可以有多处，例如 `.modal-h`）。
 *
 * 必须取全部：这条契约关心的是「有没有声明」，而新加的声明完全可以写在另一条同名规则里。
 */
function blocks(selector: string): string {
  const target = selector.replace(/\s+/g, '');
  const bodies: string[] = [];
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
      bodies.push(piece.slice(brace + 1));
    }
  }
  return bodies.join('\n');
}

describe('弹窗 · 长名字折行（2026-12-03）', () => {
  const head = blocks('.modal-h');
  const body = blocks('.modal-b');

  it('标题与正文都声明 overflow-wrap: anywhere', () => {
    expect(head).toContain('overflow-wrap: anywhere');
    expect(body).toContain('overflow-wrap: anywhere');
  });

  it('用 anywhere 而不是 break-word（flex 项的 min-content 只有 anywhere 会变小）', () => {
    expect(head).not.toContain('overflow-wrap: break-word');
    expect(body).not.toContain('overflow-wrap: break-word');
  });

  it('正文仍然纵向可滚（长内容不能被裁）', () => {
    expect(blocks('.modal > .modal-b')).toContain('overflow-y: auto');
  });

  it('圆角仍由 .modal 的 overflow: hidden 收口', () => {
    expect(blocks('.modal')).toContain('overflow: hidden');
  });

  it('勾选行标题保持 flex-wrap（名字那一截才能落到第二行）', () => {
    expect(blocks('.tag-opt-t')).toContain('flex-wrap: wrap');
  });
});
