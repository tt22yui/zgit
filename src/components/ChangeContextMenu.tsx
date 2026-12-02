/**
 * 变更列表右键菜单（v0.3 D-09 / D-10 / D-11；v0.3.0 加目录模式；v0.3.17 加「忽略该目录」）。
 *
 * 两套作用域，菜单长相不同：
 *
 * - **文件行**（`isDir=false`）：动作作用于「当前选中的那批文件」，
 *   忽略子菜单给「该文件 / 该文件所在的那一层目录 / 该后缀」；
 *   第一组是「打开目录 / 打开文件」（用系统程序打开，不改任何 git 状态）；
 * - **目录行**（`isDir=true`）：动作作用于「该目录下所有变更文件」（含子目录），
 *   忽略子菜单给「该目录」，另外多出「打开目录 / 复制路径」。
 *   目录本身永远不进 `sel`，所以这里按路径前缀自己展开。
 *
 * v0.3.17（计划第 17 条）：「忽略」子菜单里三条作用域必须一眼分清 —— 每条都带上
 * **作用对象的名字**（`该文件 b.ts` / `该目录 src/` / `后缀为 .ts 的文件`）。
 * 只写「该文件 / 该目录」也行，但加上名字才能答出「这个目录到底指哪一层」。
 *
 * 为什么目录模式不做「逐项勾选」：目录行是折叠开关，不是可选中的实体；
 * 让它参与多选会让批量动作拿到一个不存在的路径（`DirRow` 的注释里写过这条）。
 *
 * `path === ''` 是根行的哨兵，表示整个仓库：此时「忽略」不可用（忽略仓库根没有意义），
 * 其他动作照常作用于全部变更文件。
 */
import type { ReactElement } from 'react';

import { copyText } from '../lib/clipboard';
import { menuExts, useAppStore, type ChangePaneKey } from '../store';
import { FloatingMenu, withGroups, type MenuItem } from './FloatingMenu';

/**
 * 路径末段（`src/deep/b.ts` → `b.ts`）。
 *
 * 菜单项文案只放末段：`.menu-ctx` 没有省略号样式（`.mi-main` 只给了 `min-width: 0`），
 * 一条几十个字符的相对路径会把整个子菜单撑宽；完整路径放 `title` 里，
 * 悬停能看到，需要复制时还有「复制路径」。
 */
function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  const index = clean.lastIndexOf('/');
  return index < 0 ? clean : clean.slice(index + 1);
}

/**
 * 上一层目录（`src/deep/b.ts` → `src/deep`；仓库根下的文件 → `''`）。
 *
 * 文件行右键时「忽略该目录」作用的就是这一层 —— 不是所有选中文件的公共父目录：
 * 菜单里的 `path` 永远是**右键命中的那一行**，忽略又是不可撤销的破坏性动作，
 * 按「用户点在哪」取值比按「选了多少」取值更难出意外。
 */
function parentDir(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  const index = clean.lastIndexOf('/');
  return index <= 0 ? '' : clean.slice(0, index);
}

export interface ChangeContextMenuProps {
  /** 鼠标位置（视口坐标） */
  x: number;
  y: number;
  /** 右键命中的那一行（文件路径；目录行时是该目录的相对路径，根行为空串） */
  path: string;
  /** v0.3.0：命中的是目录行 → 动作作用于该目录下所有变更文件 */
  isDir?: boolean;
  /**
   * v0.3.1：右键发生在哪个框。
   *
   * `status.changes` 是两个框共用的全量，`staged` 决定归属；不按它过滤就会出现
   * 「已暂存框里显示 2 个文件、菜单却说 5 个」（把未暂存框的也算进来了）。
   */
  pane?: ChangePaneKey;
  onClose: () => void;
}

