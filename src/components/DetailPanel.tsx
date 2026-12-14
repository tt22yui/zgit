/**
 * E 区：详情面板（提交 / 贮藏 / 变更三分支，S-25）。
 *
 * 互斥规则（PRD §6.3）：`stash !== null` 时优先渲染贮藏，即使 `commit` 仍指向某条提交。
 * 初始提交（无父提交）显示「（初始提交）」；父提交可点击跳转。
 *
 * v0.3.20：文件清单的**行组件**搬去了 `./FileRow`，与左侧变更列表**共用同一颗**
 * （`FileRow` / `DirRow`）—— 在这之前两处是两份长得一样的实现，v0.3.18 / v0.3.19 各改
 * 一轮都是先改一边、再照着抄另一边，用户看到的仍是「详情那行不像文件行」。这里只剩
 * 「场景差异」：类名 `d-file` / 不画引导线 / 单击即开比对 / `scope` `emph` `tag` 三个标记。
 */
import { useMemo, useState, type ReactElement } from 'react';

import { clipMsg, clipTip } from '../lib/clip';
import { isClampedY } from '../lib/ellipsis';
import { buildRefChips, ORPHANED_TIP } from '../lib/refs';
import { fullTime } from '../lib/time';
import { isBusyFor, useAppStore } from '../store';
import type { FileChange } from '../lib/types';
import { CommitBox } from './CommitBox';
import { DetailFileContextMenu } from './DetailFileContextMenu';
import { DirRow, displayPath, FileRow } from './FileRow';
import { FilePreview } from './FilePreview';
import { IconArchive, IconCommit, IconFlat, IconTree } from './Icons';
import { tip } from './Tooltip';

/**
 * 把文件按「所在目录」分组（v0.3.17 散条完整版：详情面板的树状视图）。
 *
 * 只分**一层**（目录 → 它的文件），不做无限嵌套：详情里的文件清单通常十来条，
 * 再深的树读者也不会去点。根目录下的文件用空串作 `dir`（直接平铺、不画目录行）。
 * 顺序按「首次出现」保持稳定 —— 与后端给的顺序一致，不额外排序。
 */
function groupFilesByDir(
  files: readonly FileChange[],
): Array<{ dir: string; files: FileChange[] }> {
  const groups: Array<{ dir: string; files: FileChange[] }> = [];
  for (const file of files) {
    const at = file.path.lastIndexOf('/');
    const dir = at < 0 ? '' : file.path.slice(0, at);
    const existing = groups.find((group) => group.dir === dir);
    if (existing === undefined) {
      groups.push({ dir, files: [file] });
    } else {
      existing.files.push(file);
    }
  }
  return groups;
}

/** 合计 `+N -M`（null 参与求和时跳过，全部为 null 时显示 `+? -?`）。 */
function sumStat(files: readonly FileChange[]): string {
  let add = 0;
  let del = 0;
  let addUnknown = false;
  let delUnknown = false;
  let addKnown = false;
  let delKnown = false;
  for (const file of files) {
    if (file.add === null) {
      addUnknown = true;
    } else {
      addKnown = true;
      add += file.add;
    }
    if (file.del === null) {
      delUnknown = true;
    } else {
      delKnown = true;
      del += file.del;
    }
  }
  const addText = addUnknown && !addKnown ? '+?' : addUnknown ? `+${add}?` : `+${add}`;
  const delText = delUnknown && !delKnown ? '-?' : delUnknown ? `-${del}?` : `-${del}`;
  return `${addText} ${delText}`;
}

/** 把 `feat: xxx` 的 scope 高亮（与原型 `.scope` 一致）。 */
function CommitMessage({ msg }: { msg: string }): ReactElement {
  const match = /^(\w+)(:)([\s\S]*)$/.exec(msg);
  if (match === null) {
    return <>{msg}</>;
  }
  return (
    <>
      <span className="scope">{match[1]}</span>
      {match[2]}
      {match[3]}
    </>
  );
}

