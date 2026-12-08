// @vitest-environment jsdom
/**
 * 账号弹窗的**计算样式**回归（2026-12 · Review 提出的 H1）。
 *
 * 为什么单独一个文件、而且非要量计算值：账号内容原来住在 `.set-pane` 里，剥离成
 * 独立弹窗后搬进了 `.modal-b`。而 `styles.css` 里有一批**为克隆弹窗写的 `.modal-b`
 * 后代规则**（`.modal-b input` / `.modal-b .err` / 原来的 `.modal-b .field*`），
 * 账号内容是它们遇到的第一个非克隆受害者。三个症状同一个根因：
 *
 * 1. `.modal-b input`（0,1,1）压过裸 `.acct-pick`（0,1,0）→ 「从系统凭据导入」面板里
 *    的勾选框被撑成 `width: 100% / height: 32px`，`.acct-row` 整排崩掉；
 * 2. `.modal-b .err { min-height: 15px }` → 恒渲染的空错误行白占 21px，
 *    「保存凭据 / 取消」被顶下一行；
 * 3. `.modal-b .field { margin-bottom: 10px }` + `:last-of-type { 2px }` → 署名那两列
 *    被塞进边距，最后一个（邮箱）还被压成 2px，一格高一格矮。
 *
 * **只断言「规则存在」是拦不住的**（`.acct-pick` 的 15px 那条一直都在，输的是层叠），
 * 所以这里把真实 `styles.css` 注入文档、构造与 `AccountSettings` 同构的 DOM，
 * 读 `getComputedStyle` 的最终值。jsdom 不做布局，但**做层叠**（选择器 + 特异性 +
 * 源码顺序），这三条回归都在层叠这一层，所以量得准。
 *
 * 代价与边界（写清楚，免得后来者以为这是像素级验收）：
 * - jsdom 没有布局引擎，`width` 只反映「算出来的声明值」，不反映 flex 挤压后的实际像素；
 * - 零长度会被序列化成 `0` 而不是 `0px`（见 {@link px}），所以比较一律走数值；
 * - 真机截图仍要看一眼（三套主题各一张），这里挡的是「层叠被写坏」这一类。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/*
 * 用 `process.cwd()` 而不是 `import.meta.url`：这个文件跑在 jsdom 环境里，
 * jsdom 下 `import.meta.url` 是 http://localhost/... 那种 URL，`fileURLToPath`
 * 会直接抛「The URL must be of scheme file」。`theme.tokens.test.ts` 同样这么取。
 */
const cssPath = resolve(process.cwd(), 'src/styles.css');
/** 统一换行符（`core.autocrlf` 检出时会变 CRLF）。 */
const css = readFileSync(cssPath, 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释再取规则：注释里会写反例（`.modal-b .field` 为什么不行），那不是样式。 */
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 零长度在 jsdom 里是 `0`，其它是 `15px` / `100%`：只取数值部分比较。 */
function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

let style: HTMLStyleElement;
let host: HTMLElement;

beforeAll(() => {
  style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
});

afterAll(() => {
  style.remove();
  host.remove();
});

/**
 * 搭一棵与 `AccountSettings` 同构的 DOM：
 * `.modal.modal-acct > .modal-b > .acct > (section.acct-sec > .acct-id > label.field)`
 * 与 `(section.acct-sec > .acct-form > label.acct-row > input.acct-pick + .err)`。
 *
 * 只放这三段 —— 别的节点与这三条回归无关，多放只会让「量的是哪一层」变模糊。
 * 用 `.acct-form` 而不是已经删掉的 `.acct-form-row`（v1.3 删掉「添加凭据」内联表单时
 * 一起删了那条只给它用的两列栅格）：`.acct-form` 是「从系统凭据导入」面板的容器，
 * 还在用，`.acct-form .err` 也还是那条空错误行的钩子。
 */
function mountAccount(): {
  pick: HTMLInputElement;
  fields: HTMLLabelElement[];
  err: HTMLDivElement;
} {
  host = document.createElement('div');
  host.innerHTML = `
    <div class="modal modal-acct">
      <div class="modal-h">账号</div>
      <div class="modal-b">
        <div class="acct">
          <section class="acct-sec">
            <div class="acct-id">
              <label class="field"><span class="field-k">姓名</span><input type="text" /></label>
              <label class="field"><span class="field-k">邮箱</span><input type="text" /></label>
            </div>
          </section>
          <section class="acct-sec">
            <div class="acct-form">
              <div class="acct-form-head"><strong>系统凭据库里的记录</strong></div>
              <label class="acct-row"><input class="acct-pick" type="checkbox" /></label>
              <div class="err"></div>
            </div>
          </section>
        </div>
      </div>
      <div class="modal-f"><button class="btn primary" type="button">完成</button></div>
    </div>
  `;
  document.body.appendChild(host);
  return {
    pick: host.querySelector('.acct-pick') as HTMLInputElement,
    fields: [...host.querySelectorAll('.acct-id .field')] as HTMLLabelElement[],
    err: host.querySelector('.acct-form .err') as HTMLDivElement,
  };
}

describe('账号弹窗 · 三层回归（勾选框 / 署名边距 / 空错误行）', () => {
  it('H1：「从系统凭据导入」的勾选框是 15×15，没被 `.modal-b input` 撑成整行', () => {
    const { pick } = mountAccount();
    const computed = getComputedStyle(pick);
    /*
     * 回归时这里是 `width: 100% / height: 32px`（`.modal-b input` 赢了层叠），
     * `.acct-row` 于是从「一行一个站点」变成一整块 32px 高的方块。
     */
    expect(computed.width).toBe('15px');
    expect(computed.height).toBe('15px');
    // 不被 flex 拉伸 / 压缩（`.acct .acct-pick { flex: none }`）
    expect(computed.flexGrow).toBe('0');
    expect(computed.flexShrink).toBe('0');
  });

  it('署名两列不吃 `.modal-b .field` 的 10px / 2px 下边距', () => {
    const { fields } = mountAccount();
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      // 回归时第一格 10px、最后一格 2px（一高一矮），现在两格都是 0
      expect(px(getComputedStyle(field).marginBottom)).toBe(0);
    }
  });

  it('空的错误行不占位（`display: none`）', () => {
    const { err } = mountAccount();
    expect(err.textContent).toBe('');
    expect(getComputedStyle(err).display).toBe('none');
  });

  it('有内容的错误行照旧显示（别为了空行把真错误也藏了）', () => {
    const { err } = mountAccount();
    err.textContent = '这个令牌无效';
    // `:empty` 不再命中：display 回到 `.modal-b .err` 的默认值（block）
    expect(getComputedStyle(err).display).not.toBe('none');
    expect(getComputedStyle(err).minHeight).toBe('15px');
  });

  it('账号弹窗的尺寸与标题留白都在（640 / 正文 66vh / 标题让开关闭键）', () => {
    mountAccount();
    const modal = document.querySelector('.modal-acct') as HTMLElement;
    const body = document.querySelector('.modal-acct > .modal-b') as HTMLElement;
    const head = document.querySelector('.modal-acct > .modal-h') as HTMLElement;
    expect(getComputedStyle(modal).width).toBe('640px');

    /*
     * max-height 这里**不能**断言字符串 `'66vh'`：jsdom 会把 vh 解析成 px
     * （默认窗口高 768 → 506.88px）。所以按比例比，不写字面量。
     */
    expect(px(getComputedStyle(body).maxHeight)).toBeCloseTo(window.innerHeight * 0.66, 0);

    /*
     * 正文的 min-height 是 `min(320px, 58vh)`：默认 768 高的窗口里 58vh = 445，
     * 取小的那一档 → 320px。这同时证明 `min()` 是被解析了的（写坏成非法值的话
     * 这里会掉回 `.modal > .modal-b` 的 0）。
     */
    expect(getComputedStyle(body).minHeight).toBe('320px');
    // 480 高窗口那一档（320 会溢出，所以按 58vh 收）只能从源码语句上确认
    expect(code).toContain('min-height: min(320px, 58vh)');

    // 48px = 24px 的 × + 12 右偏移 + 12 间距，标题永远钻不进去
    expect(px(getComputedStyle(head).paddingRight)).toBe(48);
  });
});

