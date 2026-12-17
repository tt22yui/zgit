/**
 * 弹窗宿主：按 `overlay` 挂载对应弹窗（同一时刻只允许一个）。
 *
 * v0.3.17：这个文件原来是 3017 行的"所有弹窗都住在一间屋子里"，17 个弹窗、零测试、
 * 改一个弹窗要先滚过另外十几个。现在它只做两件事：
 *
 * 1. **汇聚导出** —— 外部一直是 `import { ModalHost } from './components/Modal'`，
 *    拆分后这条路径与导出名一个都没变（`hostFromRemoteUrl` / `TabAliasModal` /
 *    `TabGroupModal` / `ModalHost`），所以 20 个 import 点、5 个测试文件都不用改；
 * 2. **路由** —— `overlay` 的判别 → 渲染哪个弹窗。这里是唯一知道"全部弹窗"的地方，
 *    加新弹窗只改这一段。
 *
 * 各弹窗的实现见同目录 `modals/`：外壳与共用零件在 `shell.tsx`，
 * 其余按「分支 / 贮藏 / 标签 / 历史 / 提交 / 错误 / 标签页 / 重置合并 / 强制更新」
 * 分文件；走 `ConfirmModal` 的四条固定文案路由在 `confirmRoutes.tsx`。
 */
import type { ReactElement } from 'react';

import { AppError } from '../lib/err';
import { useAppStore } from '../store';
import { usePresence } from '../hooks/usePresence';
import { AccountModal } from './AccountModal';
import { CloneModal } from './CloneModal';
import { PullBlockedModal } from './PullBlockedModal';
import { SettingsModal } from './SettingsModal';
import { NewBranchModal, RenameBranchModal } from './modals/branchModals';
import { DeleteBranchModal } from './modals/deleteBranchModal';
import { DeleteRemoteBranchModal } from './modals/deleteRemoteBranchModal';
import { RenameStashModal, NewStashModal } from './modals/stashModals';
import { DeleteTagModal, NewTagModal } from './modals/tagModals';
import { AmendMessageModal, ConfirmHistoryModal, SquashCommitsModal } from './modals/historyModals';
import { DetachedCommitModal, UndoCommitModal } from './modals/commitModals';
import { ErrorModal } from './modals/errorModal';
import { TabAliasModal, TabGroupModal, TabGroupRenameModal } from './modals/tabModals';
import { MergeBranchModal, ResetCommitModal } from './modals/resetAndMergeModals';
import { ForceUpdateModal } from './modals/forceUpdateModal';
import { ForcePushModal, ForcePushNoteModal } from './modals/forcePushModal';
import {
  AbortOpConfirmModal,
  DeleteGroupConfirmModal,
  DiscardConfirmModal,
  MergeGroupConfirmModal,
  StashConfirmModal,
  UpdateConfirmModal,
} from './modals/confirmRoutes';

/*
 * v0.3.17：以下三个导出是**拆分前就存在**的对外契约，一个都不能少
 * （`ErrorModal.auth.test.tsx` 用 `hostFromRemoteUrl`，`TabContextMenu.test.tsx`
 * 直接用两个 tab 弹窗）。它们现在定义在 `modals/` 里，由这里原样转出。
 */
export { hostFromRemoteUrl } from './modals/remoteUrl';
export { TabAliasModal, TabGroupModal };

/**
 * `{ kind: 'login' }` 借来的「错误」（v1.3）。
 *
 * 主动登录（账号弹窗的「添加凭据 / 重新登录」）用的是**同一张登录卡**，而那张卡的
 * 入口契约是 `ErrorModal` 的 `error` prop —— 它按 `error.code` 决定初值
 * （`loginOpen` 直接为 true）并按错误码表取标题 / 提示 / 动作。
 *
 * 这个常量就是为了满足那份契约：`AUTH_REQUIRED` 是唯一能「一进来就是登录卡」的错误码。
 * **它不会被展示给用户** —— 独立登录模式下标题写死成「登录站点」（见 `errorModal.tsx`
 * 里的 `standalone` 分支），码表里的 `title` / `hint` / `actions` 一个字都不渲染
 * （那些人走的是 `ModalShell` 那一支，而独立登录必然是 `loginOpen === true`）。
 * `message` 留着，是为了万一将来有人把它挤进错误屏时不至于空白一片。
 */
