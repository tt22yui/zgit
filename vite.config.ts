import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * 版本号只有一个来源：`package.json`。
 *
 * 启动层与首次启动页都要显示它，而仓库里已经有 `package.json` / `tauri.conf.json` /
 * `Cargo.toml` 三份 —— 前端再写一个字面量就是第四份，发版时必然漂移。
 * 这里在构建期注入成常量 `__APP_VERSION__`，类型声明在 `src/vite-env.d.ts`。
 */
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/**
 * ZGit 前端构建配置。
 *
 * - `server.port = 2607` 与 `tauri.conf.json` 的 `build.devUrl` 必须一致；
 *   `strictPort` 保证端口被占用时立刻失败，而不是静默换端口导致 Tauri 白屏。
 *
 *   为什么不用 Tauri 默认的 1420：本机同时开着好几个 Tauri 项目，默认端口必然撞车
 *   （撞了就是 `Port 1420 is already in use` → `beforeDevCommand` 非零退出 → `tauri dev` 直接中止）。
 *   2607 = 「ZG」在字母表里的位置（Z=26、G=7），好记且不会和别人的默认值撞。
 *   改端口时**两处一起改**（这里 + tauri.conf.json 的 devUrl），少一处就是白屏。
 * - `clearScreen: false` 保留 Rust 侧编译日志。
 * - `test.environment = 'node'`：一期单测只覆盖纯函数（graph/diff/status/time），无需 DOM。
 */
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  // Tauri CLI 依赖 stdout 判断 dev server 就绪，清屏会干扰
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 2607,
    strictPort: true,
    watch: {
      // src-tauri 由 cargo 自己 watch，避免双份重建
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    // WebView2 在 Win10 上是常青版 Chromium，可用较新的 baseline
    target: 'chrome110',
    sourcemap: false,
    emptyOutDir: true,
  },
  test: {
    // 纯函数单测跑 node；组件测试用文件头 `// @vitest-environment jsdom` 覆盖
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./src/test/setup.ts'],
    restoreMocks: true,
  },
});
