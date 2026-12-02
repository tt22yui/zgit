/**
 * 订阅「发现新版本」（`update-available`）并写进 store 的 `updateInfo`。
 *
 * ## 只订阅，不检查
 *
 * 探测由 Rust 在启动 30 秒后做一次（`src-tauri/src/init/app.rs`），事件推过来这里收下
 * 就结束。**这里绝不调 `checkUpdate()`** —— 那是用户点「检查更新」时才做的事，
 * 挂在顶层再自己查一遍等于每次开窗多打一次网络往返，而且会和 Rust 那次探测撞在一起。
 *
 * ## 为什么放 App 顶层（不是状态栏 / 设置弹窗）
 *
 * 事件只发一次，两个消费入口（状态栏的「更新 vX」、设置 → 关于）都可能没挂载 ——
 * 设置弹窗默认是关着的，不打开就永远收不到。订阅挂在顶层只挂一次，
 * 谁想看就读 `state.updateInfo`。
 *
 * ## 起点必须手动，起点之后全自动
 *
 * 更新这条链路的口径是：**触发必须由用户点一下，触发之后整条全自动** ——
 * 用户按下确认弹窗里的「下载并重启」之后，下载 → sha256 校验 → 原地替换 exe →
 * 重启一气做完，中途不再要第二次确认，也不该再弹「是否继续」。
 *
 * 需要守住的只有**起点**：这个 hook 的职责边界是「告诉你」，到此为止。探测与红点
 * 都只是告知，`installUpdate()` 的唯一入口是确认弹窗那一下点击
 * （`components/modals/confirmRoutes.tsx`）。任何时候都不许在 mount / 定时器 /
 * 事件回调里替用户按下它 —— 那会让程序在用户不知情的时候重启，正在编辑但没提交
 * 的内容直接丢。
 *
 * 非 Tauri 环境（浏览器预览 / 单测）里 `listen` 会失败，`ipc.onUpdateAvailable` 已静默降级。
 */
import { useEffect } from 'react';

import * as ipc from '../lib/ipc';
import { useAppStore } from '../store';

export function useUpdateWatch(): void {
  useEffect(
    () =>
      ipc.onUpdateAvailable((info) => {
        useAppStore.getState().setUpdateInfo(info);
      }),
    [],
  );
}
