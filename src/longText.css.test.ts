/**
 * 「长名字不该溢出容器」这一族问题的回归契约（2026-12-03）。
 *
 * 起因是连着三处同形缺陷：tooltip（已单独钉在 `Tooltip.wrap`）、弹窗
 * （`ModalOverflow.wrap`），以及这次补的三处。共同点是：
 *
 * > 容器有宽度上限（定宽 / max-width），里面装的是**用户数据**（分支名、tag 名、
 * > 仓库名、分组名、git 报错原文），而名字是一整串没有空格的「不可断词」——
 * > CSS 找不到断点，字就按原宽画出去，越过容器的边框。
 *
 * 三处的处理各不相同，但理由必须是同一个：
 * - 菜单项：**省略号**（行高固定，折行会把整张菜单抖成参差）；
 * - 胶囊提示：**折行**（`anywhere`，flex 项要参与 min-content 才会真的缩）；
 * - 状态栏：**封顶 + 省略号**（它挤走的是右侧「后台更新 / 版本号」那排状态）。
 *
 * 这里只钉「规则还在、而且还是那个值」，不钉像素。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(new URL('./styles.css', import.meta.url));
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释：注释里会写「不写这条会溢出」这类反例，那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的**所有**声明块（同名规则可能有多处）。 */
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

describe('长名字 · 菜单项（检出菜单 / 右键菜单 / 切换仓库）', () => {
  const body = blocks('.menu-item .mi-main');

  it('单行 + 省略号：定宽菜单里的长分支名不许画出圆角面板', () => {
    expect(body).toContain('overflow: hidden');
    expect(body).toContain('text-overflow: ellipsis');
    expect(body).toContain('white-space: nowrap');
  });

  it('仍然吃满剩余宽度（`min-width: 0` 是缩得下去的前提，别在补省略号时弄丢）', () => {
    expect(body).toContain('flex: 1 1 auto');
    expect(body).toContain('min-width: 0');
  });
});

describe('长名字 · 胶囊提示', () => {
  const body = blocks('.toast');

  it('能折长词（`anywhere`：标题与 .sub 都是 flex 项，要参与 min-content）', () => {
    expect(body).toContain('overflow-wrap: anywhere');
  });

  it('宽度上限还在（没有上限就没有「溢出」这件事，这条一删契约就失效）', () => {
    expect(body).toContain('max-width: 520px');
  });
});

describe('长名字 · 状态栏当前分支', () => {
  const body = blocks('.statusbar .sb-item b');

  it('封顶 + 省略号：别把右侧「后台更新 / 版本号」挤出窗口', () => {
    expect(body).toMatch(/max-width:\s*\d+px/);
    expect(body).toContain('overflow: hidden');
    expect(body).toContain('text-overflow: ellipsis');
    expect(body).toContain('white-space: nowrap');
  });
});

describe('既有作用域的省略号没有被基类顺手删掉', () => {
  it('分支筛选（.menu-branch）与分组标题（.mg-name）仍是单行省略', () => {
    expect(blocks('.menu-branch .mi-main')).toContain('text-overflow: ellipsis');
    expect(blocks('.menu-grp .mg-name')).toContain('text-overflow: ellipsis');
  });
});
