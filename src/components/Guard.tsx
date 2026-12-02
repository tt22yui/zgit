/**
 * 守卫态（S-28 / R-1 / 「没有仓库」）。
 *
 * - `GitMissingScreen`：全屏阻塞页，所有按钮不可用，只允许「重新检测」与「打开下载页」；
 * - `FirstRunScreen`：「没有仓库」的唯一一张脸 —— 首启、关掉所有标签、打开失败都是它。
 *
 * v0.3.4 曾经分成两页：`FirstRunScreen`（首启，判据是「没有最近仓库」）与
 * `NotARepoScreen`（R-2 空态，带按错误码分档的标题）。两页回答的是同一个问题，
 * 差别只在「有没有最近仓库」这种用户看不见的账本状态上；更要命的是关掉所有标签之后
 * 落在 R-2 会被说成「首次使用」的反面（它说「还没有打开仓库」，却又摆着「ZGit 是什么」
 * 的那套排版）—— 同一种处境长出两张脸，谁都不知道该往哪儿点。
 * 现在「没有仓库」只有一张：三张动作卡常驻，出错时多一条行内提示。
 *
 * 三个动作在这里都齐了（第 31 条命令 `init_repo`），与标题栏 `+` 菜单、`RepoMenu`
 * 是**同一套实现**（`lib/repoActions.ts`），顺序也一样：克隆 → 打开 → 新建：
 * 1. 「克隆仓库…」——从远端拉一份到本地；
 * 2. 「打开仓库文件夹…」——打开一个**已有**的仓库；
 * 3. 「新建仓库（git init）…」——把一个普通文件夹变成仓库。
 *
 * v0.8：原来的「git init 是什么」说明按钮删掉了 —— 有了真正的「新建仓库（git init）…」，
 * 那句解释改挂在它的 `title` 上，不再占一个按钮位。
 *
 * v0.3.17（计划第 2 条）：有最近仓库时，中间那句信任说明**换成**「最近打开」列表
 * （C12：替换现有空态提示，占主区中部，不叠在下方）；一条都没有时保持原样。
 * 列表只读 store 的 `recentRepos`，点击走既有 `openRepo`；失效项照常显示并标「已失效」，
 * 点击给 toast 而不是把整页换成报错。
 */
import type { ReactElement } from 'react';

import { errorText, type AppError } from '../lib/err';
import { openExternal } from '../lib/external';
import { recentVisible, repoLabel, RECENT_LIMIT_FIXED } from '../lib/recent';
import { openCloneDialog, pickAndInitRepo, pickAndOpenRepo } from '../lib/repoActions';
import { shortTime } from '../lib/time';
import { useAppStore } from '../store';
import { IconClone, IconFolder, IconMark, IconPlus, IconWarn } from './Icons';
import { tip } from './Tooltip';

/**
 * 打开 Git for Windows 下载页。
 *
 * 走 `openExternal`（plugin-opener）而不是 `window.open`：Tauri 里后者要么被拦，
 * 要么开出一个没有地址栏的裸 webview 窗口。详见 `lib/external.ts`。
 */
function openDownloadPage(): void {
  void openExternal('https://git-scm.com/download/win');
}

/** R-1：git.exe 不存在。 */
export function GitMissingScreen(): ReactElement {
  const bootstrap = useAppStore((state) => state.bootstrap);
  const setOverlay = useAppStore((state) => state.setOverlay);
  return (
    <div className="git-missing" data-region="R1">
      <div className="gm-card">
        <div className="gm-ico">
          <IconWarn />
        </div>
        <h2 className="gm-t">未找到 Git</h2>
        <p className="gm-d">
          泽吉 依赖本机的 <code>git.exe</code>。请先安装 Git for Windows，装好后点「重新检测」。
          <br />
          下载地址：<code>https://git-scm.com/download/win</code>
        </p>
        <div className="gm-actions">
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              void bootstrap();
            }}
          >
            重新检测
          </button>
          <button className="btn" type="button" onClick={openDownloadPage}>
            打开下载页
          </button>
          {/*
           * v0.3.9（计划第 9 条）：Git 装在非默认路径 / PATH 里没有它的人，
           * 在这一页上是**死路** —— 唯一的出路是让我能指一个 exe 给学生。
           * 设置直接落在「Git」分组，省掉「先看外观再自己找」的一步。
           */}
          <button
            className="btn"
            type="button"
            onClick={() => setOverlay({ kind: 'settings', section: 'git' })}
          >
            设置 Git 路径…
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 「没有仓库」页（v0.3.4 首启页 + 原 R-2 空态合并）。
 *
 * 什么时候用：git 就绪、没有任何仓库（`repo === null` 且不在加载）。
 * 判据刻意不是「第一次启动」—— 用 `hasSeenWelcome` 这类标记会多出一条会坏的账：
 * 清过配置、换过机器、删光最近记录的人都会重新看到它，而那时他们确实没有仓库可开，
 * 看到它是**对的**；反过来，标记丢了又弹一次才是真 bug。
 *
 * 同理，**关掉所有标签**之后落到的也是这一页：那种处境和首启没有区别（手上没有仓库），
 * 需要的也是同样三件事。
 *
 * 版面依次是：字形（用户刚在启动层看过它，这里是回声）→ 一句信任说明
 * （只读本机 / 没有账号 / 没有云端索引）→ 出错时的行内提示 → 三张动作卡
 * （各自带一句「什么时候该点我」）→ 版本与 exe 路径 → 设置入口。
 */
