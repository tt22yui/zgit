/// <reference types="vite/client" />

/**
 * 构建期注入的版本号（`vite.config.ts` 的 `define`，值来自 `package.json`）。
 * 启动层与首次启动页共用它 —— 这三处都不许写版本字面量。
 */
declare const __APP_VERSION__: string;

/**
 * 全局构建期环境变量类型声明。
 * 一期只用到 `import.meta.env.DEV`（区域编号 Shift+R，P1-6）。
 */
interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
