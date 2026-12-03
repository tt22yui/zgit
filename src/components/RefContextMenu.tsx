/**
 * 侧栏右键菜单（v0.6）：分支 / 标签。
 *
 * 只放**后端真能做**的动作（按同类客户端布局的菜单裁掉了一半）：
 *
 * | 同类客户端里的项 | 这里 | 原因 |
 * |---|---|---|
 * | 检出 / 更新 / 复制名字 / 查看历史 | ✅ | 已有命令或纯前端 |
 * | 标签：推送、删本地、删远端 | ✅ | 新增 4 条命令（`tag.rs`） |
 * | 分支：重命名 / 删除 | ✅ | 新增 2 条命令（`branch.rs`） |
 * | 远端分支：删除 | ✅ | 复用 `delete_remote_branch`（原先只藏在「删本地分支」的勾选项里） |
 * | 检出远程分支（建跟踪分支） | ✅ | 新增 `checkout_remote_branch` |
 * | 合并 / 变基 / 比较 / 合并请求 / 工作区 | ❌ | zgit 没有这些能力，放进来只会是空按钮 |
 *
 * **文案口径**：上表左列是同类客户端的原文，照抄会误导。本地分支菜单里「检出」按产品口径
 * 叫「**切换**」（见 L90 的 `label`）；标签 / 远程分支仍叫「检出」，因为一个是游离 HEAD、
 * 一个是新建跟踪分支，用「检出」才准确。三处**故意不统一**，别顺手改回去。
 *
 * 危险动作（删分支 / 删标签）一律走确认弹窗；「未合并的分支」由弹窗里的
 * 「强制删除」勾选二次确认，不做成悄悄丢提交。
 *
 * v0.3.17（计划第 22 条）：标签的两种删除合并成一条「删除标签…」，远端那一步在
 * 确认框里勾（**默认勾上**）。后端不加命令：仍是 `delete_tag` + `delete_remote_tag`
 * 顺次调用，「部分成功」的如实告知在 `store.deleteTag` 里。
 */
import type { ReactElement } from 'react';

import { copyText } from '../lib/clipboard';
import { isBusyFor, useAppStore } from '../store';
import { FloatingMenu, withGroups, type MenuItem } from './FloatingMenu';
import { splitUpstream } from './modals/deleteBranchModal';

export interface RefContextMenuProps {
  /** 鼠标位置（视口坐标） */
  x: number;
  y: number;
  /** 右键命中的那一行 */
  refKind: 'local' | 'remote' | 'tag';
  name: string;
  onClose: () => void;
}