const LOGIN_ERROR = new AppError('AUTH_REQUIRED', '需要登录这个站点', null);

/** 弹窗宿主：按 `overlay` 挂载对应弹窗（同一时刻只允许一个）。 */
export function ModalHost(): ReactElement | null {
  const overlayValue = useAppStore((state) => state.overlay);
  const setOverlay = useAppStore((state) => state.setOverlay);
  // 关闭时先留在屏上把退场动画跑完（`overlay` 被清空、`closing` 为 true）
  const { value: overlay, closing } = usePresence(overlayValue);

  if (overlay === null) {
    return null;
  }

  let content: ReactElement | null = null;
  if (overlay === 'newBranch') {
    content = <NewBranchModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'newBranchAt') {
    // v0.7：从历史右键「以这个提交为基点建分支」——同一个弹窗，多一个 base
    content = <NewBranchModal base={overlay.base} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'newBranchFrom') {
    // v0.3.2：侧栏右键某个分支 → 「创建分支…」，基点就是被右键的那个分支
    content = <NewBranchModal from={overlay.from} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'newTag') {
    content = (
      <NewTagModal rev={overlay.rev} shortHash={overlay.shortHash} branch={overlay.branch} />
    );
  } else if (typeof overlay === 'object' && overlay.kind === 'newStash') {
    // v0.3.2：贮藏前确认（会清空工作区），消息在这里可改
    content = <NewStashModal message={overlay.message} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'amendMessage') {
    content = <AmendMessageModal hash={overlay.hash} message={overlay.message} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmHistory') {
    content = <ConfirmHistoryModal action={overlay.action} hash={overlay.hash} hashes={overlay.hashes} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'squashCommits') {
    content = <SquashCommitsModal hashes={overlay.hashes} message={overlay.message} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'settings') {
    // v0.3.9：入口可以指定分组（「未找到 Git」页要求直接落到 Git）
    content = <SettingsModal initialSection={overlay.section} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'account') {
    /*
     * 账号弹窗：从设置弹窗的「账号」分组剥离出来的独立入口（标题栏那颗账号键）。
     * 它是 `overlay` 单槽上的**另一种**取值，不是设置弹窗的一种分组 ——
     * 所以这里和 settings 平级，且两者天然互斥（打开一个就替换掉另一个）。
     */
    content = <AccountModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'clone') {
    content = <CloneModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmDiscard') {
    // v0.3.17：文案与副作用搬到 `modals/confirmRoutes.tsx`，这里只传事实
    content = <DiscardConfirmModal files={overlay.files} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'detachedCommit') {
    content = <DetachedCommitModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmUpdate') {
    // v0.4 自动更新：确认后才下载（进度条与安装动作都在组件内部）
    content = <UpdateConfirmModal info={overlay.info} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'renameBranch') {
    content = <RenameBranchModal name={overlay.name} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'deleteBranch') {
    content = <DeleteBranchModal name={overlay.name} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'deleteRemoteBranch') {
    // 远端引用不是 HEAD 的祖先链上的东西：不复用上面的判据，单独一张确认框
    content = <DeleteRemoteBranchModal remote={overlay.remote} branch={overlay.branch} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'deleteTag') {
    /*
     * v0.3.17（计划第 22 条）：标签的两种删除合成一条入口，所以这里只剩一个
     * 弹窗 —— 不再按 `action` 分「删本地 / 删远端」两套文案，而是由框里那个
     * 默认勾上的「同时删除远端标签」决定删几处。
     */
    content = <DeleteTagModal name={overlay.name} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmStash') {
    // v0.1.9：贮藏的删除 / 清空共用一张确认弹窗，文案按动作区分
    content = <StashConfirmModal action={overlay.action} index={overlay.index} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'renameStash') {
    content = <RenameStashModal index={overlay.index} message={overlay.message} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'tabAlias') {
    content = <TabAliasModal path={overlay.path} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'tabGroup') {
    content = <TabGroupModal path={overlay.path} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'tabGroupRename') {
    // 2026-11-30：标签右键菜单的组头 ✎ —— 改名会同步整组标签（撞名则合并）
    content = <TabGroupRenameModal name={overlay.name} draft={overlay.draft} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmMergeGroup') {
    // 2026-11-30：改名撞名的二次确认 —— 合并会丢掉源分组，不能让灰字提示代替确认
    content = (
      <MergeGroupConfirmModal from={overlay.from} to={overlay.to} draft={overlay.draft} />
    );
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmDeleteGroup') {
    // 2026-11-30：删除分组 = 解散，组内标签回到未分组、不关闭
    content = <DeleteGroupConfirmModal name={overlay.name} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'resetCommit') {
    // v0.3.1：重置带模式选择（Mixed / Hard），不再是「硬重置」两个字
    content = <ResetCommitModal hash={overlay.hash} msg={overlay.msg} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'forceUpdate') {
    content = <ForceUpdateModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'forcePush') {
    // v0.3.18：与「强制更新」镜像 —— 那个用远端盖本地，这个用本地盖远端
    content = <ForcePushModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'forcePushNote') {
    // 状态栏「强推过」点开的那张说明（里面自带二次确认，不再开第二个 overlay）
    content = (
      <ForcePushNoteModal
        refName={overlay.ref}
        targetBranch={overlay.targetBranch}
        from={overlay.from}
        to={overlay.to}
      />
    );
  } else if (typeof overlay === 'object' && overlay.kind === 'undoCommit') {
    content = <UndoCommitModal />;
  } else if (typeof overlay === 'object' && overlay.kind === 'mergeBranch') {
    content = <MergeBranchModal name={overlay.name} remote={overlay.remote} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'confirmAbortOp') {
    // v0.1.0：放弃合并 / 变基前必须确认，动词随 overlay 固化（见 confirmRoutes.tsx）
    content = <AbortOpConfirmModal verb={overlay.verb} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'pullBlocked') {
    /*
     * v0.3.3：拉取受阻的决策框。事实快照随 overlay 带进来 —— 这里不再读 store 重算，
     * 否则「为什么拉不下来」会有两份判据，迟早对不上。
     */
    content = <PullBlockedModal info={overlay.info} />;
  } else if (typeof overlay === 'object' && overlay.kind === 'login') {
    /*
     * 主动登录（v1.3）：账号弹窗的「添加凭据 / 重新登录」打开的登录卡。
     *
     * 与下面 `error` 那一支**同一张卡**（同一个组件、同一段 JSX），区别只在多传了
     * `login` —— 它让卡片切到「独立登录」：多一栏可编辑的「站点」、保存 / 取消都
     * 回到账号弹窗，绝不重试任何操作。逐条差异见 `errorModal.tsx` 的 `standalone`。
     *
     * 刻意排在 `error` **之前**：两支渲染的是同一张卡，挨着放才读得出
     * 「一张卡两种入口」，也免得将来有人在中间插一条分支把这对拆开。
     */
    content = (
      <ErrorModal
        error={LOGIN_ERROR}
        context="登录站点"
        login={{ host: overlay.host, username: overlay.username }}
      />
    );
  } else if (typeof overlay === 'object' && overlay.kind === 'error') {
    // v0.3.4：`path` / `remoteUrl` / `prefill` 只在 clone 失败时有值（那时 store 里可能没有该仓库）
    content = (
      <ErrorModal
        error={overlay.error}
        path={overlay.path}
        remoteUrl={overlay.remoteUrl}
        prefill={overlay.prefill}
        context="选一种方式继续"
      />
    );
  }

  if (content === null) {
    return null;
  }

  return (
    <div
      className={closing ? 'modal-host is-closing' : 'modal-host'}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          /*
           * 点蒙层 = 「取消」。绝大多数弹窗的取消就是关掉一切；独立登录是唯一例外
           * （v1.3）：它是从账号页点开的，取消要回账号页 —— 与卡里那颗「取消」、
           * 以及 Esc（`errorModal.tsx` 的 `cancelLogin`）保持一致。三条出口对一个
           * 动作给出两种结果的界面，用户没法预期。
           */
          setOverlay(
            typeof overlay === 'object' && overlay !== null && overlay.kind === 'login'
              ? { kind: 'account' }
              : null,
          );
        }
      }}
    >
      {content}
    </div>
  );
}
