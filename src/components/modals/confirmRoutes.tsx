/**
 * 走 `ConfirmModal` 的那几条路由（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 这四个弹窗本身**不是独立的组件树**：它们是 `ConfirmModal` 的一组固定文案 + 一个
 * 副作用。以前这段 JSX 直接摊在 `ModalHost` 的 if-else 链里，占掉宿主一半的行数；
 * 现在每条路由收成一个薄组件，`ModalHost` 只剩「overlay → 哪个弹窗」这张表。
 *
 * 抽出来**不改行为**：`ConfirmModal` 仍是根节点，文案、按钮、`finally` 关窗全在它里面。
 */
import type { ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { AppError, errorText } from '../../lib/err';
import type { UpdateInfo } from '../../lib/types';
import { useAppStore } from '../../store';
import { ConfirmModal } from '../ConfirmModal';

/** 放弃更改（D-09 ①）：`overlay.kind === 'confirmDiscard'`。 */
export function DiscardConfirmModal({ files }: { files: string[] }): ReactElement {
  return (
    <ConfirmModal
      title={`放弃 ${files.length} 个文件的更改？`}
      body="这些文件会回到上一次提交时的样子；未跟踪的新文件会从磁盘删除。"
      note="这个操作不能撤销。只想暂时收起来的话，用「贮藏」而不是「放弃」。"
      confirmLabel="放弃更改"
      onConfirm={async () => {
        await useAppStore.getState().discardFiles(files);
      }}
    />
  );
}

/**
 * 自动更新确认（v0.4）：`overlay.kind === 'confirmUpdate'`。
 *
 * 确认后才下载。安装是「起替换器 + 本进程退出」，数据目录跟着 exe 走，
 * 所以 exe 原地替换后数据和最近仓库列表都还在。
 *
 * **这里是 `installUpdate()` 全应用唯一调用点 —— 也就是更新这件事唯一的「起点」。**
 * 口径是「触发必须手动，触发之后全自动」：用户按下这颗「下载并重启」之后，下载 →
 * sha256 校验 → 原地替换 exe → 重启一气做完，中途不再确认、也不再弹「是否继续」，
 * 所以这张弹窗是**唯一**需要用户点头的地方，别在它之后再加一道。
 *
 * 需要守住的只有起点：探测（Rust 启动 30 秒后）与手动「检查更新」都只负责把结论写进
 * `store.updateInfo`，再由标题栏红点 / 状态栏「更新 vX」/ 设置 → 关于把用户引到这里。
 * **任何时候都不许在 mount / 定时器 / 事件回调里调 `installUpdate()`**：它会让程序
 * 在用户不知情时重启，手上没提交的编辑直接丢 —— 「更新」永远是用户按下这颗键才发生。
 *
 * 进度由顶层 `useUpdateProgress` 订阅 `update:progress` 写进 store，这里只读。
 */
export function UpdateConfirmModal({ info }: { info: UpdateInfo }): ReactElement {
  const updateProgress = useAppStore((state) => state.updateProgress);

  return (
    <ConfirmModal
      title={`更新到 v${info.version}？`}
      body={`会从 GitHub Releases 下载新版本，替换当前程序并自动重启。当前版本 v${info.current}。`}
      note={
        (info.notes ? `${info.notes}\n\n` : '') +
        '重启前请先提交或储存手上的改动：还没提交的编辑不会保留。'
      }
      confirmLabel="下载并重启"
      progress={updateProgress}
      onConfirm={async () => {
        const state = useAppStore.getState();
        state.setUpdateProgress(null);
        try {
          await ipc.installUpdate();
          // 让「正在重启」先画出来再退出：替换器一直在等本进程结束
          window.setTimeout(() => {
            void ipc.quitApp();
          }, 1200);
        } catch (e: unknown) {
          // 下载失败（网络断了 / 校验不符 / 目录不可写）：清进度并把原因说出来，
          // 否则弹窗一关，用户完全不知道刚才发生了什么
          state.setUpdateProgress(null);
          const err = e instanceof AppError ? e : new AppError('GIT_FAILED', '更新失败', String(e));
          state.pushToast('warn', '更新失败', errorText(err));
        }
      }}
    />
  );
}

/**
 * 贮藏的删除 / 清空（v0.1.9）：`overlay.kind === 'confirmStash'`。
 *
 * 两者共用一张确认弹窗，文案按动作区分。
 */
export function StashConfirmModal({
  action,
  index,
}: {
  action: 'drop' | 'clear';
  index?: number;
}): ReactElement {
  const isDrop = action === 'drop';
  const dropped = index;

  return (
    <ConfirmModal
      title={isDrop ? `删除 stash@{${dropped ?? '?'}}？` : '删除所有贮藏？'}
      body={
        isDrop
          ? '这条贮藏会被删掉，里面存着的改动就找不回来了。'
          : '列表里的每一条贮藏都会被删掉，存着的改动都找不回来。'
      }
      note={
        isDrop
          ? '这个操作不能撤销。只是暂时不用的话，留着不占什么地方。'
          : '这个操作不能撤销。只想清理其中一条的话，右键它单独删。'
      }
      confirmLabel={isDrop ? '删除这条' : '全部删除'}
      onConfirm={async () => {
        const state = useAppStore.getState();
        if (isDrop) {
          if (dropped !== undefined) {
            await state.stashDrop(dropped);
          }
        } else {
          await state.stashClear();
        }
      }}
    />
  );
}

/**
 * 放弃进行中的合并 / 变基前必须确认（v0.1.0）：`overlay.kind === 'confirmAbortOp'`。
 *
 * 动词用**打开弹窗时固化在 overlay 里的那份**（`verb`），不读活的 `opState`：
 * `abortOp()` 成功后 `opState` 立刻变 idle，而弹窗还要跑 200ms 退场动画 ——
 * 那段动画里重读状态会把标题从「放弃这次合并？」闪成「放弃这次操作？」。
 * 动词本身仍来自 `lib/opKind.ts`（打开时由冲突视图算好），只有一处定义。
 */
export function AbortOpConfirmModal({ verb }: { verb: string }): ReactElement {
  return (
    <ConfirmModal
      title={`放弃这次${verb}？`}
      body={`已经解决的冲突内容会一起丢掉，这个操作不能撤销。想保留的话，先点「继续${verb}」把${verb}做完。`}
      note={`「放弃」会把工作区退回${verb}开始之前的样子：过程中改过的文件都会恢复成原来的内容。`}
      confirmLabel={`放弃${verb}`}
      onConfirm={async () => {
        await useAppStore.getState().abortOp();
      }}
    />
  );
}

/**
 * 删组前先问「合并还是换名」（2026-11-30）：`overlay.kind === 'confirmMergeGroup'`。
 *
 * 重命名填了一个已有分组名时走到这里。合并**不是**只改个名字：源分组会消失、
 * 它的标签会散进目标组，想拆回去只能一张张手动移 —— 所以必须二次确认，
 * 而不是靠弹窗底部那行灰字「同名会合并」让用户自己留意。
 */
export function MergeGroupConfirmModal({
  from,
  to,
  draft,
}: {
  from: string;
  to: string;
  draft: string;
}): ReactElement {
  const tabMeta = useAppStore((state) => state.tabMeta);
  const count = Object.values(tabMeta).filter(
    (meta) => meta.group !== null && meta.group.toLowerCase() === from.toLowerCase(),
  ).length;

  return (
    <ConfirmModal
      title={`合并到「${to}」？`}
      body={`「${from}」的 ${count} 个标签会并入「${to}」，「${from}」随即消失。标签都不会被关闭。`}
      note="想保留两个分组，请取消后换一个名字。"
      confirmLabel="合并"
      onCancel={() => {
        // 带着刚才输入的名字回到改名框，别让用户从头再敲一遍
        useAppStore.getState().setOverlay({ kind: 'tabGroupRename', name: from, draft });
      }}
      onConfirm={async () => {
        useAppStore.getState().renameGroup(from, to);
      }}
    />
  );
}

/**
 * 删除分组（2026-11-30）：`overlay.kind === 'confirmDeleteGroup'`。
 *
 * 文案要把两件事说清，否则用户会以为「删组 = 关掉组里的仓库」：
 * 1. 标签**不会被关闭**，只是回到未分组区；
 * 2. 分组本身消失，且不可撤销（但影响可逆：重新建组、再移进去即可）。
 *
 * 不走 `.modal-danger` 红块：丢的是「归类」，不是用户的代码或提交 ——
 * 红块留给真正会丢工作区内容 / 提交的硬操作（见 `styles.css` 里那条使用约束）。
 */
export function DeleteGroupConfirmModal({ name }: { name: string }): ReactElement {
  const tabMeta = useAppStore((state) => state.tabMeta);
  const count = Object.values(tabMeta).filter(
    (meta) => meta.group !== null && meta.group.toLowerCase() === name.toLowerCase(),
  ).length;

  return (
    <ConfirmModal
      title={`删除分组「${name}」？`}
      body={
        count === 0
          ? '这个分组里没有标签，删除后不会再出现在「移动到分组」里。'
          : `${count} 个标签会回到未分组区，标签不会被关闭。`
      }
      note="删除分组不能撤销；只想清空分组，请用「从分组中移除」。"
      confirmLabel="删除分组"
      onConfirm={async () => {
        useAppStore.getState().deleteGroup(name);
      }}
    />
  );
}