export function RefContextMenu({ x, y, refKind, name, onClose }: RefContextMenuProps): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const remoteTags = useAppStore((state) => state.remoteTags);
  const busy = useAppStore((state) => state.busy);
  const opState = useAppStore((state) => state.opState);
  const activeTab = useAppStore((state) => state.activeTab);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const setFilter = useAppStore((state) => state.setFilter);
  const revealCommit = useAppStore((state) => state.revealCommit);
  const pushToast = useAppStore((state) => state.pushToast);
  const checkout = useAppStore((state) => state.checkout);
  const checkoutTag = useAppStore((state) => state.checkoutTag);
  const checkoutRemote = useAppStore((state) => state.checkoutRemote);
  const updateBranch = useAppStore((state) => state.updateBranch);
  const pushTag = useAppStore((state) => state.pushTag);

  const busyHere = isBusyFor(busy, activeTab);
  const local = branches.local.find((branch) => branch.name === name) ?? null;
  const remote = branches.remote.find((branch) => branch.name === name) ?? null;
  /** 远端行传进来的是 `origin/feat`，拆成两段才能拼删除命令（拆不出来就禁用删除项） */
  const remoteSplit = refKind === 'remote' ? splitUpstream(name) : null;
  const alreadyOnRemote = remoteTags !== null && remoteTags.ok && remoteTags.names.includes(name);

  /**
   * 「合并到哪个分支」里的那个目标：当前分支。
   *
   * 取不到「当前分支」（游离 HEAD / 分支列表还没回来）时退回 `repo.currentBranch`；
   * 再取不到就写 `HEAD` —— 句子难看一点，总比 `合并 feat 到 …` 后面空一块强。
   */
  const currentName =
    branches.local.find((branch) => branch.isCurrent)?.name ?? repo?.currentBranch ?? '';

  /**
   * 合并项的禁用原因（`null` = 可点）。顺序即优先级，每一条都要说清**为什么**：
   *
   * 1. 本仓库有写操作在跑 → 只禁用，不给 title（`FloatingMenu` 里 busy 的项统一这样）；
   * 2. 右键的就是当前分支 → 合自己没有意义（git 会说 `Already up to date`）；
   * 3. 游离 HEAD → 合并结果无处安放（后端 `merge_branch` 也会拒绝）；
   * 4. 空仓库 → 没有 HEAD 可合；
   * 5. **仓库停在合并 / 变基中间** → 这一条最容易被漏掉：按 Esc 退出冲突视图后侧栏会
   *    回来，项不禁用就能再叠一次 merge，git 只会回一句 `You have not concluded your
   *    merge`，用户看到的是又一次失败而不是「先把上一次收尾」。
   */
  const mergeBlockedReason: string | null = busyHere
    ? null
    : refKind === 'local' && local?.isCurrent === true
      ? '已经在这个分支上，不用合并'
      : repo?.detached === true
        ? '游离 HEAD 上不能合并：先切到一个分支'
        : repo?.headHash === ''
          ? '这个仓库还没有提交'
          : opState !== null && opState.kind !== 'idle'
            ? '仓库停在合并/变基中间，先在冲突视图里收尾'
            : null;
  const mergeDisabled = busyHere || mergeBlockedReason !== null;

  /** 菜单头部：让人一眼确认「我右键的是谁」（同类客户端也这么放）。 */
  const headerLabel =
    refKind === 'tag'
      ? `标签 · ${name}`
      : refKind === 'local'
        ? `本地分支 · ${name}${local?.isCurrent === true ? '（当前）' : ''}`
        : `远程分支 · ${name}`;

  /**
   * 合并项（本地 / 远端共用一份）。
   *
   * 只写一次是有意的：两处各抄一遍的那天，禁用条件必然漂移 —— 远端那行忘了
   * 「游离 HEAD」的判据，点了之后由 git 回一句英文，用户还以为是自己点错了。
   *
   * 文案里的当前分支名是**必须**的：同一个 `feat`，在 `main` 上右键和在 `dev` 上
   * 右键结果完全不同，而菜单头部只写了「本地分支 · feat」。
   */
  const mergeItem: MenuItem = {
    key: 'merge',
    label: `合并 ${name} 到 ${currentName === '' ? 'HEAD' : currentName}…`,
    disabled: mergeDisabled,
    /*
     * busy 时**不给 title**：其余被 busy 禁用的项都不带原因（`FloatingMenu` 的既定口径），
     * 这里冒出一句「把它的提交并进当前分支」会让人以为「其实能点，只是先告诉你它会做什么」。
     */
    title:
      busyHere ? undefined : (mergeBlockedReason ?? '把它的提交并进当前分支，完成后仍留在当前分支'),
  };

  const copy = async (what: string): Promise<void> => {
    const ok = await copyText(name);
    if (ok) {
      pushToast('info', `已复制${what}`, name);
    } else {
      pushToast('warn', '复制失败', '剪贴板被占用，选中文字手动复制吧');
    }
  };

  /*
   * v0.3.17（计划第 8 条）：三种 ref 各自分组，分隔线一律由 `withGroups` 插。
   *
   * 组序照「看得多 → 改得多 → 改坏」，第一组永远是**无副作用**的查看与复制：
   *
   * | ref | 组一 | 组二 | 组三 |
   * |---|---|---|---|
   * | 标签 | 跳转到该标签 · 复制标签名 | 检出标签 · 推送标签到远端 | 删除标签（danger） |
   * | 本地分支 | 复制分支名 · 查看历史 | 切换 · 更新 · 创建 · 重命名 · 合并 | 删除（danger） |
   * | 远程分支 | 复制分支名 · 查看历史 | 检出 · 合并 | —（只读对象，没有 danger 组） |
   *
   * 原型里标签那格只画了「推送标签到远端」，本地分支那格没有「切换 / 更新」——
   * 按「不新增、不删除条目」的口径，这几项必须留在菜单里，于是都并进各自的**中组**
   * （同一件事：让这个 ref 起作用），组数不变：标签 3 组、本地 3 组、远程 2 组。
   */
  const head: MenuItem = { key: 'head', label: headerLabel, group: true };

  const items: MenuItem[] = (() => {
    if (refKind === 'tag') {
      return [
        head,
        ...withGroups([
          [
            {
              key: 'reveal',
              label: '跳转到该标签',
              disabled: busyHere,
              title: '在历史列表里定位到这条提交（不改仓库状态）',
            },
            { key: 'copy', label: '复制标签名' },
          ],
          [
            // 「检出」与「推送」都是「让这个标签起作用」：一个是把工作区切过去，一个是让远端也有
            {
              key: 'checkout',
              label: `检出标签 ${name}`,
              disabled: busyHere,
              title: '会进入游离 HEAD（提交不会属于任何分支）',
            },
            {
              key: 'push',
              label: '推送标签到远端',
              disabled: busyHere || alreadyOnRemote,
              title: alreadyOnRemote ? '远端已经有这个标签了' : 'git push <remote> refs/tags/…',
            },
          ],
          /*
           * 组三：不可逆。v0.3.17（计划第 22 条）把原来的两条入口（删本地 / 删远端）
           * 合成一条 —— 删一个同步标签要点两次、还得记住删过哪边。远端那份由确认框里
           * **默认勾上**的「同时删除远端标签」决定：标签几乎总是同步存在的，只删本地
           * 会在远端留下幽灵标签，下次 fetch 又冒出来。
           *
           * 勾选框的可用性不做在这里：它读的是 `remoteTags`（会随后台刷新变的事实），
           * 抄进菜单项只会在打开菜单那一刻对。判定与说明都在 `DeleteTagModal` 里。
           *
           * key 用 `delete-tag` 而不是 `delete`：`delete` 是本地分支那一条的 key，
           * 两处同名会让 `onPick` 里多一个「按 refKind 分流」的隐式约定。
           */
          [{ key: 'delete-tag', label: `删除标签 ${name}…`, danger: true, disabled: busyHere }],
        ]),
      ];
    }

    if (refKind === 'local') {
      const current = local?.isCurrent === true;
      const hasUpstream = local !== null && local.upstream !== null;
      return [
        head,
        ...withGroups([
          // 组一：只读 / 不改仓库
          [
            { key: 'copy', label: '复制分支名' },
            { key: 'history', label: '查看历史' },
          ],
          /*
           * 组二：对这个分支「做点什么」（切过去 / 拉一下 / 建一个 / 换个名 / 合到当前分支）。
           *
           * 五条并成一组而不是再拆：按计划第 8 条的「能并则并、整份不超过 4 组」，
           * 它们都是「改分支的现状」而非「看」也非「删」；再拆一组只会多一条线。
           * 组内仍按「改得多 → 改坏」排：切换 / 更新最常用，创建无害，
           * 重命名改身份，合并会动工作区内容，压在最末。
           */
          [
            {
              key: 'checkout',
              label: `切换 ${name}`,
              disabled: busyHere || current,
              title: current ? '已经在这个分支上' : `git switch ${name}`,
            },
            {
              key: 'update',
              label: `更新 ${name}`,
              disabled: busyHere || !hasUpstream,
              title: hasUpstream ? '从上游快进，不用切过去' : '这个分支还没有上游',
            },
            { key: 'new-branch', label: '创建分支…', disabled: busyHere },
            { key: 'rename', label: `重命名 ${name}…`, disabled: busyHere },
            mergeItem,
          ],
          // 组三：不可逆
          [
            {
              key: 'delete',
              label: `删除 ${name}…`,
              danger: true,
              disabled: busyHere || current,
              title: current ? '不能删除当前正在使用的分支' : undefined,
            },
          ],
        ]),
      ];
    }

    return [
      head,
      ...withGroups([
        [
          { key: 'copy', label: '复制分支名' },
          { key: 'history', label: '查看历史' },
        ],
        [
          {
            key: 'checkout',
            label: `检出 ${name}`,
            disabled: busyHere,
            title: '本地没有同名分支时会自动建一个跟踪分支',
          },
          // v0.1.0：远端分支同样可以合到当前分支（合的是本地已有的 `refs/remotes/...`）
          mergeItem,
        ],
        /*
         * 组三：不可逆。删远端引用 git 不给 undo —— 本地没有同名副本时，
         * 那些提交就只剩 reflog / 别的克隆里那点残影，所以单独一组并压警示色。
         */
        [
          {
            key: 'delete-remote',
            label: `删除 ${name}…`,
            danger: true,
            disabled: busyHere || remoteSplit === null,
            // busy 时不给 title：其余被 busy 禁用的项都不带原因（`FloatingMenu` 的既定口径）
            title: busyHere
              ? undefined
              : remoteSplit === null
                ? '这个引用名拆不出远端和分支'
                : `git push ${remoteSplit.remote} --delete ${remoteSplit.branch}`,
          },
        ],
      ]),
    ];
  })();

  return (
    <FloatingMenu
      anchor={{ kind: 'point', x, y }}
      className="menu menu-ctx"
      /*
       * v0.1.0：268 → 300。
       *
       * 加进来的「合并 feat/user-profile 到 main…」是**这个菜单里最长的文案**，
       * 268px 下会折成两行（或把分支名截断）—— 而这句话里最该看清的恰恰是
       * 末尾那个「合到哪儿」。宽度让给这一行，其它项本来也用不满。
       */
      width={300}
      items={items}
      onClose={onClose}
      onPick={(key) => {
        onClose();
        switch (key) {
          case 'copy':
            void copy(refKind === 'tag' ? '标签名' : '分支名');
            return;
          case 'reveal':
            void revealCommit(
              branches.tags.find((tag) => tag.name === name)?.commitHash ?? '',
              name,
            );
            return;
          case 'history':
            setFilter({
              kind: refKind === 'tag' ? 'tag' : refKind,
              name,
              hash: (refKind === 'remote' ? remote?.commitHash : local?.commitHash) ?? '',
            });
            return;
          case 'merge':
            // 只开确认弹窗：真正的 `git merge` 在弹窗里那一步（带预览与冲突提示）
            setOverlay({ kind: 'mergeBranch', name, remote: refKind === 'remote' });
            return;
          case 'checkout':
            if (refKind === 'tag') {
              void checkoutTag(name);
            } else if (refKind === 'local') {
              void checkout(name);
            } else {
              void checkoutRemote(name);
            }
            return;
          case 'update':
            void updateBranch(name);
            return;
          case 'new-branch':
            /*
             * v0.3.2：基点就是**被右键的这个分支**，不是当前 HEAD。
             * 走 `'newBranch'` 会让弹窗默认选当前分支 —— 用户在 `dev` 上点「创建分支…」，
             * 界面却写着「基于 main 创建」，等于把一个错误的来源说得言之凿凿。
             */
            setOverlay({ kind: 'newBranchFrom', from: name });
            return;
          case 'rename':
            setOverlay({ kind: 'renameBranch', name });
            return;
          case 'delete':
            setOverlay({ kind: 'deleteBranch', name });
            return;
          case 'delete-remote':
            if (remoteSplit !== null) {
              setOverlay({
                kind: 'deleteRemoteBranch',
                ref: name,
                remote: remoteSplit.remote,
                branch: remoteSplit.branch,
              });
            }
            return;
          case 'push':
            void pushTag(name);
            return;
          case 'delete-tag':
            // v0.3.17：只开确认弹窗；「远端那一份要不要一起删」在弹窗里勾
            setOverlay({ kind: 'deleteTag', name });
            return;
          default:
            return;
        }
      }}
    />
  );
}
