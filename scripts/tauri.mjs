/**
 * `npm run tauri …` 的包装层：让 **`npm run tauri build` 一条命令直接出包**。
 *
 * 为什么需要包装：Tauri 的 `bundle.targets` 没有 `zip`（合法值只有
 * deb/rpm/appimage/nsis/msi/app/dmg/all），Windows 那种「解压即用」的 zip 只能由脚本现打。
 * 而 npm 的 `post*` 钩子看不到子命令（`posttauri` 会在 `tauri dev` 之后也跑），
 * 所以只能在入口处判 `build`。
 *
 * 行为：
 *   npm run tauri dev / info / icon …   → 原样透传给 CLI，不做任何后处理
 *   npm run tauri build                 → 编译 + 出包（Windows: zip；macOS: dmg）
 *   npm run tauri build --no-bundle     → 只编译，不出包（尊重用户原意）
 *   npm run tauri build --debug …       → 照常出包，产物名跟着 pack.mjs 走（永远是 release 名）
 *   npm run tauri build --target <t>    → 同样出包，并把 `<t>` 传给 pack.mjs（产物在
 *                                          `target/<t>/release`）。CI 靠它出 universal dmg：
 *                                          `npm run pack -- --target universal-apple-darwin`
 *
 * 注意：直接 `npx tauri build` 会绕过这里，只出裸可执行文件。
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { targetFrom } from "./build-util.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

/**
 * 本地 CLI 走 **JS 入口**（`@tauri-apps/cli` 的 `bin` 指的就是它）而不是 `.bin/tauri.cmd`：
 * 用 node 直接跑就不用经 shell —— Windows 的 shell 模式会把「命令 + 参数」拼成一行交给
 * cmd.exe 且不补引号，路径里有空格（`C:\Program Files\nodejs\node.exe`、仓库放在带空格的
 * 目录下、`--notes "带空格的话"`）都会被截断。
 * 找不到本地包才退回 `npx tauri`（离线/CI 上 npx 只会用本地已装的）。
 */
const cliJs = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const useLocal = existsSync(cliJs);
const command = useLocal ? process.execPath : "npx";
const commandArgs = useLocal ? [cliJs, ...args] : ["tauri", ...args];

/**
 * 执行子进程。
 *
 * `shell` 必须**按需开**，不能见 Windows 就开：
 * shell 模式下 Node 只是把「命令 + 参数」用空格拼成一行丢给 `cmd.exe`，**不给含空格的
 * 路径补引号** —— Node 装在 `C:\Program Files\nodejs\node.exe` 时 `process.execPath`
 * 就被截成 `C:\Program`，报「'C:\Program' 不是内部或外部命令」。
 *
 * 所以只有「必须经 shell」的场景才开：Windows 上的 `npx.cmd`（Node 18.20.2 起也不允许
 * 直接 spawn `.cmd`）。主路径是 `node tauri.js`，全程不经 shell。
 */
const run = (cmd, argv, { shell = false, env = {} } = {}) =>
  spawnSync(cmd, argv, {
    cwd: root,
    stdio: "inherit",
    shell,
    // 传 env 时也要带上完整环境：Windows 上丢了 SystemRoot / PATH 会直接起不来
    env: { ...process.env, ...env },
  });

const built = run(command, commandArgs, { shell: !useLocal && process.platform === "win32" });
if (built.status !== 0) {
  // 编译/开发服务器自己失败了：不要掩盖它的退出码，也不要再往下打包
  process.exit(built.status ?? 1);
}

const sub = args[0];
const wantsBundle = sub === "build" && !args.includes("--no-bundle");

if (!wantsBundle) {
  process.exit(0);
}

const target = targetFrom(args);
if (target !== "") {
  console.log(`── 交叉/通用目标：--target ${target} ──────────────`);
}

console.log("");
console.log("── 编译完成，开始出包 ──────────────────────────────");
const packed = run(process.execPath, [join(root, "scripts", "pack.mjs")], {
  env: target === "" ? {} : { ZGIT_BUILD_TARGET: target },
});
process.exit(packed.status ?? 0);
