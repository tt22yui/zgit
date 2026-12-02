/**
 * 构建脚本里的两个**平台无关纯函数**（M06 / M07 / M11）。
 *
 * ## 为什么单独成一个文件
 *
 * `pack.mjs` / `tauri.mjs` 是**入口脚本**：顶层就会跑（读版本号、校验一致性、找不到产物
 * 直接 `process.exit(1)`），所以测试**不能** `import` 它们 —— 一 import 就会真的去打包。
 * 把这两个纯函数抽到这里之后，单测可以正常 `import`，不必再用「读源码 → 切函数体 →
 * `new Function()`」那种一改排版就挂的土办法。
 *
 * 约束：本文件必须**无副作用、不依赖任何 node 内置模块**（只做字符串 / 数组处理），
 * 这样它在浏览器侧、tsc、vitest 里都能被安全加载。
 */

/**
 * macOS 产物的架构段（`arm64` / `x64` / `universal`），三级回落、先到先得：
 *
 * 1. `ZGIT_MAC_ARCH` —— 显式信号（出 universal 包时可以写死）；
 * 2. 从 `--target <triple>` 推断（`universal-apple-darwin` → `universal`）——
 *    CI 走这条，所以只要那一条命令写对，产物目录与文件名就不会打架；
 * 3. 本机 `process.arch` —— **改造前的老行为**，本地 `npm run pack` 与以前完全一致。
 *
 * 为什么需要 `universal` 这个值：Intel Mac 装不了 arm64 的 dmg，反之亦然。
 * CI 的 `macos-latest` 是 Apple Silicon，不显式要 universal 的话永远只出 arm64。
 *
 * @param {string | null | undefined} explicit `ZGIT_MAC_ARCH` 的值（未设 / 空串 = 没给）
 * @param {string | null | undefined} triple `--target` 的值（未带 `--target` 时为空串）
 * @param {string} hostArch `process.arch` 的值（`arm64` / `x64` / …）
 * @returns {string} 架构段，**永远非空**（否则产物名会变成 `zgit-v…-mac-.dmg`）
 */
export function macArchSuffix(explicit, triple, hostArch) {
  const signal = (explicit ?? "").trim();
  if (signal !== "") {
    return signal;
  }
  const target = (triple ?? "").trim();
  if (target.includes("universal")) {
    return "universal";
  }
  if (target.startsWith("x86_64")) {
    return "x64";
  }
  if (target.startsWith("aarch64") || target.startsWith("arm64")) {
    return "arm64";
  }
  return hostArch === "arm64" ? "arm64" : "x64";
}

/**
 * 从 `tauri build` 的参数里取 `--target <triple>`（`--target=x` / `-t x` 也认）。
 *
 * 只为一个用途：**告诉 `pack.mjs` 产物在哪个目录**。带 `--target` 时 cargo 把产物写到
 * `target/<triple>/release` 而不是 `target/release`，不传下去就会「找不到产物」。
 * 三种写法只在这里判一次，别的脚本不再各自解析 argv。
 *
 * @param {string[]} argv 命令行参数（不含 `node` 与脚本路径）
 * @returns {string} triple；没带 / 值为空时返回**空串**（调用方用 `!== ""` 判断）
 */
export function targetFrom(argv) {
  const inline = argv.find((arg) => arg.startsWith("--target="));
  if (inline !== undefined) {
    return inline.slice("--target=".length).trim();
  }
  const at = argv.findIndex((arg) => arg === "--target" || arg === "-t");
  return at >= 0 ? (argv[at + 1] ?? "").trim() : "";
}
