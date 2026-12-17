/**
 * 历史列表的提交行右键菜单（v0.7，按同类客户端布局的菜单裁成 11 项）。
 *
 * | 菜单项 | 落地方式 | 说明 |
 * |---|---|---|
 * | 复制日志 | `get_commit_detail` → `copyText` | 只复制提交说明（标题 + 正文），不带 hash / 作者 / 时间（只读，不随 busy 禁用） |
 * | 创建分支… | `overlay: newBranchAt` | 以这个提交为基点建分支并切过去 |
 * | 创建标签… | `overlay: newTag` | 标签，名字在这里输入 |
 * | 创建补丁… | `pickFolder` → `create_patch` | 选目录后立刻导出，不再弹第二个框 |
 * | 回滚此提交… | `overlay: confirmHistory` | `git revert --no-edit`（历史不改写） |
 * | 重置 <分支> 到此版本… | `overlay: resetCommit` | `git reset --mixed/--hard`，弹窗里选模式 |
 * | 修改提交信息… | `overlay: amendMessage` | HEAD 恒可用；更早的提交只有**未推送**才可用（改写会重写后缀） |
 * | 压缩提交 | 恒禁用 | 需要交互式 rebase，zgit 没做 |
 * | 检出提交… | `overlay: confirmHistory` | 结果是游离 HEAD |
 * | 拣选到当前分支… | 同上 | `git cherry-pick` |
 * | 合并… | 同上 | `git merge` |
 * | 变基… | 同上 | `git rebase` |
 *
 * 会改工作区的 5 个动作（回滚 / 检出 / 拣选 / 合并 / 变基）统一走 `confirmHistory`：
 * 确认弹窗还负责在冲突后留在原地说明「去终端解决 / 放弃」，所以不能用只给一次出口的
 * `ConfirmModal`。v0.3.1 起「重置」单独走 `resetCommit`（要选 Mixed / Hard）。
 */
import type { ReactElement } from 'react';

import { copyText } from '../lib/clipboard';
import { formatCommitLog } from '../lib/commitLog';
import { pickFolder } from '../lib/folder';
import { getCommitDetail } from '../lib/ipc';
import { isBusyFor, isHeadCommit, useAppStore } from '../store';
import { FloatingMenu, withGroups, type MenuItem } from './FloatingMenu';

export interface CommitContextMenuProps {
  /** 鼠标位置（视口坐标） */
  x: number;
  y: number;
  /** 右键命中的提交（完整 hash） */
  hash: string;
  /**
   * 多选提交列表（**列表行序：新 → 旧**）。
   *
   * 缺失或只有一条时走原来的单提交菜单（项、文案、overlay 形状都保持不变）；
   * 多于一条时切多选菜单：只保留支持批量的项，单提交语义的项直接隐藏。
   */
  hashes?: string[];
  onClose: () => void;
}

