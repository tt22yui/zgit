/**
 * `scripts/build-util.mjs` 的**手写类型声明**。
 *
 * 为什么需要它：`pack.mjs` / `tauri.mjs` 是纯 ESM 入口脚本，函数本体只能是 `.mjs`
 * （不经过任何编译步骤，node 直接跑）。而 `tsc --noEmit` 的 `allowJs` 是关的，
 * 测试从 TypeScript 侧 `import '../scripts/build-util.mjs'` 时 TS 会去找 `*.d.mts`。
 *
 * 所以：**改 `build-util.mjs` 的函数签名时，必须同步改这里**（两边都是三五行，
 * 漏改会在 `npx tsc --noEmit` 上直接报错，不会静默飘走）。
 */

/**
 * macOS 产物的架构段（`arm64` / `x64` / `universal`）。
 *
 * @param explicit `ZGIT_MAC_ARCH` 的值（未设 / 空串 = 没给）
 * @param triple `--target` 的值（未带 `--target` 时为空串）
 * @param hostArch `process.arch`
 * @returns 架构段，永远非空
 */
export declare function macArchSuffix(
  explicit?: string | null,
  triple?: string | null,
  hostArch?: string
): string;

/**
 * 从 `tauri build` 的参数里取 `--target <triple>`。
 *
 * @param argv 命令行参数（不含 `node` 与脚本路径）
 * @returns triple；没带 / 值为空时返回空串
 */
export declare function targetFrom(argv: string[]): string;
