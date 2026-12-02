/**
 * 订阅更新下载进度（`update:progress`）并写进 store。
 *
 * 为什么放在 App 顶层而不是确认弹窗里：事件从"确认安装"那一刻开始发，而确认弹窗
 * 拿到结果就会关闭；订阅挂在弹窗上会漏掉最后几条（包括 `verify` / `launch`）。
 * 挂在顶层只订阅一次，弹窗只负责读 `state.updateProgress` 画条子。
 *
 * 非 Tauri 环境（浏览器预览 / 单测）里 `listen` 会失败，`ipc.onUpdateProgress` 已静默降级。
 */
import { useEffect } from 'react';

import * as ipc from '../lib/ipc';
import { useAppStore } from '../store';

export function useUpdateProgress(): void {
  useEffect(
    () =>
      ipc.onUpdateProgress((progress) => {
        useAppStore.getState().setUpdateProgress(progress);
      }),
    [],
  );
}