/**
 * `.modal-acct > .modal-b` 的 `min-height` 靠**源码顺序**赢下 `.modal > .modal-b`：
 * 两者特异性都是 (0,2,0)，谁在后面谁生效。挪到前面去就会被 `min-height: 0` 压掉
 * （症状：读凭据那一瞬间弹窗缩成一条、数据回来再弹开）。
 *
 * 这条只能在文本层断言 —— jsdom 算得出「谁生效」，但算不出「为什么生效」，
 * 而且它只覆盖当前 DOM：将来有人把整节 CSS 挪走，这条会先红。
 */
describe('CSS 源码顺序契约', () => {
  /** 取某选择器**第一次**出现在文件里的位置（-1 = 不存在）。 */
  function firstIndexOf(selector: string): number {
    const target = selector.replace(/\s+/g, '');
    let cursor = 0;
    for (const piece of code.split('}')) {
      const brace = piece.indexOf('{');
      if (brace >= 0) {
        const selectors = piece
          .slice(0, brace)
          .split(',')
          .map((one) => one.trim().replace(/\s+/g, ''));
        if (selectors.includes(target)) {
          return cursor;
        }
      }
      cursor += piece.length + 1;
    }
    return -1;
  }

  it('`.modal-acct > .modal-b` 排在 `.modal > .modal-b` 之后（否则 min-height 被压成 0）', () => {
    const shared = firstIndexOf('.modal > .modal-b');
    const account = firstIndexOf('.modal-acct > .modal-b');
    expect(shared).toBeGreaterThan(-1);
    expect(account).toBeGreaterThan(-1);
    expect(account).toBeGreaterThan(shared);
  });

  it('`.modal-acct .err:empty` 与 `.modal-clone .err:empty` 两条先例都在', () => {
    expect(code).toContain('.modal-acct .err:empty');
    expect(code).toContain('.modal-clone .err:empty');
  });

  it('`.field` / `.field-row` 不再挂在 `.modal-b` 上（作用域不外溢）', () => {
    /*
     * 这条挡的是「下次又图省事挂回 `.modal-b`」：`.modal-b .field` 一写回去，
     * 上面第二、三条用例立刻红，但那时已经不知道是谁干的 —— 这里直接点名。
     * 排除 `.modal-b > .field-row` 之类的合法后代写法：要断的是**前缀就是这个**。
     */
    expect(code).not.toMatch(/\.modal-b\s+\.field[\s,{:]/);
    expect(code).not.toMatch(/\.modal-b\s+\.field-row/);
    expect(code).toMatch(/\.modal-clone\s+\.field\s*\{/);
  });
});
