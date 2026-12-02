/**
 * 首帧主题（v0.3.9，计划第 11 条 · QA 补）：**没有偏好时按系统深浅**。
 *
 * ## 为什么必须真的跑一遍那段内联脚本
 *
 * `index.html` 里那段 `<script>` 是防闪白的：它在 React 之前同步把 `data-theme`
 * 写到 `<html>` 上。改之前它写死 `var theme = 'dark'`，而 `prefs.theme` 的出厂默认
 * 同时改成了 `'auto'` —— 两处只要有一处没跟上，用户第一次启动（或清空偏好后）
 * 看到的就不是「跟随系统」，而是「系统是浅色、应用首帧却是深色」的那一下闪。
 *
 * 这类 bug 用肉眼对代码看不出来（逻辑都对，只是默认值不一致），组件测试也测不到
 * （jsdom 里根本不执行 index.html）。所以这里把那段脚本**原文抽出来执行**，
 * 用假 `matchMedia` / 假 `localStorage` 覆盖四种输入。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8').replace(/\r\n/g, '\n');

/** 抽 `<head>` 里第一个内联 `<script>`（首帧主题那段）的脚本体。 */
function firstFrameScript(): string {
  const match = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/);
  expect(match, 'index.html 里应当有一段内联 <script>（首帧主题）').not.toBeNull();
  return (match as RegExpMatchArray)[1] as string;
}

/**
 * 在受控环境里执行首帧脚本，返回它写到 `<html>` 上的 `data-theme`。
 *
 * @param prefsRaw `localStorage['zgit.prefs.v1']` 的原始文本（`null` = 没有这份偏好）
 * @param systemDark 系统是否深色
 * @param mirror `localStorage['zgit.theme']`（老版本的镜像键）
 */
function runFirstFrame(
  prefsRaw: string | null,
  systemDark: boolean,
  mirror: string | null = null,
): string {
  const store = new Map<string, string>();
  if (prefsRaw !== null) {
    store.set('zgit.prefs.v1', prefsRaw);
  }
  if (mirror !== null) {
    store.set('zgit.theme', mirror);
  }
  const dataset: Record<string, string> = {};
  const sandbox = {
    window: { matchMedia: () => ({ matches: systemDark }) },
    localStorage: { getItem: (key: string) => store.get(key) ?? null },
    document: { documentElement: { dataset } },
  };
  // eslint-disable-next-line no-new-func -- 测试要执行的正是这段内联脚本原文
  const run = new Function(
    'window',
    'localStorage',
    'document',
    firstFrameScript(),
  ) as (w: unknown, l: unknown, d: unknown) => void;
  run(sandbox.window, sandbox.localStorage, sandbox.document);
  return dataset['theme'] ?? '';
}

describe('index.html 首帧主题', () => {
  it('没有任何偏好时按系统深浅（这是本轮改的那一条：以前写死 dark）', () => {
    expect(runFirstFrame(null, true)).toBe('dark');
    expect(runFirstFrame(null, false)).toBe('light');
  });

  it('偏好是 auto 时同样跟随系统', () => {
    expect(runFirstFrame(JSON.stringify({ theme: 'auto' }), true)).toBe('dark');
    expect(runFirstFrame(JSON.stringify({ theme: 'auto' }), false)).toBe('light');
  });

  it('三套主题照旧直出（auto 不能把显式选择吃掉）', () => {
    for (const theme of ['dark', 'light', 'warm'] as const) {
      expect(runFirstFrame(JSON.stringify({ theme }), true)).toBe(theme);
      // 系统色与偏好相反时也必须听偏好的
      expect(runFirstFrame(JSON.stringify({ theme }), false)).toBe(theme);
    }
  });

  it('偏好里 theme 缺失 / 非法 → 退回系统深浅，而不是崩在那一步', () => {
    expect(runFirstFrame(JSON.stringify({ theme: 'purple' }), false)).toBe('light');
    expect(runFirstFrame('{}', true)).toBe('dark');
  });

  it('没有 prefs 但有老镜像键时仍用镜像（升级路径）', () => {
    expect(runFirstFrame(null, true, 'warm')).toBe('warm');
  });
});