export function ChangeContextMenu({
  x,
  y,
  path,
  isDir = false,
  pane,
  onClose,
}: ChangeContextMenuProps): ReactElement {
  const status = useAppStore((state) => state.status);
  const repo = useAppStore((state) => state.repo);
  const sel = useAppStore((state) => state.sel);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const stageSelected = useAppStore((state) => state.stageSelected);
  const stashSelected = useAppStore((state) => state.stashSelected);
  const ignoreFile = useAppStore((state) => state.ignoreFile);
  const ignoreExts = useAppStore((state) => state.ignoreExts);
  const ignoreDir = useAppStore((state) => state.ignoreDir);
  const openInShell = useAppStore((state) => state.openInShell);
  const pushToast = useAppStore((state) => state.pushToast);

  const changes = status?.changes ?? [];
  const isRoot = isDir && path === '';
  /*
   * SVN 下这个菜单只留「看 / 复制 / 放进待提交」：
   * - 贮藏 / 忽略 / 放弃三条**背后都是 git 命令**（`stash_push_paths` / `ignore_paths` /
   *   `restore`），在工作副本上点了只会弹出 git 报错。svn 的忽略要写 `svn:ignore` 属性，
   *   本轮后端没有这条能力，所以入口整颗不渲染 —— 不留「点了报错」的假按钮；
   * - 「暂存」在 svn 里是客户端影子清单（`stageSvn`），不跑任何命令，照旧保留。
   */
  const isSvn = repo?.vcs === 'svn';

  /**
   * 只看**本框**的文件：`staged` 就是框的归属。
   *
   * 不传 `pane` 时不过滤（老调用点 / 单框场景），保持向后兼容。
   */
  const scoped =
    pane === undefined ? changes : changes.filter((change) => change.staged === (pane === 'staged'));

  /**
   * 这批动作作用在哪些文件上。
   *
   * 目录模式按路径前缀展开（含子目录）；空串 = 根行 = 本框全部。
   * 文件模式保持原口径：以 `sel` 为准，选中为空时退化成「就是右键这一条」。
   */
  const files = isDir
    ? scoped.filter(
        (change) =>
          isRoot || change.path === path || change.path.startsWith(`${path}/`),
      )
    : scoped.filter((change) => sel.includes(change.path));
  const count = isDir ? files.length : files.length === 0 ? 1 : files.length;
  const allStaged = files.length > 0 && files.every((change) => change.staged);

  // 扩展名：去重、最多 3 个、没有扩展名的不生成（`menuExts` 是唯一实现）
  const exts =
    files.length > 0
      ? menuExts(files)
      : (() => {
          const single = path.toLowerCase();
          const index = single.lastIndexOf('.');
          return index > 0 ? [single.slice(index)] : [];
        })();

  const copy = async (what: string, value: string): Promise<void> => {
    const ok = await copyText(value);
    if (ok) {
      pushToast('info', `已复制${what}`, value);
    } else {
      pushToast('warn', '复制失败', '剪贴板被占用，选中文字手动复制吧');
    }
  };

  /** 绝对路径：仓库路径 + 相对路径（剥掉可能存在的尾部分隔符）。 */
  const absolute = (relative: string): string => {
    const root = (repo?.path ?? '').replace(/[\\/]+$/, '');
    return relative === '' ? root : `${root}/${relative}`;
  };

  /**
   * 文件行「忽略该目录」作用的那一层（v0.3.17）。
   *
   * 只算一次：`items` 里文案 / 禁用 / tooltip 三处都要用，各算一遍迟早不一致。
   * 空串 = 仓库根（`a.ts` 这种根下文件），此时没有「上一层目录」可言 —— 禁用。
   */
  const parent = isDir ? '' : parentDir(path);

  /*
   * v0.3.17（计划第 8 条）：分组成了数据，分隔线由 `withGroups` 插，不再手写 `sep-*`。
   *
   * 组序照「看得多 → 改得多 → 改坏」：
   * - 目录行 3 组：查看与复制 → 这个目录的主用途（暂存 / 忽略 / 贮藏）→ 放弃（不可逆）；
   * - 文件行 3 组：查看与打开 → 这个文件的主用途 → 放弃（不可逆）。
   *
   * **文件行的「查看与打开」只有「打开目录 / 打开文件」两项**，没有目录行那组里的
   * 「复制路径」：变更列表的文件行从来没有复制入口（计划第 4 条加的是右侧「文件清单」
   * 的菜单 `DetailFileContextMenu`）。这里补的是「不离开 App 就能看到这个文件」这一层，
   * 两项都走既有 `openInShell`（`dir` / `openFile`），不发任何写命令。
   */
  const scope = isDir ? '' : '选中';
  const stageItem: MenuItem = {
    key: 'stage',
    label: allStaged ? `取消暂存 ${count} 个${scope}文件` : `添加 ${count} 个${scope}文件至「待提交」`,
    disabled: isDir ? count === 0 : undefined,
  };
  const stashItem: MenuItem = {
    key: 'stash',
    // 「文件上的更改」/「选中文件的更改」两种口径，别硬套一个模板
    label: isDir ? `贮藏 ${count} 个文件上的更改` : `贮藏 ${count} 个选中文件的更改`,
    disabled: isDir ? count === 0 : undefined,
    title: isDir && count === 0 ? '这个目录下没有待处理的更改' : undefined,
  };

  const items: MenuItem[] = isDir
    ? withGroups([
        // 组一：查看与复制（无副作用）
        [
          {
            key: 'reveal',
            /*
             * 文案与文件行、详情面板统一成「打开目录」（2026-11-30）：三处本来都是
             * 「用文件管理器打开某个目录」，各叫一套（在资源管理器中显示 / 打开所在目录）
             * 只会让人以为是不同的能力。动词 + 对象两个词，看菜单时不用读完。
             */
            label: '打开目录',
            title: isRoot ? '在文件管理器中打开仓库根目录' : `打开 ${path}`,
          },
          {
            key: 'copy',
            label: '复制路径',
            sub: true,
            children: [
              { key: 'copy-rel', label: '相对路径', disabled: isRoot },
              { key: 'copy-abs', label: '绝对路径' },
            ],
          },
        ],
        // 组二：这个目录的主用途 —— 批量挪暂存区 / 忽略整棵子树 / 贮藏
        // （svn：忽略与贮藏都是 git 独占动作，整组只剩「暂存」一项，见上面 `isSvn`）
        [
          stageItem,
          ...(isSvn
            ? []
            : ([
                {
                  key: 'ignore',
                  label: '忽略',
                  sub: true,
                  // 忽略仓库根没有意义（等于把整个仓库加进 .gitignore）
                  disabled: isRoot,
                  title: isRoot ? '请对具体目录操作' : undefined,
                  children: [
                    // v0.3.17：作用域写进文案（带名字），与文件行的三条互不混淆
                    {
                      key: 'ignore-dir',
                      label: `该目录 ${baseName(path)}/ 并停止跟踪`,
                      title: isRoot ? '请对具体目录操作' : `把 /${path}/ 写进 .gitignore`,
                    },
                  ],
                },
                stashItem,
              ] as MenuItem[])),
        ],
        // 组三：不可逆，单独成组并置底（danger）。svn 的「放弃」也走 git restore，整组不渲染
        ...(isSvn
          ? []
          : [
              [
                {
                  key: 'discard',
                  label: `放弃 ${count} 个文件的更改…`,
                  danger: true,
                  disabled: count === 0,
                  title: count === 0 ? '这个目录下没有待处理的更改' : '这些文件的改动会全部丢弃',
                },
              ] as MenuItem[],
            ]),
      ])
    : withGroups([
        // 组一：查看与打开（无副作用）—— 只有文件行才有这一组，目录行见上面那支
        [
          {
            key: 'reveal-parent',
            label: '打开目录',
            // 根下的文件没有「上一层目录」可言，此时打开仓库根目录（与目录行根行同一句文案）
            title: parent === '' ? '在文件管理器中打开仓库根目录' : `打开 ${parent}`,
          },
          {
            key: 'open-file',
            label: '打开文件',
            title: `用系统默认程序打开 ${baseName(path)}`,
          },
        ],
        // 组二：这个文件的主用途（暂存 / 忽略 / 贮藏）—— svn 下只剩暂存
        [
          stageItem,
          ...(isSvn
            ? []
            : ([
                {
                  key: 'ignore',
                  label: '忽略',
                  sub: true,
                  children: [
                    {
                      key: 'ignore-one',
                      label: `该文件 ${baseName(path)} 并停止跟踪`,
                      title: `把 /${path} 写进 .gitignore`,
                    },
                    /*
                     * v0.3.17：文件行也能忽略「它所在的那一层目录」。
                     *
                     * 为什么按 `path` 而不是 `sel` 取父目录：`path` 是右键命中的那一行，
                     * 忽略不可撤销，作用域跟着鼠标走比跟着选择集走更难出意外（见 `parentDir`）。
                     * 仓库根下的文件没有「上一层目录」可言 —— 那等于忽略整个仓库，禁用。
                     */
                    {
                      key: 'ignore-parent',
                      label:
                        parent === ''
                          ? '该目录并停止跟踪'
                          : `该目录 ${baseName(parent)}/ 并停止跟踪`,
                      disabled: parent === '',
                      title:
                        parent === ''
                          ? '这条文件在仓库根目录 · 请对具体子目录操作'
                          : `把 /${parent}/ 写进 .gitignore`,
                    },
                    ...exts.map<MenuItem>((ext) => ({
                      key: `ignore-ext:${ext}`,
                      label: `后缀为 ${ext} 的文件并停止跟踪`,
                    })),
                  ],
                },
                stashItem,
              ] as MenuItem[])),
        ],
        // 组三：不可逆，单独成组并置底（danger）。svn 下整组不渲染（放弃走 git restore）
        ...(isSvn
          ? []
          : [
              [
                {
                  key: 'discard',
                  label: `放弃 ${count} 个选中文件的更改…`,
                  danger: true,
                },
              ] as MenuItem[],
            ]),
      ]);

  return (
    <FloatingMenu
      anchor={{ kind: 'point', x, y }}
      className="menu menu-ctx"
      width={236}
      items={items}
      onClose={onClose}
      onPick={(key) => {
        onClose();
        const paths = files.map((change) => change.path);

        if (key === 'discard') {
          // 两种模式都只传「这批文件」：目录模式已经按前缀展开过了
          setOverlay({ kind: 'confirmDiscard', files: paths });
          return;
        }
        if (key === 'stash') {
          void stashSelected(isDir ? paths : undefined);
          return;
        }
        if (key === 'stage') {
          void stageSelected(isDir ? paths : undefined);
          return;
        }
        if (key === 'ignore-dir') {
          // 目录行：忽略这一层（后端判目录 → 写 `<dir>/`）
          void ignoreDir(path);
          return;
        }
        if (key === 'ignore-one') {
          void ignoreFile(path);
          return;
        }
        if (key === 'ignore-parent') {
          // 文件行：忽略它所在的那一层目录（根目录已禁用，这里兜一次底）
          if (parent !== '') {
            void ignoreDir(parent);
          }
          return;
        }
        if (key.startsWith('ignore-ext:')) {
          void ignoreExts([key.slice('ignore-ext:'.length)]);
          return;
        }
        if (key === 'reveal-parent') {
          // 文件行：打开它所在的目录；根下的文件（`parent === ''`）退化成仓库根
          void openInShell('dir', parent === '' ? undefined : parent);
          return;
        }
        if (key === 'open-file') {
          // 文件行：用系统默认程序打开这个文件本身（后端 `openFile` 按文件判存在性）
          void openInShell('openFile', path);
          return;
        }
        if (key === 'reveal') {
          void openInShell('dir', isRoot ? undefined : path);
          return;
        }
        if (key === 'copy-rel') {
          void copy('相对路径', path);
          return;
        }
        if (key === 'copy-abs') {
          void copy('绝对路径', absolute(path));
        }
      }}
    />
  );
}