/**
 * 变更视图的单选预览区（v0.3.1）。
 *
 * v0.9.3：去掉了上方那条「状态徽标 + 路径 + 已暂存 chip + 在新窗口比对」的选中文件条。
 * 理由：左侧列表已经把「哪个文件被选中」标出来了（选中行高亮 + 路径 + 状态徽标），
 * 那条只是把同样的信息再复述一遍，还把预览往下压了一行；出口（在新窗口比对）在
 * 双击行、右键菜单、以及预览的不可读态里都还有。
 *
 * 「暂存版 ↔ 工作区版」的切换不在这里做：`FilePreview` 会依据后端给的
 * `worktreeDiffers` 自己给出「看工作区版本 / 看暂存版本」的出口（`MM` 文件的工作区内容因此可达）。
 */
function ChangesPreview({
  file,
  onOpenDiff,
}: {
  file: FileChange;
  onOpenDiff: () => void;
}): ReactElement {
  const previewRev = useAppStore((state) => state.previewRev);

  return (
    <FilePreview
      key={`${file.staged ? 's' : 'u'}:${file.path}:${previewRev}`}
      path={file.path}
      staged={file.staged}
      onOpenDiff={onOpenDiff}
    />
  );
}

export function DetailPanel(): ReactElement {
  const view = useAppStore((state) => state.view);
  const commitHash = useAppStore((state) => state.commit);
  const commitDetail = useAppStore((state) => state.commitDetail);
  const stashIndex = useAppStore((state) => state.stash);
  const stashList = useAppStore((state) => state.stashList);
  const stashDetail = useAppStore((state) => state.stashDetail);
  const status = useAppStore((state) => state.status);
  const log = useAppStore((state) => state.log);
  const branches = useAppStore((state) => state.branches);
  const activeFile = useAppStore((state) => state.activeFile);
  const sel = useAppStore((state) => state.sel);
  const detailLoading = useAppStore((state) => state.detailLoading);
  const selectCommit = useAppStore((state) => state.selectCommit);
  const setActiveFile = useAppStore((state) => state.setActiveFile);
  const openFileDiff = useAppStore((state) => state.openFileDiff);
  const stashPop = useAppStore((state) => state.stashPop);
  const busy = useAppStore((state) => state.busy);
  const activeTab = useAppStore((state) => state.activeTab);
  const previewTarget = useAppStore((state) => state.previewTarget);
  const fileScope = useAppStore((state) => state.fileScope);
  const menu = useAppStore((state) => state.menu);
  const setMenu = useAppStore((state) => state.setMenu);
  const busyHere = isBusyFor(busy, activeTab);

  /**
   * 「分支」行（v0.3.2）：指向**这条提交**的分支 / 远程分支 / 标签。
   *
   * 数据源是 store 里已有的 `branches`（与历史行 ref chip 同一份，`buildRefChips`
   * 也是同一个纯函数）—— 详情面板不额外发 IPC：要判断「这条提交属于哪条分支」
   * 得问 git 可达性（`branch --contains`，一条提交一次进程），而为了一行展示
   * 引入一次 git 调用不值得；「谁指着它」这个问题 refs 集合本身就能答。
   *
   * 注意这里**不能**用 `useMemo` 之后才 return：本组件有三处提前返回（贮藏 / 变更 /
   * 详情未就绪），hook 必须在它们之前。
   */
  const chipsByHash = useMemo(() => buildRefChips(branches), [branches]);

  /**
   * 详情文件清单的树状 / 平铺切换 + 目录折叠态（v0.3.17，散条完整版）。
   *
   * 模式进偏好（`prefs.detailTree`，与两个 `changeTree*` 同构），**折叠态只是这次的展示状态**
   * —— 它不该被记住：下次看另一个提交时，「src/ 是收起的」没有任何意义。
   * 树状下 `FileRow` 的 props 一个没变（`is-scope` / `is-emph` / 右键菜单都保留）。
   *
   * ⚠️ **hook 必须在提前 return 之前**。v0.3.17 踩过：这三个 hook 原本写在「提交详情」
   * 分支里，也就是本组件三处提前返回（贮藏 / 变更 / 详情未就绪）**之后** —— 停在变更页 /
   * 贮藏页时少调用三个、一选中提交就多调用三个，React 抛
   * `Rendered more hooks than during the previous render`，整棵树被卸载，
   * **详情页一选中提交就整窗空白**。只读取值、把 useState 提上来即可，不该把整个详情
   * 分支拆成子组件（那会让 `openDiff` / `contextFile` 的闭包再穿一层 props）。
   *
   * 教训：组件里只要还有一处提前 `return`，所有 hook（含 `useAppStore(...)` 订阅、
   * `useMemo` / `useCallback` / `useRef` / `useState`）都必须站在它上面。
   */
  const detailTree = useAppStore((state) => state.prefs.detailTree);
  const setPref = useAppStore((state) => state.setPref);
  const [foldedDirs, setFoldedDirs] = useState<string[]>([]);

  /**
   * 文件行右键菜单（v0.3.17）。
   *
   * 为什么在三个 `return` **之前**算好：本组件有三处提前返回（贮藏 / 变更 / 详情未就绪），
   * 菜单要出现在「贮藏」与「提交详情」两个分支里 —— 与其两处各写一遍 JSX，不如在这里
   * 组好一个节点，两处 `{fileMenu}` 即可。
   *
   * `path` 缺省（`undefined`）时不渲染：`MenuState` 是全仓共用的单槽，别的菜单开着的时候
   * 这里什么都不该画。
   */
  const fileMenu =
    menu?.kind === 'detailFileCtx' && menu.path !== undefined ? (
      <DetailFileContextMenu
        x={menu.x ?? 0}
        y={menu.y ?? 0}
        path={menu.path}
        onClose={() => {
          setMenu(null);
        }}
      />
    ) : null;

  /** 详情面板文件行的右键入口：只记「哪一行 + 鼠标在哪」，动作全在菜单里。 */
  const contextFile = (path: string, x: number, y: number): void => {
    setMenu({ kind: 'detailFileCtx', x, y, path });
  };

  /** 打开某个文件的左右比对（P0-6）：提交详情 / 贮藏详情 / 变更单选共用。 */
  const openDiff = (
    file: FileChange,
    source: 'commit' | 'stash' | 'worktreeStaged' | 'worktreeUnstaged',
    object: string | null,
    contextLabel: string,
  ): void => {
    setActiveFile(file.path);
    void openFileDiff({
      path: file.path,
      status: file.status,
      source,
      object,
      contextLabel,
    });
  };

  /**
   * 详情面板的一行文件（v0.3.20）。
   *
   * 行组件已经和左侧变更列表**是同一颗**（`./FileRow`），这里只补三个场景差异：
   * 1. 场景类名 `d-file`（几何仍由共用的 `.list-row` 给）；
   * 2. **不画引导线** —— 详情树只有一层、没有根行可连，点线会悬空；
   * 3. 单击就开比对（没有双击语义），右键只交坐标（菜单作用于「被右键的那一行」）。
   *
   * `scope` / `emph` / `tag` 三个标记照旧：`is-scope` = 你在看这个文件的历史，
   * `is-emph` + 角标 = 这次提交改了多个文件时加重。
   */
  const detailFileRow = (
    file: FileChange,
    options: { depth: number; emph: boolean; onPick: () => void },
  ): ReactElement => (
    <FileRow
      key={file.path}
      className="d-file"
      status={file.status}
      add={file.add}
      del={file.del}
      path={file.path}
      originalPath={file.origPath}
      depth={options.depth}
      selected={activeFile === file.path}
      scope={fileScope === file.path}
      emph={options.emph}
      // 角标只跟 `emph` 一起出现（单文件时整张表只有一行，挂了也只是噪音）
      tag={options.emph}
      /* `FileRow` / `DirRow` 是 `memo(...)`：这里传**字符串 prop**，气泡由行组件内部展开 */
      title={`在新窗口比对 ${displayPath(file.path, file.origPath)}`}
      onPick={options.onPick}
      onContextMenu={(x: number, y: number) => {
        contextFile(file.path, x, y);
      }}
    />
  );

  /**
   * 详情树里目录行的折叠开关（v0.3.17）。
   *
   * 折叠态**只是这次的展示状态**（不写偏好）：下次看另一个提交时「src/ 是收起的」
   * 没有任何意义。同一个函数给鼠标与键盘两条路径共用。
   */
  const toggleFoldedDir = (dir: string): void => {
    setFoldedDirs((prev: string[]) =>
      prev.includes(dir) ? prev.filter((item: string) => item !== dir) : [...prev, dir],
    );
  };

  /* ------------------------------ 贮藏分支（优先） ------------------------------ */

  if (stashIndex !== null) {
    const item = stashList[stashIndex];
    const files = stashDetail !== null && stashDetail.stash.index === item?.index ? stashDetail.files : [];
    if (item === undefined) {
      return (
        <aside className="detail" data-region="E">
          <div className="detail-empty">
            <IconArchive />
            <div>这条贮藏已经不存在</div>
          </div>
        </aside>
      );
    }
    return (
      <aside className="detail" data-region="E">
        <div className="d-head">
          <h3 className="d-msg">{item.msg}</h3>
          <div className="d-meta">
            <span className="k">贮藏</span>
            <span className="v mono">stash@{item.index}</span>
            <span className="k">来源</span>
            <span className="v">{item.branch === '' ? '（未知分支）' : item.branch}</span>
            <span className="k">基于</span>
            <span className="v mono">{item.base}</span>
            <span className="k">时间</span>
            <span className="v">{fullTime(item.ts)}</span>
          </div>
          <div className="d-actions">
            <button
              className="btn"
              type="button"
              disabled={busyHere}
              onClick={() => {
                void stashPop(item.index);
              }}
            >
              弹出到工作区
            </button>
            <span className="d-hint">弹出后这条贮藏会被移除，改动回到「未暂存」</span>
          </div>
        </div>

        <div className="d-files">
          <div className="d-files-title">
            <b>贮藏的文件</b>
            <span>{item.fileCount}</span>
            <span className="d-files-stat">{sumStat(files)}</span>
            <em className="d-files-hint">点击文件在新窗口比对</em>
          </div>
          {files.length === 0 ? (
            <div className="d-empty-hint">{detailLoading ? '正在读取文件清单…' : '没有文件'}</div>
          ) : (
            files.map((file) =>
              detailFileRow(file, {
                // 贮藏分支没有树状视图，恒为 0（缩进停在 `padding-left: 10px`）
                depth: 0,
                emph: fileScope === file.path && files.length > 1,
                onPick: () => {
                  openDiff(file, 'stash', `stash@{${item.index}}`, `stash@{${item.index}} · ${item.msg}`);
                },
              }),
            )
          )}
        </div>
        {fileMenu}
      </aside>
    );
  }

  /* ------------------------------ 变更概览（E-02） + 按选中数三态（E-01） ------------------------------ */

  if (view === 'changes') {
    const changes = status?.changes ?? [];
    const selectedFiles = changes.filter((change) => sel.includes(change.path));
    const selCount = selectedFiles.length;
    /**
     * 预览目标（v0.3.1）：优先用 `previewTarget`（单选时由 `selectChange` 写入）。
     *
     * `previewTarget` 指向的文件**已经不在 `status.changes` 里**时（刚提交 / 刚放弃）
     * 回落概览，但**不清空 target** —— 用户可能只是切了个视图或刷新了一下，
     * 等文件回来（例如撤销暂存）预览就自动恢复。
     */
    const targetFile =
      previewTarget === null
        ? null
        : changes.find((change) => change.path === previewTarget.path) ?? null;
    const previewFile = targetFile ?? (selCount === 1 ? selectedFiles[0] ?? null : null);

    return (
      <aside className="detail" data-region="E">
        {/*
         * 变更视图顶部 = 提交框（v0.2.1 从 D 区底部搬来）。
         *
         * 为什么搬：提交框服务于「这次要提交什么」，而「这次要提交什么」的答案正是
         * 这个面板正文里的预览 / 多选摘要。原来它在 D 区底部，两框列表一长、再一滚，
         * 提交信息框就和它要提交的内容分处两屏。
         *
         * 原来的 `.d-head`（「工作区改动」标题 + 分支/未暂存/已暂存/合计 + 提示句）
         * 整块被它取代 —— 那些数字在左侧两个框的标题栏里已经各有一份（`.d-meta`
         * 是同一批数字的第二次复述），留着只会把预览压得更矮。
         * 历史 / 贮藏 / 提交详情三个分支的 `.d-head` 一个字不动。
         */}
        <CommitBox />

        {previewFile !== null ? (
          <ChangesPreview
            file={previewFile}
            onOpenDiff={() => {
              openDiff(
                previewFile,
                previewFile.staged ? 'worktreeStaged' : 'worktreeUnstaged',
                null,
                `工作区 · ${previewFile.staged ? '已暂存' : '未暂存'}`,
              );
            }}
          />
        ) : selCount === 0 ? (
          <div className="d-empty-hint">点左侧文件行预览内容，双击在新窗口比对</div>
        ) : (
          <>
            <div className="d-sel-file">
              已选中 {selCount} 个文件 · 合计 {sumStat(selectedFiles)}
            </div>
            <div className="d-empty-hint">
              {'右键可放弃 / 贮藏 / 暂存 / 忽略这批文件'}
            </div>
          </>
        )}
      </aside>
    );
  }

  /* ------------------------------ 提交详情 ------------------------------ */

  const commit = commitDetail?.commit ?? null;
  if (commit === null || commit.hash !== commitHash) {
    return (
      <aside className="detail" data-region="E">
        <div className="detail-empty">
          <IconCommit />
          <div>
            {commitHash === null ? (
              <>
                选择一条提交
                <br />
                查看改了什么
              </>
            ) : (
              '正在读取提交详情…'
            )}
          </div>
        </div>
      </aside>
    );
  }

  const files = commitDetail?.files ?? [];
  /**
   * 首行的**展示副本**：超过 `MSG_CLIP_CHARS` 字就裁掉，DOM 里根本不放多余的字
   * （它们是几千字的日志时，留着既没人看得到、又白白撑大节点）。
   */
  const shown = clipMsg(commit.msg);

  /**
   * 悬停气泡：**标题唯一的全文出口**（2026-12-14 二次收口 —— 点标题展开撤掉了）。
   *
   * 两层上限都还在：
   * - 行数：`.d-msg` 永远 2 行封顶（CSS 的 `-webkit-line-clamp`），没有展开入口；
   * - 字数：主行最多 500 字（`clipTip`，补省略号），说明行交代总字数与去哪儿看全文
   *   （右键「复制提交日志」）。
   *
   * 气泡只在**真被卡住**时弹（`isClampedY`）——没超 2 行的短标题弹出来只是复述行里
   * 已有的字，与历史行 `isEllipsized` 同一套口径。
   */
  const titleTip = shown.clipped
    ? clipTip(commit.msg, { clipHint: '完整内容请复制提交日志到编辑器查看' })
    : { title: shown.text, desc: '首行超过两行，已折叠；完整内容请复制提交日志查看', wide: true };
  /*
   * v0.3.17：`detailTree` / `setPref` / `foldedDirs`（树状视图的三个状态）都取在函数
   * **顶部**、三处提前 return 之前 —— 理由见顶部那段「hook 必须在提前 return 之前」。
   * 这里只做读写。
   */
  /**
   * 提交信息正文（v0.3.10）：`commit.msg` 只有首行（`%s`），后面几段全在 `body` 里。
   *
   * 之前详情只显示首行 —— 遇到「build: …」这种把版本号当标题、真正的改动说明放正文的
   * 提交（本方仓库的常态），详情面板等于什么都没说。
   */
  const body = commitDetail?.body ?? '';
  const chips = chipsByHash.get(commit.hash) ?? [];
  // 三种状态：unpushed / pushed / none（当前分支没上游）
  //
  // 为什么还要看 `log`：后端只在 `get_log` 里跑一次 `rev-list <ref> --not <upstream>`
  // 给**列表**打标（按需求「只加这一次调用」）；`get_commit_detail` 返回的 commit
  // 默认 `unpushed=false`。所以「列表里那条」才是权威来源，详情自身的标记只作兜底
  // （例如从父提交链跳到一个未加载进列表的提交时，退回 false 只会显示「已推送」而不会误报）。
  const listEntry = log.find((item) => item.hash === commit.hash) ?? null;
  const isUnpushed = commit.unpushed || listEntry?.unpushed === true;
  /*
   * 第四档：**已经不在任何 ref 上**（被 reset 丢弃的那一截）。
   *
   * 优先级最高：这些提交的 `unpushed` 由后端按分支算，算出来必是 false（它们已经不在
   * 分支上），照旧显示「已推送」等于告诉用户「它还好好地在分支上」—— 实际上本地只剩
   * reflog。判据取**列表里那一行**（`get_log` 带上来的 `orphaned`）：`get_commit_detail`
   * 不跑 `rev-list --not --all`（那是列表口径），与 `unpushed` 取列表值为权威同一套理由。
   */
  const isOrphaned = commit.orphaned === true || listEntry?.orphaned === true;
  const currentUpstream =
    (branches.local.find((branch) => branch.isCurrent) ?? null)?.upstream ?? null;
  const pushState: 'unpushed' | 'pushed' | 'none' | 'orphaned' = isOrphaned
    ? 'orphaned'
    : isUnpushed
      ? 'unpushed'
      : currentUpstream === null
        ? 'none'
        : 'pushed';

  return (
    <aside className="detail" data-region="E">
      <div className="d-head">
        {/*
          首行标题（2026-12-14）：**永远最多 2 行**，且**最多 500 字**，点击不展开。

          两个出口各自分工，别把它们合成一个：
          1. `-webkit-line-clamp`（CSS）兜住高度 —— 它挡的是「标题把文件列表压没」这个
             结构性故障，不是审美问题（`.d-files` 是 E 区唯一的滚动容器，被压扁即死）；
             普通 `<h3>`、没有 onClick、没有 `is-open`：「点一下展开」在第二轮被拿掉了 ——
             标题的长短不该改变面板的高度，不然同一屏里选中不同提交时列表会跳。
          2. 悬停气泡给全文（真被卡住才弹，`isClampedY`）—— 这是唯一的全文出口，
             主行同样封 500 字（`clipTip`），说明行把总字数与「复制提交日志」交代清楚。

          **500 字硬上限**（`clipMsg`）：超过 500 字的部分不进 DOM，想看全就
          「复制提交日志」到编辑器（`CommitContextMenu` 里那条）。
        */}
        <h3 className="d-msg" {...tip(titleTip, { when: isClampedY })}>
          <CommitMessage msg={shown.text} />
        </h3>
        {/* 正文按用户写的原样换行排（`pre-wrap`），空正文不占位也不留空段落 */}
        {body === '' ? null : <div className="d-body">{body}</div>}
        <div className="d-meta">
          <span className="k">提交</span>
          <span className="v mono" {...tip(commit.hash)}>
            {commit.hash}
          </span>
          {/* v0.3.2：分支行 —— 指向这条提交的分支 / 远程分支 / 标签（chip 与历史行同一套）。 */}
          <span className="k">分支</span>
          <span className="v is-chips" data-commit-branches={chips.length}>
            {chips.length === 0 ? (
              <span className="v-none" {...tip({ title: '没有分支或标签指向这条提交', desc: '比如历史中段的提交' })}>
                （无）
              </span>
            ) : (
              chips.map((chip) => (
                <span
                  key={`${chip.kind}:${chip.name}`}
                  className={`ref ${chip.kind}`}
                  {...tip(
                    chip.kind === 'tag'
                      ? `标签 ${chip.name}`
                      : chip.kind === 'remote'
                        ? `远程分支 ${chip.name}`
                        : chip.kind === 'head'
                          ? `当前分支 ${chip.name}`
                          : `分支 ${chip.name}`,
                  )}
                >
                  {chip.label}
                </span>
              ))
            )}
          </span>
          <span className="k">作者</span>
          <span className="v">{commit.author}</span>
          <span className="k">时间</span>
          <span className="v">{fullTime(commit.ts)}</span>
          <span className="k">状态</span>
          <span className="v" data-push-state={pushState}>
            {pushState === 'orphaned' ? (
              <span
                className="d-push is-orphaned"
                {...tip({ ...ORPHANED_TIP, cmd: 'git reflog' })}
              >
                已丢弃
              </span>
            ) : pushState === 'unpushed' ? (
              <span className="d-push is-unpushed" {...tip('已提交，还没推送到上游')}>
                未推送
              </span>
            ) : pushState === 'pushed' ? (
              <span className="d-push" {...tip('这条提交已在上游里')}>
                已推送
              </span>
            ) : (
              <span className="d-push is-none" {...tip('当前分支没有上游，无从判断是否已推送')}>
                无上游
              </span>
            )}
          </span>
          <span className="k">父提交</span>
          <span className="v">
            {commit.parents.length === 0 ? (
              <span style={{ color: 'var(--text-3)' }}>（初始提交）</span>
            ) : (
              commit.parents.map((parent) => (
                <button
                  key={parent}
                  className="parent-link"
                  type="button"
                  {...tip({ title: '查看父提交', desc: parent })}
                  onClick={() => {
                    void selectCommit(parent);
                  }}
                >
                  {parent}
                </button>
              ))
            )}
          </span>
        </div>
      </div>

      <div className="d-files">
        <div className="d-files-title">
          <b>变更文件</b>
          <span>{files.length}</span>
          <span className="d-files-stat">{sumStat(files)}</span>
          <em className="d-files-hint">点击文件在新窗口比对</em>
          {/*
           * v0.3.17：树状 / 平铺切换。**只有一个文件时不显示**：一行文件建不出目录树，
           * 那个按钮按下去什么都不会变。
           *
           * v0.3.18：内容从文字（「树状 / 平铺」）换成图标，位置**仍在标题行最右**。
           * 图标与变更列表组头用的是同一对（`IconTree` / `IconFlat`，都在 `Icons.tsx`）；
           * 外观也共用那边那颗按钮的类（`chg-view-btn`）—— 两处是同一个开关，
           * 尺寸 / hover / `aria-pressed` 的激活态不该各写一套。`d-tree-btn` 只补「靠右」。
           */}
          {files.length > 1 ? (
            <button
              className="chg-view-btn d-tree-btn"
              type="button"
              aria-pressed={detailTree}
              aria-label={detailTree ? '切换为平铺视图' : '切换为树视图'}
              {...tip(
                detailTree ? '切换为平铺视图' : { title: '切换为树视图', desc: '按目录分组' },
              )}
              onClick={() => {
                setPref('detailTree', !detailTree);
              }}
            >
              {detailTree ? <IconFlat /> : <IconTree />}
            </button>
          ) : null}
        </div>
        {files.length === 0 ? (
          <div className="d-empty-hint">{detailLoading ? '正在读取文件清单…' : '这个提交没有文件变更'}</div>
        ) : detailTree && files.length > 1 ? (
          /*
           * 树状：按目录分组（一层目录行 + 它下面的文件行）。
           * 文件行仍走 `detailFileRow()`（v0.3.20 起它产出的就是与变更列表**同一颗**
           * `FileRow`）—— `is-scope` / `is-emph` / 右键菜单一个都没少。
           */
          groupFilesByDir(files).map((group) => {
            const folded = foldedDirs.includes(group.dir);
            return (
              <div className="d-dir-group" key={group.dir === '' ? '(root)' : group.dir}>
                {group.dir === '' ? null : (
                  /*
                   * 目录行（v0.3.20）：与变更树的目录行**同一颗组件**（`./DirRow`）——
                   * caret + 文件夹图标 + 目录名，折叠标记是 `IconTri`（SVG，不再是
                   * 那条 `.d-dir-name::before` 里画 `▸/▾` 的伪元素规则；`▸` 取的是字体
                   * 字形，各平台宽度不同，与图标列对不齐）。
                   *
                   * 两处仅有的差异：
                   * - 不传 `depth` / `guides`：详情树只有一层、没有根行可连，点线会悬空，
                   *   缩进停在基类 `.list-row` 的 10px；
                   * - 传 `count`：详情树用行尾的数字表达「这个目录有几份文件」（变更树把
                   *   同样的信息收进了 `title`）。
                   */
                  <DirRow
                    className="d-dir-row"
                    name={group.dir}
                    count={group.files.length}
                    folded={folded}
                    /* memo 组件：同样只传字符串 prop，气泡在 `DirRow` 内部展开 */
                    title={folded ? `展开 ${group.dir}` : `收起 ${group.dir}`}
                    onClick={() => {
                      toggleFoldedDir(group.dir);
                    }}
                  />
                )}
                {folded
                  ? null
                  : group.files.map((file) =>
                      detailFileRow(file, {
                        // 树状：目录里的文件比目录名右移一级（16px，与变更树同一步长）
                        depth: 1,
                        emph: fileScope === file.path && files.length > 1,
                        onPick: () => {
                          openDiff(file, 'commit', commit.hash, `${commit.shortHash} · ${commit.msg}`);
                        },
                      }),
                    )}
              </div>
            );
          })
        ) : (
          files.map((file) =>
            detailFileRow(file, {
              // 平铺：没有层级，缩进停在基类的 10px
              depth: 0,
              /*
               * 只在「这次提交改了多个文件」时加重：单文件时整张表只有一行，
               * 再给它铺一级底色、加角标，除了噪音什么也没说。
               */
              emph: fileScope === file.path && files.length > 1,
              onPick: () => {
                openDiff(file, 'commit', commit.hash, `${commit.shortHash} · ${commit.msg}`);
              },
            }),
          )
        )}
      </div>
      {fileMenu}
    </aside>
  );
}
