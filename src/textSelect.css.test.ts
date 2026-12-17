/**
 * 「默认不可选中文字、只有提交详情可选」的 CSS 契约（v0.1.0；v0.3.2 收窄白名单；
 * v1.4 登记对比视图的代码区）。
 *
 * 用户的原话（v0.1.0）：「只保留这一块的文本选择功能，其他地方文本都选不了」。
 * v0.3.2 再收一次：「变更文件列表整个模块都不让选中文字，能选中的只有右上方提交详情」——
 * 于是白名单从 `.detail *` 收窄成 `.d-head` / `.pv-text` / 表单控件，
 * 并给两处变更文件列表（D 区 `.chg-body`、详情面板 `.d-files`）写了显式 `none`。
 * v1.4 又补一处：**对比视图（`DiffColumns`）的代码文本**——比对窗口里复制一段旧代码 /
 * 新代码是仅次于「看」的动作，选不中等于是只能看。登记的只有文本宿主（`.code` /
 * `.hunk-txt`），行号与表头不在里面。
 *
 * jsdom 不跑 CSS，组件测试里验不出来「拖一下会不会整屏变蓝」，只能把源码事实钉住：
 * body 关掉、白名单只放行这几处、列表显式关掉、且白名单必须排在 body 之后。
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
/** v1.4：对比代码区那条白名单（`DiffColumns` 的文本宿主 + 它们的后代）。 */
const ALLOW_DIFF =
  '.sbs .sbs-row .code,\n.sbs .sbs-row .code *,\n.sbs .sbs-row .hunk-txt,\n.sbs .sbs-row .hunk-txt * {';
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

/*
 * v1.4 · 对比视图（`DiffColumns`，独立窗口 `DiffWindow` 与应用内浮层 `FloatDiff`
 * 共用同一份 DOM）的代码文本可选。
 *
 * 只放行**文本宿主** `.code` 与 `.hunk-txt`，所以这里同时反向钉住三件事：
 * 行号还是 `none`（复制的代码不该多一列数字）、表头还是 `none`（那是标签不是内容）、
 * 位置轨道 `.dm` 不被波及（它是 `.sbs` 的兄弟，靠 `closest` 影响不到，但把
 * 「没有一条 `user-select: text` 的规则提到 `.dm`」写死，能挡住以后有人把白名单
 * 扩成 `.sbs-wrap *`）。
 */
describe('文字选中 · 对比视图的代码文本（v1.4）', () => {
  it('比对代码格与 hunk 头可以选中（含 -webkit- 前缀）', () => {
    const rule = ruleAt(ALLOW_DIFF);
    expect(rule.body).toMatch(/user-select:\s*text/);
    expect(rule.body).toMatch(/-webkit-user-select:\s*text/);
  });

  it('这条白名单也排在 body 之后（顺序约定与上面那条一致）', () => {
    expect(ruleAt(ALLOW_DIFF).at).toBeGreaterThan(ruleAt('\nbody {').at);
  });

  it('行号仍然不可选（`.sbs-row .ln` 是 none）', () => {
    expect(ruleAt('\n.sbs-row .ln {').body).toMatch(/user-select:\s*none/);
  });

  it('表头「旧版本 / 新版本」仍然不可选（`.sbs-head` 是 none）', () => {
    expect(ruleAt('\n.sbs-head {').body).toMatch(/user-select:\s*none/);
  });

  it('没有把 `.sbs` / `.sbs-wrap` 整棵子树一把放开，也没有波及轨道 `.dm`', () => {
    expect(code).not.toContain('.sbs *');
    expect(code).not.toContain('.sbs-wrap *');
    // 任何提到 `.dm` 的规则都不许声明 user-select: text（`[^{}]*` 挡住跨规则误匹配）
    expect(code).not.toMatch(/\.dm[^{}]*\{[^}]*user-select:\s*text/);
  });
});
