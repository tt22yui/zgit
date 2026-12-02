/**
 * 前端日志出口（唯一入口）。
 *
 * 为什么还要包一层：`@tauri-apps/plugin-log` 的 API 在**非 Tauri 环境**（单测、纯浏览器
 * 调试）会直接抛——所有调用点都写 try/catch 太啰嗦，这里收口一次。
 *
 * 级别怎么用（长期项目的约定，别滥用）：
 * - `error`：用户可见的失败（IPC 报错、写操作失败）。一条错误 = 一条日志，带错误码；
 * - `warn`：用户没感觉但不对的事（降级、重试、自检发现不一致）；
 * - `info`：状态变化（切换分支、提交、拉取），够定位「他到底做了什么」；
 * - `debug`：排查时才有用的细节（尺寸、耗时、参数）。生产也会写，靠清理策略兜底。
 *
 * 不要记的东西：仓库文件的绝对路径（脱敏成目录名）、提交信息全文、SSH key 内容。
 */
import { debug, error, info, warn } from '@tauri-apps/plugin-log';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const writers = { debug, info, warn, error } as const;

/** 写一条日志。失败（非 Tauri 环境）时静默降级到控制台，不抛。 */
export function log(level: LogLevel, message: string): void {
  if (import.meta.env.DEV) {
    // 开发时两边都要：控制台即时看，文件留证据
    (level === 'debug' ? console.log : console[level])(`[zgit:${level}] ${message}`);
  }
  try {
    void writers[level](message).catch(() => undefined);
  } catch {
    // 插件未注册 / 不在 Tauri 里：只保留上面的控制台输出
  }
}

export const logger = {
  debug: (message: string): void => log('debug', message),
  info: (message: string): void => log('info', message),
  warn: (message: string): void => log('warn', message),
  error: (message: string): void => log('error', message),
};

/**
 * 装全局异常兜底：未捕获错误与未处理的 Promise 拒绝都落到日志里。
 *
 * 这是「用户报了个错，但我们什么都看不到」的主要来源——React 事件里的异常
 * 不会进任何 try/catch，只会一闪而过。
 */
export function installGlobalErrorHandlers(): void {
  window.addEventListener('error', (event) => {
    const where =
      event.filename === '' ? '' : ` @ ${event.filename}:${event.lineno}:${event.colno}`;
    logger.error(`未捕获错误: ${event.message}${where}`);
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const text =
      reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    logger.error(`未处理的 Promise 拒绝: ${text}`);
  });
}