export function CommitContextMenu({ x, y, hash, hashes, onClose }: CommitContextMenuProps): ReactElement {
  const log = useAppStore((state) => state.log);
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const busy = useAppStore((state) => state.busy);
  const activeTab = useAppStore((state) => state.activeTab);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const createPatchAt = useAppStore((state) => state.createPatchAt);

  const busyHere = isBusyFor(busy, activeTab);
  const short = hash.slice(0, 7);
  const commit = log.find((item) => item.hash === hash) ?? null;
  const message = commit?.msg ?? '';
  /**
   * 菜单头部：消息太长会把菜单撑宽，截 20 个**字符**（同类客户端也是这个长度）。
   *
   * 用 `Array.from` 按码点切而不是 `String.prototype.slice`：后者按 UTF-16 code unit 切，
   * 第 20 位正好落在 emoji 上时会把代理对切成半个字符，界面上变成一个方块。
   */
  const targetList = hashes !== undefined && hashes.length > 1 ? hashes : [hash];
  const multi = targetList.length > 1;
  const count = targetList.length;
  const chars = Array.from(message);
  const preview = chars.length > 20 ? `${chars.slice(0, 20).join('')}…` : message;
  const header = multi ? `已选 ${count} 条提交` : preview === '' ? `提交 ${short}` : `提交 ${short} · ${preview}`;

  // HEAD 判定见 `isHeadCommit`：`repo.headHash` 是短 hash，不能和完整 hash 直接比
  const isHead = isHeadCommit(repo, branches, hash);
  /*
   * 非 HEAD 的提交能不能改：只有「还没推送到上游」的才放行。
   * 改写会重写它之后的所有提交，已推送的话本地和远端直接分叉。
   * `commit` 为 null（列表还没加载完）时按未推送处理，让后端去兜底报错。
   */
  const unpushed = commit === null || commit.unpushed;
  const currentBranch = branches.local.find((branch) => branch.isCurrent)?.name ?? repo?.currentBranch ?? 'HEAD';
  /*
   * 批量「压缩提交」的前端预判（后端还会再验一遍）：
   * 选中的必须是一段**连续**的行、每条都未推送、最新一条是当前 HEAD，
   * 且父子关系首尾相接、最早一条有父提交（根提交段走不了 reset --soft）。
   * 任何一条不满足就把菜单项灰掉 —— 而不是让用户点下去再吃一个报错。
   */
  const byHash = new Map(log.map((item) => [item.hash, item]));
  const squashable = ((): boolean => {
    if (targetList.length < 2) {
      return false;
    }
    const indexes = targetList.map((item) => log.findIndex((entry) => entry.hash === item));
    if (indexes.some((index) => index < 0)) {
      return false;
    }
    for (let i = 1; i < indexes.length; i += 1) {
      if (indexes[i] !== (indexes[i - 1] ?? -2) + 1) {
        return false;
      }
    }
    if (!isHeadCommit(repo, branches, targetList[0] ?? '')) {
      return false;
    }
    for (const item of targetList) {
      const row = byHash.get(item);
      if (row === undefined || !row.unpushed) {
        return false;
      }
    }
    for (let i = 0; i < targetList.length - 1; i += 1) {
      const newer = byHash.get(targetList[i] ?? '');
      if (newer === undefined || newer.parents.length !== 1 || newer.parents[0] !== targetList[i + 1]) {
        return false;
      }
    }
    const oldest = byHash.get(targetList[targetList.length - 1] ?? '');
    return oldest !== undefined && oldest.parents.length > 0;
  })();

  /*
   * v0.3.17（计划第 8 条）：三组，分隔线交给 `withGroups`。
   *
   * | 组 | 内容 | 为什么 |
   * |---|---|---|
   * | 一 | 创建分支 / 标签 / 补丁 | 在这个提交上「新建东西」，不改历史 |
   * | 二 | 回滚 · 重置 · 修改信息 · 压缩（灰） | 改写当前分支（回滚虽落在这一组，仍是唯一红色） |
   * | 三 | 检出 · 拣选 · 合并 · 变基 | 把这条提交的改动搬来搬去 |
   *
   * 「检出提交…」从组二挪到组三（本条的唯一一处**换组**）：「检出」不改这条提交，
   * 它只是把工作区挪过去 —— 和拣选 / 合并 / 变基一样是「搬动」，不是「改写」。
   * 组内的相对顺序没动，所以两组各自仍然读得通。
   */
  const items: MenuItem[] = multi
    ? [
        { key: 'head', label: header, group: true },
        ...withGroups([
          /* 组〇：只读的「拿走一份」—— 不随 busy 禁用 */
          [
            {
              key: 'copy-log',
              label: `复制 ${count} 条日志`,
              title: '按列表顺序复制每条提交的说明文字（不含 hash / 作者 / 时间）',
            },
          ],
          /* 组一：导出补丁（只往磁盘写文件，不改仓库） */
          [
            {
              key: 'patch',
              label: '创建补丁…',
              disabled: busyHere,
              title: `选一个目录，把选中的 ${count} 条提交导出成补丁`,
            },
          ],
          /* 组二：改写当前分支 —— 批量回滚按行序（新 → 旧）生成反向提交 */
          [
            {
              key: 'revert',
              label: `回滚这 ${count} 条提交…`,
              disabled: busyHere,
              title: '按从新到旧的顺序为每条提交生成反向提交（不改写历史）',
            },
            {
              key: 'squash',
              label: `压缩 ${count} 条提交…`,
              disabled: busyHere || !squashable,
              title: squashable
                ? `把这 ${count} 条提交合并成一条新提交（会改写历史）`
                : '只能压缩连续、未推送且最新一条是当前 HEAD 的非初始提交',
            },
          ],
          /* 组三：把选中的提交搬到当前分支 —— 按行序倒序（旧 → 新）依次拣选 */
          [
            {
              key: 'cherry-pick',
              label: `拣选 ${count} 条提交到当前分支…`,
              disabled: busyHere,
              title: '按从旧到新的顺序把每条提交的改动复制成当前分支上的新提交',
            },
          ],
        ]),
      ]
    : [
        { key: 'head', label: header, group: true },
        ...withGroups([
          /* 组〇：只读的「拿走一份」（v0.4.0）—— 不改任何东西，所以**不随 busy 禁用** */
          [
            {
              key: 'copy-log',
              label: '复制日志',
              title: '只复制提交说明文字（标题 + 正文），不带 hash / 作者 / 时间',
            },
          ],
          /* 组一：在这个提交上「新建东西」（不改历史） */
          [
            { key: 'new-branch', label: '创建分支…', disabled: busyHere, title: '以这个提交为基点建一个分支，并立即切过去' },
            { key: 'new-tag', label: '创建标签…', disabled: busyHere, title: '打一个标签，只指向这个提交' },
            { key: 'patch', label: '创建补丁…', disabled: busyHere, title: '选一个目录，把这条提交导出成 .patch' },
          ],
          /* 组二：改写当前分支（会动历史 / 工作区） */
          [
            {
              key: 'revert',
              label: '回滚此提交…',
              disabled: busyHere,
              title: '生成一条反向提交来抵消它（不改写历史）',
            },
            {
              key: 'reset',
              label: `重置 ${currentBranch} 到此版本…`,
              danger: true,
              disabled: busyHere,
              // v0.3.1：不再是「硬重置」—— 弹窗里可选 Mixed（保留改动）/ Hard（放弃改动）
              title: '把当前分支的 HEAD 指到这个提交，可选择是否保留本地改动',
            },
            {
              key: 'amend',
              label: '修改提交信息…',
              disabled: busyHere || !(isHead || unpushed),
              title: isHead
                ? '改写这条提交的说明文字'
                : unpushed
                  ? '改写这条提交的说明文字（会重写它之后的所有提交）'
                  : '只能改最新提交，或还没推送到上游的提交',
            },
            {
              key: 'squash',
              label: '压缩提交',
              disabled: true,
              title: '需要交互式 rebase，暂不支持',
            },
          ],
          /* 组三：把这条提交「搬到」别处去（不改写它自己） */
          [
            {
              key: 'checkout',
              label: '检出提交…',
              disabled: busyHere,
              title: '会进入游离 HEAD（提交不会属于任何分支）',
            },
            {
              key: 'cherry-pick',
              label: '拣选到当前分支…',
              disabled: busyHere,
              title: '把这个提交的改动复制成当前分支上的一条新提交',
            },
            { key: 'merge', label: '合并…', disabled: busyHere, title: '把这个提交合并进当前分支' },
            {
              key: 'rebase',
              label: '变基…',
              danger: true,
              disabled: busyHere,
              title: '把当前分支的本地提交挪到这个提交之上（hash 会变）',
            },
          ],
        ]),
      ];

  return (
    <FloatingMenu
      anchor={{ kind: 'point', x, y }}
      className="menu menu-ctx"
      width={286}
      items={items}
      onClose={onClose}
      onPick={(key) => {
        onClose();
        switch (key) {
          case 'copy-log':
            /*
             * 正文只在详情接口里（列表的 `%s` 只有首行），所以要真发一次请求。
             * 用户是**显式点了菜单**才发起的，不是后台轮询 —— 一次 `git show` 完全可以接受。
             * 拿不到详情（刚被 gc / 网络盘掉线）时退回列表里的首行：能复制一条消息，
             * 比让菜单项无声失败强。
             *
             * 多选：按列表行序逐条取正文，条目之间空一行拼接；列表里找不到的提交跳过。
             */
            void (async () => {
              const path = repo?.path ?? '';
              if (multi) {
                const parts = await Promise.all(
                  targetList.map(async (targetHash) => {
                    const item = log.find((entry) => entry.hash === targetHash) ?? null;
                    if (item === null) {
                      return null;
                    }
                    let body = '';
                    if (path !== '') {
                      try {
                        body = (await getCommitDetail(path, targetHash)).body;
                      } catch {
                        body = '';
                      }
                    }
                    return formatCommitLog(item, body);
                  }),
                );
                const texts = parts.filter((part): part is string => part !== null);
                if (texts.length === 0) {
                  useAppStore.getState().pushToast('warn', '复制失败', '选中的提交不在当前列表里');
                  return;
                }
                const ok = await copyText(texts.join('\n\n'));
                if (ok) {
                  useAppStore.getState().pushToast('info', `已复制 ${texts.length} 条日志`, `已选 ${texts.length} 条提交`);
                } else {
                  useAppStore.getState().pushToast('warn', '复制失败', '剪贴板被占用，选中文字手动复制吧');
                }
                return;
              }
              let body = '';
              if (path !== '') {
                try {
                  body = (await getCommitDetail(path, hash)).body;
                } catch {
                  body = '';
                }
              }
              if (commit === null) {
                useAppStore.getState().pushToast('warn', '复制失败', '这条提交不在当前列表里');
                return;
              }
              const ok = await copyText(formatCommitLog(commit, body));
              if (ok) {
                useAppStore.getState().pushToast('info', '已复制日志', `${short} · ${commit.msg}`);
              } else {
                useAppStore.getState().pushToast('warn', '复制失败', '剪贴板被占用，选中文字手动复制吧');
              }
            })();
            return;
          case 'new-branch':
            setOverlay({ kind: 'newBranchAt', base: hash });
            return;
          case 'new-tag':
            setOverlay({ kind: 'newTag', rev: hash, shortHash: short });
            return;
          case 'patch':
            // 选目录这一步本身就是「弹窗」，选完直接执行，不再多套一层确认
            void pickFolder('选择补丁保存目录').then((dir) => {
              if (dir === null) {
                return;
              }
              void createPatchAt(multi ? targetList : [hash], dir);
            });
            return;
          case 'amend':
            setOverlay({ kind: 'amendMessage', hash, message });
            return;
          case 'revert':
            if (multi) {
              // 行序就是「新 → 旧」，回滚必须从最新那条开始减，否则后面的反向提交会冲突
              setOverlay({ kind: 'confirmHistory', action: 'revert', hash: targetList[0] ?? hash, hashes: targetList });
            } else {
              setOverlay({ kind: 'confirmHistory', action: 'revert', hash });
            }
            return;
          case 'reset':
            // v0.3.1：重置有自己的弹窗（要选 Mixed / Hard），`msg` 让弹窗能写清「移动到哪儿」
            setOverlay({ kind: 'resetCommit', hash, msg: message });
            return;
          case 'checkout':
            setOverlay({ kind: 'confirmHistory', action: 'checkout', hash });
            return;
          case 'cherry-pick':
            if (multi) {
              // 拣选按「旧 → 新」依次放上去（行序倒过来），否则后面的提交会缺前置改动
              setOverlay({
                kind: 'confirmHistory',
                action: 'cherryPick',
                hash,
                hashes: [...targetList].reverse(),
              });
            } else {
              setOverlay({ kind: 'confirmHistory', action: 'cherryPick', hash });
            }
            return;
          case 'merge':
            setOverlay({ kind: 'confirmHistory', action: 'merge', hash });
            return;
          case 'rebase':
            setOverlay({ kind: 'confirmHistory', action: 'rebase', hash });
            return;
          case 'squash': {
            if (!multi) {
              return;
            }
            // 默认文案按「旧 → 新」拼每条的首行，交给弹窗后用户可改
            const prefill = [...targetList]
              .reverse()
              .map((item) => byHash.get(item)?.msg ?? '')
              .filter((line) => line !== '')
              .join('\n');
            setOverlay({ kind: 'squashCommits', hashes: targetList, message: prefill });
            return;
          }
          default:
            // 组标题不可点（group），不会走到这里
            return;
        }
      }}
    />
  );
}