export function FirstRunScreen({ error }: { error: AppError | null }): ReactElement {
  const git = useAppStore((state) => state.git);
  const setOverlay = useAppStore((state) => state.setOverlay);
  /* v0.3.17（计划第 2 条）：欢迎页「最近打开的项目」 */
  const recents = useAppStore((state) => state.recentRepos);
  const openRepo = useAppStore((state) => state.openRepo);
  const pushToast = useAppStore((state) => state.pushToast);

  /*
   * 显示哪几条：倒序 + 截断的规则全在 `lib/recent.ts`（那里有单测）。
   * 条数**固定 8 条**（`RECENT_LIMIT_FIXED`，v0.3.18 产品决定），不再读 `prefs.recentLimit` ——
   * 那个字段只为兼容老 prefs 留着，界面上已经没有地方改它。
   * 失效项**不过滤**：静默消失会被读成「应用弄丢了我的记录」，
   * 所以照常显示、标成失效态，点击给 toast（见下面那行 onClick）。
   */
  const shown = recentVisible(recents, RECENT_LIMIT_FIXED);

  /*
   * `probeGit` 给的是 `git version 2.55.0.windows.3` 原文。
   * 只取数字部分（2.55.0）：`.windows.N` 是厂商后缀，摆在首启页上只会让人以为要装那个版本。
   */
  const gitVersion = (git?.version ?? '').match(/\d+(?:\.\d+)+/)?.[0] ?? '';
  const gitPath = git?.exePath ?? '';

  /*
   * 错误提示：**只有真的出错时才出现**（打开失败 / 不是仓库）。
   *
   * 标题按错误码分档 —— 只有 `NOT_A_REPO` 才该说「不是 Git 仓库」；`PATH_MISSING`
   * （目录被删 / 改名）与其它「打不开」类错误（`GIT_FAILED` / `TIMEOUT` / `BUSY` …）
   * 如果也写这句，就会和正文自相矛盾，用户会以为文件夹选错了。
   */
  let notice: { title: string; body: string } | null = null;
  if (error !== null) {
    const title =
      error.code === 'NOT_A_REPO'
        ? '这个文件夹不是 Git 仓库'
        : error.code === 'PATH_MISSING'
          ? '仓库路径不存在'
          : '无法打开这个仓库';
    /*
     * `NOT_A_REPO` 的正文单独写：`errorText(error)` 给的就是「这个文件夹不是 Git 仓库」，
     * 和标题一字不差；这类最常见的情况值得一句**有信息量**的说明
     * （目录里没有 .git、下一步该点哪个入口）。
     */
    const body =
      error.code === 'NOT_A_REPO'
        ? '这个目录里既没有 .git，也没有 .svn。要在它上面开始 Git 仓库，用下面的『新建仓库（git init）』。'
        : errorText(error);
    /*
     * 正文不许是标题的复读。`GIT_FAILED` / `TIMEOUT` / `BUSY` 这些档位的正文是后端来的
     * 自由文本（常带路径），恰好等于分档标题完全可能 —— 实测 `GIT_FAILED` +
     * message「无法打开这个仓库」就是一字不差。所以在**构造上**兜一句，而不是指望
     * 三个分档标题碰巧不等于用户能看到的任何 message。
     */
    notice = { title, body: body === title ? '请重试，或换一个文件夹再打开。' : body };
  }

  return (
    <div className="git-missing first-run" data-region="R2">
      <div className="first-run-inner">
        {/* 首屏这处字标画在**页面底色**上（`.first-run-mark` 是 `color: var(--accent)`），
            不是标题栏那块深海军蓝底：浅色主题下品牌蓝 / 绿压页面底只有约 2~3:1，
            所以这里用 `mono` 退回「整块字标一个 accent 色」（口径见 `IconMark` 注释）。 */}
        <div className="first-run-mark" aria-hidden="true">
          <IconMark mono />
        </div>
        {/* 不说「首次使用」：关掉所有标签之后看到的也是这一页，那时那句话就是假话 */}
        <p className="first-run-eyebrow">还没有打开仓库</p>
        <h2 className="first-run-t">从哪个仓库开始？</h2>
        {/*
         * v0.3.17（计划第 2 条 · C12）：有最近仓库时，**用列表替换掉空态那句说明**
         * （占主区中部），不叠在说明下面 —— C12 的原话是「替换现有空态提示」。
         * 一行都没有时保持原样：引导语是首启/清过记录的人唯一的信息来源。
         */}
        {shown.length === 0 ? (
          <p className="first-run-d">
            分支、历史、工作区全部读本机的 <code>git.exe</code>（SVN 工作副本走 <code>svn.exe</code>）：
            没有账号，没有云端索引，换台电脑这里就是空的。
          </p>
        ) : (
          <div className="fr-recent" aria-label="最近打开的项目">
            <div className="fr-recent-head">
              <span className="fr-recent-t">最近打开</span>
              {/* 只显示一部分时把总数也说出来：否则用户会以为记录被删了 */}
              <span className="fr-recent-n">
                {shown.length === recents.length ? `${shown.length}` : `${shown.length} / ${recents.length}`}
              </span>
            </div>
            <ul className="fr-recent-list">
              {shown.map((recent) => {
                /*
                 * `exists` 由后端在 `list_recent_repos()` 里顺带刷新（一次 `is_dir()` 全表），
                 * 前端不再逐条发 IPC —— 代价是它是「读取那一刻」的快照：开着这一页把目录删了，
                 * 它仍然显示为可点，点下去走 `openRepo` 的既有失败路径（行内提示），不会崩。
                 */
                const dead = recent.exists !== true;
                const label = repoLabel(recent);
                return (
                  <li key={recent.path}>
                    <button
                      className={dead ? 'fr-recent-row is-dead' : 'fr-recent-row'}
                      type="button"
                      // 失效项：气泡直接写清原因，鼠标悬停就能看到
                      {...tip(dead ? `目录不存在：${recent.path}` : recent.path)}
                      aria-disabled={dead || undefined}
                      onClick={() => {
                        if (dead) {
                          // 不换整页报错：这一页还是「没有仓库」的正常样子，只补一条 toast
                          pushToast('warn', `${label}：目录不存在或已不是仓库`, recent.path);
                          return;
                        }
                        void openRepo(recent.path);
                      }}
                    >
                      <span className="fr-recent-main">
                        <span className="fr-recent-line">
                          <span className="fr-recent-name">{label}</span>
                          {dead ? <span className="fr-recent-badge">已失效</span> : null}
                        </span>
                        <span className="fr-recent-path">{recent.path}</span>
                      </span>
                      <span className="fr-recent-when">{shortTime(recent.openedAt)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {notice === null ? null : (
          <div className="inline-notice" role="alert">
            <span className="in-ico">
              <IconWarn />
            </span>
            {/* `.in-main` 只给 flex 子项补 `min-width: 0`：错误正文常带长路径 / 长 token，
                默认 `min-width: auto` 会顶着不换行、把提示撑出边界 */}
            <div className="in-main">
              <p className="first-run-err-t">{notice.title}</p>
              <p className="first-run-err-d">{notice.body}</p>
            </div>
          </div>
        )}

        <div className="first-run-cards">
          <button className="first-run-card" type="button" onClick={openCloneDialog}>
            <span className="first-run-ico">
              <IconClone />
            </span>
            <span className="first-run-copy">
              <span className="first-run-ct">克隆仓库…</span>
              <span className="first-run-cd">从远端拉一份到本地，HTTPS / SSH 都行</span>
            </span>
          </button>

          {/* 第一次用的人手上通常已经有一个仓库，所以「打开」是主操作 */}
          <button
            className="first-run-card is-primary"
            type="button"
            onClick={() => void pickAndOpenRepo()}
          >
            <span className="first-run-ico">
              <IconFolder />
            </span>
            <span className="first-run-copy">
              <span className="first-run-ct">打开仓库文件夹…</span>
              <span className="first-run-cd">磁盘上已经有 .git 或 .svn，直接读它</span>
            </span>
          </button>

          <button
            className="first-run-card"
            type="button"
            {...tip({
              title: '初始化仓库',
              desc: '在目标目录里创建一个 .git 目录，把它变成 Git 仓库',
              cmd: 'git init',
            })}
            onClick={() => void pickAndInitRepo()}
          >
            <span className="first-run-ico">
              <IconPlus />
            </span>
            <span className="first-run-copy">
              <span className="first-run-ct">新建仓库（git init）…</span>
              <span className="first-run-cd">把一个普通文件夹变成仓库</span>
            </span>
          </button>
        </div>

        {/*
         * 「是真的」这一行：版本 + 路径。首次启动的人没有任何参照物判断
         * 「这软件读的是我磁盘上的仓库还是它自己的云端」，所以把 exe 路径摆出来。
         */}
        <div className="first-run-meta">
          <span className="first-run-dot" aria-hidden="true" />
          <span>{gitVersion === '' ? 'git 已就绪' : `git ${gitVersion} 已就绪`}</span>
          {gitPath === '' ? null : <code>{gitPath}</code>}
        </div>

        <div className="first-run-foot">
          <button className="first-run-link" type="button" onClick={() => setOverlay({ kind: 'settings' })}>
            设置与快捷键
          </button>
          <span className="first-run-ver">v{__APP_VERSION__}</span>
        </div>
      </div>
    </div>
  );
}
