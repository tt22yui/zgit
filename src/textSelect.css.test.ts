/**
 * 「默认不可选中文字、只有提交详情可选」的 CSS 契约（v0.1.0；v0.3.2 收窄白名单）。
 *
 * 用户的原话（v0.1.0）：「只保留这一块的文本选择功能，其他地方文本都选不了」。
 * v0.3.2 再收一次：「变更文件列表整个模块都不让选中文字，能选中的只有右上方提交详情」——
 * 于是白名单从 `.detail *` 收窄成 `.d-head` / `.pv-text` / 表单控件，
 * 并给两处变更文件列表（D 区 `.chg-body`、详情面板 `.d-files`）写了显式 `none`。
 *
 * jsdom 不跑 CSS，组件测试里验不出来「拖一下会不会整屏变蓝」，只能把源码事实钉住：
 * body 关掉、白名单只放行三处、列表显式关掉、且白名单必须排在 body 之后。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8').replace(
  /\r\n/g,
  '\n',
);
/** 剥掉注释：注释里会写「user-select: none」，那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器开头那段规则的声明体与出现位置。 */
function ruleAt(selector: string): { body: string; at: number } {
  const at = code.indexOf(selector);
  expect(at, `找不到 ${selector} 规则`).toBeGreaterThan(-1);
  const open = code.indexOf('{', at);
  const close = code.indexOf('}', open);
  return { body: code.slice(open + 1, close), at };
}

/** 白名单规则的完整选择器（三处放行 + 表单控件）。 */
const ALLOW = '.detail .d-head,\n.detail .d-head *,\n.detail .pv-text,\n.detail .pv-text *,\ninput,\ntextarea {';
/** 变更文件列表的显式关闭规则。 */
const DENY_LIST = '.chg-body,\n.chg-body *,\n.detail .d-files,\n.detail .d-files * {';

describe('文字选中：默认关闭，只放行提交详情', () => {
  it('body 默认不可选中', () => {
    const body = ruleAt('\nbody {');
    expect(body.body).toMatch(/user-select:\s*none/);
  });

  it('提交详情 / 代码预览 / 表单控件可以选中', () => {
    const rule = ruleAt(ALLOW);
    expect(rule.body).toMatch(/user-select:\s*text/);
  });

  it('白名单不再整块放行详情面板（.detail * 必须已经删掉）', () => {
    expect(code.includes('.detail,\n.detail *')).toBe(false);
    expect(code.includes('.detail *,\n')).toBe(false);
  });

  it('变更文件列表显式不可选中，且排在白名单之后', () => {
    const allow = ruleAt(ALLOW);
    const deny = ruleAt(DENY_LIST);
    expect(deny.body).toMatch(/user-select:\s*none/);
    expect(deny.body).toMatch(/-webkit-user-select:\s*none/);
    expect(deny.at).toBeGreaterThan(allow.at);
  });

  it('白名单排在 body 之后，不会被默认规则盖掉', () => {
    const body = ruleAt('\nbody {');
    expect(ruleAt(ALLOW).at).toBeGreaterThan(body.at);
  });
});
