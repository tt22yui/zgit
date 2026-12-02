/**
 * 守「`index.html` 首帧内联脚本的 `sha256` == `tauri.conf.json` 里 `csp` 声明的 hash」。
 *
 * 为什么需要这条守卫：CSP 用 sha256（按两个 `<script>` 标签之间的**逐字节原文**、含首尾换行计算）
 * 钉死那段防闪白脚本。脚本被 CSP 拦掉不会白屏 —— 窗口照旧由 `revealWindow()` 显示，
 * 但首帧的 `data-theme` 写不进去，浅色 / 暖沙用户会首屏错色或闪一下。
 * 这种漂移在「顺手改一句注释」时极容易发生（本项目已经改过两次注释、重算过两次 hash），
 * 肉眼 review 看不出来，所以必须由测试拦。
 *
 * 顺带守住另外三件事：`csp` 不许回退成 `null`；`devCsp` 必须放行 Vite HMR 的 ws / http 源；
 * dev 端口三处（`vite.config.ts` 的 `server.port` / `tauri.conf.json` 的 `build.devUrl` /
 * `devCsp` 的 `connect-src`）必须一致 —— 端口写死在三个地方，改一处漏两处就是白屏或热更新失效。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

/** 只看这个测试关心的那几个字段，避免把整份 Tauri 配置都建模一遍。 */
interface TauriConfig {
  build: { devUrl: string };
  app: { security: { csp: string | null; devCsp?: string | null } };
}

const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
const rawConfig = readFileSync(resolve(ROOT, 'src-tauri/tauri.conf.json'), 'utf8');
const config = JSON.parse(rawConfig) as TauriConfig;
const viteConfig = readFileSync(resolve(ROOT, 'vite.config.ts'), 'utf8');

/** `csp` 的当前值（断言失败时也用它拼提示，所以单独取一次）。 */
const csp = config.app.security.csp ?? '';

/**
 * 取 `index.html` 里**第一段**内联 `<script>` 的两个标签之间的原文。
 *
 * 刻意不 `trim()`：CSP 的 hash 是浏览器对脚本原文（含首尾换行）算的，裁掉就不匹配。
 */
function firstInlineScript(source: string): string {
  const match = source.match(/<script>([\s\S]*?)<\/script>/);
  expect(match, 'index.html 里应当有一段内联 <script>（首帧主题脚本），正则没匹配到').not.toBeNull();
  return (match as RegExpMatchArray)[1] as string;
}

/** 从 `vite.config.ts` 里解析 dev server 端口 —— 测试里不写死端口，否则守卫就失效了。 */
function devServerPort(source: string): number {
  const matches = [...source.matchAll(/\bport:\s*(\d+)/g)];
  expect(
    matches.length,
    `vite.config.ts 里应当恰好有一处字面量 \`port: <数字>\`（server.port），实际匹配到 ${matches.length} 处；` +
      '若端口改成了常量 / 变量，请同步改 devServerPort() 的解析方式',
  ).toBe(1);
  return Number((matches[0] as RegExpMatchArray)[1]);
}

describe('CSP · index.html 首帧脚本的 sha256 与声明一致', () => {
  it('csp 里的 sha256 等于按脚本原文算出的值', () => {
    const raw = firstInlineScript(html);
    const hash = createHash('sha256').update(raw, 'utf8').digest('base64');
    const declared = /'sha256-([^']+)'/.exec(csp);
    const declaredText = declared === null ? '（csp 里没有任何 sha256 声明）' : `sha256-${declared[1]}`;

    const detail =
      `index.html 首帧内联脚本算出的 hash：sha256-${hash}\n` +
      `tauri.conf.json 里 csp 声明的      ：${declaredText}\n` +
      '两处必须逐字符相同：改过 index.html 那段脚本（含注释）就必须重算 hash 写回 csp。';

    expect(declared, `csp 的 script-src 里必须有一条 'sha256-…' 声明。\n${detail}`).not.toBeNull();
    expect(`sha256-${hash}`, detail).toBe(declaredText);
    // 与上一条等价，但直接盯住「csp 字符串里确实含这一项」，避免只比对了正则抽出来的片段
    expect(csp, detail).toContain(`'sha256-${hash}'`);
  });
});

