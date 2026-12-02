import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';

import { useAppStore, type GitProgress } from '../store';

/**
 * 订阅后端 `git:progress`（pull / push 的实时进度）。
 *
 * 只在**顶层窗口**挂一次（`App` 调用）：进度是全局单例状态，
 * 挂两处会让同一个 tick 被写两次，白白触发两轮渲染。
 *
 * 事件里带 `path`，写入 store 时原样保留 —— 「画不画」由消费端判断
 * （`busy` 还在不在、`path` 是不是当前标签），这里只负责收。
 */
export function useGitProgress(): void {
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | null = null;

    void listen<GitProgress>('git:progress', (event) => {
      // dev 下留一条脚印：进度不显示时，先看这条有没有刷出来 ——
      // 有 = 后端在发、问题在渲染；没有 = 后端根本没发（多半是这次操作没有数据传输）
      if (import.meta.env.DEV) {
        console.debug('[git:progress]', event.payload.kind, event.payload.phase, event.payload.percent);
      }
      useAppStore.getState().setProgress(event.payload);
    })
      .then((unlisten) => {
        // 订阅是异步的：组件在 resolve 之前就卸载了的话，补一次退订，
        // 否则监听会一直挂着（热重载时最明显，会叠加成多份）
        if (disposed) {
          unlisten();
        } else {
          off = unlisten;
        }
      })
      .catch(() => {
        /*
         * 没有事件总线（单测的 jsdom / 浏览器预览）。进度只是不显示，
         * 不能因此抛 unhandled rejection —— 那会让整页测试报错，
         * 而且真实用户也只会看到"没有进度"，其余功能照常。
         */
      });

    return () => {
      disposed = true;
      off?.();
    };
  }, []);
}
