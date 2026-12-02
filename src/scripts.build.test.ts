/**
 * 构建脚本的纯函数契约（M06 / M07 / M23）。
 *
 * 为什么需要这个文件：`macArchSuffix()` 与 `targetFrom()` 决定了 **mac dmg 的文件名**
 * 和 **到哪个目录找产物**。两者一旦推导错，Windows 侧的 `npm run pack` 完全不受影响
 * （它走 `win64` + `target/release` 那条分支），所以本地跑多少次都发现不了 ——
 * 只有 mac CI 跑完才炸，而 CI 的反馈周期是分钟级。这里把它们钉成毫秒级的单测。
 *
 * ## 落点变了：从 `import` 不出来改成正常 `import`
 *
 * 这两个函数原先内联在 `scripts/pack.mjs` / `scripts/tauri.mjs` 里，而那两个文件是
 * **入口脚本**（顶层就会读版本号、校验一致性、找不到产物直接 `process.exit(1)`），
 * 所以测试不能 `import` 它们 —— 一 import 就会真的去打包。
 * 现在它们被抽到 `scripts/build-util.mjs` 并 `export` 出来，本文件因此可以直接
 * `import`，不再需要「读源码 → 切函数体 → `new Function()`」那种一改排版就挂的土办法。
 */
import { describe, expect, it } from 'vitest';

// 类型来自 `scripts/build-util.d.mts`（手写声明）：`tsc` 的 `allowJs` 是关的，
// 而 `include` 只列了 `src`，所以没有那份声明时 import `.mjs` 会报 TS7016。
// 改 `build-util.mjs` 的签名要同步改声明（两边都只有三五行）。
import { macArchSuffix, targetFrom } from '../scripts/build-util.mjs';

describe('build-util.mjs · 模块形状', () => {
  it('两个导出都是可调用函数（防止 import 到空模块后所有用例静默失效）', () => {
    expect(typeof macArchSuffix).toBe('function');
    expect(typeof targetFrom).toBe('function');
  });
});

describe('macArchSuffix · dmg 文件名里的架构段', () => {
  it('三级优先级：ZGIT_MAC_ARCH > --target triple > 本机 arch', () => {
    // 1) 显式信号永远第一（出 universal 包时可以写死）
    expect(macArchSuffix('universal', 'aarch64-apple-darwin', 'x64')).toBe('universal');
    expect(macArchSuffix('x64', 'universal-apple-darwin', 'arm64')).toBe('x64');
    // 2) 其次看 triple
    expect(macArchSuffix(undefined, 'universal-apple-darwin', 'arm64')).toBe('universal');
    expect(macArchSuffix(undefined, 'aarch64-apple-darwin', 'x64')).toBe('arm64');
    expect(macArchSuffix(undefined, 'x86_64-apple-darwin', 'arm64')).toBe('x64');
    // 3) 最后回落本机 arch（改造前的老行为：本地 `npm run pack` 不许变）
    expect(macArchSuffix(undefined, '', 'arm64')).toBe('arm64');
    expect(macArchSuffix(undefined, '', 'x64')).toBe('x64');
  });

  it('空串 / 空白 / null / undefined 都当成「没给」，且永远不返回空串', () => {
    expect(macArchSuffix('', 'universal-apple-darwin', 'x64')).toBe('universal');
    expect(macArchSuffix('   ', 'universal-apple-darwin', 'x64')).toBe('universal');
    expect(macArchSuffix(undefined, null, 'x64')).toBe('x64');
    expect(macArchSuffix(undefined, undefined, 'x64')).toBe('x64');
    // 任何情况下都不许返回空串（否则产物名会变成 `zgit-v0.2.2-mac-.dmg`）
    for (const value of ['', '   ', undefined, null]) {
      expect(macArchSuffix(value, '', 'x64')).not.toBe('');
      expect(macArchSuffix(value, '', 'arm64')).not.toBe('');
    }
  });

  it('两侧空格被 trim（npm/CI 传参容易带空格）', () => {
    expect(macArchSuffix('  universal  ', '', 'x64')).toBe('universal');
    expect(macArchSuffix(undefined, '  aarch64-apple-darwin  ', 'x64')).toBe('arm64');
  });

  it('arm64 与 aarch64 两种写法等价（triple 用 aarch64，process.arch 用 arm64）', () => {
    expect(macArchSuffix(undefined, 'arm64-apple-darwin', 'x64')).toBe('arm64');
    expect(macArchSuffix(undefined, 'aarch64-apple-darwin', 'x64')).toBe('arm64');
  });

  it('不认识的 triple 不会误判成 universal / arm64（回落本机 arch）', () => {
    expect(macArchSuffix(undefined, 'x86_64-unknown-linux-gnu', 'x64')).toBe('x64');
    expect(macArchSuffix(undefined, 'aarch64-unknown-linux-gnu', 'x64')).toBe('arm64');
  });
});

describe('targetFrom · 从 argv 里取 --target', () => {
  it('三种写法都能取到', () => {
    expect(targetFrom(['build', '--target', 'universal-apple-darwin'])).toBe(
      'universal-apple-darwin'
    );
    expect(targetFrom(['build', '--target=universal-apple-darwin'])).toBe(
      'universal-apple-darwin'
    );
    expect(targetFrom(['build', '-t', 'aarch64-apple-darwin'])).toBe('aarch64-apple-darwin');
  });

  it('没有 --target 时返回空串（= 仍用 target/release，Windows 零变化）', () => {
    expect(targetFrom([])).toBe('');
    expect(targetFrom(['build'])).toBe('');
    expect(targetFrom(['build', '--debug'])).toBe('');
    expect(targetFrom(['build', '--no-bundle'])).toBe('');
  });

  it('--target 后面缺值 / 值为空 / `--target=` 都返回空串，不返回 undefined', () => {
    expect(targetFrom(['build', '--target'])).toBe('');
    expect(targetFrom(['build', '--target='])).toBe('');
    expect(targetFrom(['build', '--target', ''])).toBe('');
  });

  it('与其它 flag 混排时仍能取到（CI 真实形态）', () => {
    expect(
      targetFrom(['build', '--debug', '--target', 'x86_64-apple-darwin', '--no-bundle'])
    ).toBe('x86_64-apple-darwin');
    // 返回值一定是 string：`tauri.mjs` 直接拿它拼 `ZGIT_BUILD_TARGET` 并做 `!== ""` 判断
    for (const argv of [[], ['build'], ['build', '--target'], ['build', '--target=']]) {
      expect(typeof targetFrom(argv)).toBe('string');
    }
  });
});