describe('CSP · 生产 csp 不许回退成 null，也不许混入 dev 专用的放宽项', () => {
  it('app.security.csp 是非空字符串，且 script-src 不含 unsafe-*、整条不含 ws:', () => {
    expect(typeof config.app.security.csp, 'app.security.csp 不该是 null —— CSP 一旦回退成 null，这条守卫就整体失效').toBe(
      'string',
    );
    expect(csp.trim().length, 'app.security.csp 不该是空字符串').toBeGreaterThan(0);

    // SECURITY.md「三处实现细节」第 3 条声明了下面两点，这里把它钉住：
    // devCsp 为了 HMR / refresh 才放宽的东西，一个字都不许漏进生产 csp。
    // 注意 style-src 的 'unsafe-inline' 是内联样式的必要项，不算放宽 —— 所以只查 script-src 段。
    const scriptSrc = /(?:^|;)\s*script-src([^;]*)/.exec(csp)?.[1] ?? '';
    expect(scriptSrc.length, 'csp 里必须有 script-src 指令').toBeGreaterThan(0);
    expect(scriptSrc, '生产 script-src 不该含 unsafe-*（那是 devCsp 才有的放宽）').not.toContain('unsafe-');
    expect(csp, '生产 csp 不该含 ws:（HMR 的 WebSocket 只属于 devCsp）').not.toContain('ws:');
  });
});

describe('CSP · devCsp 放行 Vite HMR', () => {
  it('devCsp 是字符串，且同时放行 ws 与 http 的 dev server', () => {
    const devCsp = config.app.security.devCsp ?? '';
    const port = devServerPort(viteConfig);

    // 端口不写死：从 vite.config.ts 解析，改端口时这里跟着走
    expect(typeof config.app.security.devCsp, 'app.security.devCsp 应当存在（开发模式下不设它，`csp` 会拦掉 HMR 与 react-refresh 的内联 preamble）').toBe(
      'string',
    );
    expect(devCsp, `devCsp 必须放行 ws://127.0.0.1:${port}（Vite HMR 的 WebSocket）`).toContain(
      `ws://127.0.0.1:${port}`,
    );
    expect(devCsp, `devCsp 必须放行 http://127.0.0.1:${port}（dev server 自身的 http 源）`).toContain(
      `http://127.0.0.1:${port}`,
    );
  });
});

describe('CSP · dev 端口三处一致', () => {
  it('vite.config.ts 的 server.port / build.devUrl / devCsp 用的是同一个端口', () => {
    const port = devServerPort(viteConfig);
    const devUrl = config.build.devUrl;
    const devCsp = config.app.security.devCsp ?? '';
    const devUrlPort = new URL(devUrl).port;

    expect(
      devUrlPort,
      `build.devUrl（${devUrl}）的端口 ${devUrlPort} 与 vite.config.ts 的 server.port（${port}）不一致：` +
        'Tauri 会去连一个没人监听的端口，表现就是白屏',
    ).toBe(String(port));

    expect(
      devCsp,
      `devCsp 的 connect-src 必须同时放行 127.0.0.1:${port}（与 vite.config.ts / build.devUrl 一致）：` +
        '端口改了但 devCsp 没改，dev 模式下 HMR 与 IPC 会被自己拦掉',
    ).toContain(`127.0.0.1:${port}`);

    // 反向兜底：devCsp 里不许残留别的 127.0.0.1 端口（改端口时的漏改现场）
    const portsInDevCsp = [...devCsp.matchAll(/127\.0\.0\.1:(\d+)/g)].map((m) => m[1] as string);
    expect(
      [...new Set(portsInDevCsp)],
      `devCsp 里出现了与 server.port（${port}）不符的端口：${portsInDevCsp.join(', ')}`,
    ).toEqual([String(port)]);
  });
});
