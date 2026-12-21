/**
 * F 区：状态栏（分支 / ↑↓ / 已暂存·未暂存 / 未推送·总提交 / 编码行尾 / 版本）。
 *
 * R-4：detached HEAD 用警示色标出（`.sb-item.warn`）。
 *
 * v0.4：末尾的版本号从写死改成 `app_version`。
 *
 * v1.1.5：版本号**只做展示，不再是更新入口** —— 点它没有任何动作，也不显示「有新版本」。
 * 更新改成纯手动：只有用户自己打开「设置 → 关于」才会查（`SettingsModal`），
 * 启动时也不再自动探测，避免右下角常驻一个催更新的东西。
 *
 * v1.2.12（方案 A「紧凑文本分段」）：
 * - 已暂存 / 未暂存**永远显示**（含 0），不再被「工作区干净」这结论顶掉；干净整段 `.ok`、
 *   有改动整段 `.warn`，颜色只表达「有没有改动」这一件事；
 * - 新增提交栏「未推送 N · 共 M 个提交」：未推送取当前分支的 `ahead`（相对上游）；
 *   当前分支没有关联上游时那条 `ahead` 恒为 0（`log.rs::unpushed_set` 拿不到 upstream
 *   时静默不标），显示成「未关联上游」而不是骗人的「未推送 0」；
 * - 总数是**当前分支 HEAD 可达的提交数**（后端 `get_commit_total`，按 HEAD 缓存，见 store），
 *   与历史列表分页无关；右侧原来那格 `log.length 个提交` 只是已加载条数，已删掉；
 * - 两条 `.sb-div` 竖线把状态栏切成「分支 / 工作区 / 提交」三栏，其余常驻 chip
 *   （后台更新、合并中、远端被改写、强推过）原样保留。
 */
import { useEffect, useState, type ReactElement } from 'react';

import * as ipc from '../lib/ipc';
import { isEllipsized } from '../lib/ellipsis';
import { opVerb } from '../lib/opKind';
import { isClean } from '../lib/paths';
import { pad2, parseTime } from '../lib/time';
import { sameRepo, useAppStore } from '../store';
import { IconBranch } from './Icons';
import { tip } from './Tooltip';

export function StatusBar(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const status = useAppStore((state) => state.status);
  const commitTotal = useAppStore((state) => state.commitTotal);
  const bgSync = useAppStore((state) => state.bgSync);
  const opState = useAppStore((state) => state.opState);
  const remoteRewrite = useAppStore((state) => state.remoteRewrite);
  /* v0.3.18：状态栏那条「强推过」读的是推送上下文里的 `rewrite` */
  const pushCtx = useAppStore((state) => state.pushCtx);
  const pushCtxPath = useAppStore((state) => state.pushCtxPath);
  const view = useAppStore((state) => state.view);
  const refreshOpState = useAppStore((state) => state.refreshOpState);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const pushToast = useAppStore((state) => state.pushToast);

  const current = branches.local.find((branch) => branch.isCurrent) ?? branches.local[0] ?? null;
  const ahead = current?.ahead ?? 0;
  const behind = current?.behind ?? 0;
  const detached = repo?.detached ?? false;
  const clean = isClean(status);
  const stagedCount = status?.stagedCount ?? 0;
  const unstagedCount = status?.unstagedCount ?? 0;
  /*
   * 有没有关联上游：`upstream === null` 才是权威判据（`ahead` 在无上游时恒为 0，
   * 拿 `ahead === 0` 判会把「有关联但都推完了」误判成没上游）。游离 HEAD 没有
   * 「当前分支」，按无上游处理。
   */
  const hasUpstream = !detached && current !== null && current.upstream !== null;

  /*
   * v0.3.18：远端「被强推过」的那一条。
   *
   * 三个条件缺一不可：
   * 1. `source === 'push'` —— 只有 push 才是我们覆盖远端；`fetch` 只是拉回来了；
   * 2. `from !== ''` —— reflog 取不到旧值就既说不清「从哪儿来的」也没法「恢复到」；
   * 3. 这份上下文属于**当前仓库** —— 切标签之后上一份还挂在 store 里。
   */
  const pushRewrite = pushCtx?.rewrite ?? null;
  const pushedRewrite =
    pushRewrite !== null &&
    pushRewrite.source === 'push' &&
    pushRewrite.from !== '' &&
    sameRepo(pushCtxPath, repo?.path ?? null)
      ? pushRewrite
      : null;
  /** 时间只到分钟（`HH:MM`）：状态栏没有空间写日期，而这条通常是刚发生的事 */
  const pushedAtDate = pushedRewrite?.at == null ? null : parseTime(pushedRewrite.at);
  /** `HH:MM`；reflog 里没有时间时为空串（气泡里退回「最近」，不编一个时刻） */
  const pushedClock =
    pushedAtDate === null
      ? ''
      : `${pad2(pushedAtDate.getHours())}:${pad2(pushedAtDate.getMinutes())}`;
  const pushedLabel = pushedClock === '' ? '强推过' : `${pushedClock} 强推过`;
  /*
   * 被强推的是哪条 ref：`rewrite` 本身只带 hash（它是远端跟踪引用的 reflog 记录），
   * 名字要从上下文里拼 —— 优先 `upstream`，没配关联时退 `remote/branch`。
   */
  const pushedRef =
    pushCtx === null
      ? ''
      : pushCtx.upstream !== ''
        ? pushCtx.upstream
        : pushCtx.remote !== '' && pushCtx.branch !== ''
          ? `${pushCtx.remote}/${pushCtx.branch}`
          : '';

  // 版本号取编译期常量（Rust 的 `app_version`），前端不写死
  const [version, setVersion] = useState('');
  useEffect(() => {
    let alive = true;
    void ipc
      .appVersion()
      .then((value) => {
        if (alive) {
          setVersion(value);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  /*
   * 版本号只是展示。更新不再从这里发起 —— 状态栏常驻，任何点击/提示都会变成打扰，
   * 所以入口只留在「设置 → 关于」里，由用户主动去找。
   */
  return (
    <footer className="statusbar" data-region="F">
      <span
        className={`sb-item ${detached ? 'warn' : ''}`}
        /*
         * 非游离时气泡给**完整分支名**：这一格在样式里封了顶（260px + 省略号，
         * 见 `.statusbar .sb-item b`），名字特别长时会被截断 —— 没有气泡就没有
         * 任何办法读到全名。游离态那句话保持原样（R-4 的说明更要紧）。
         */
        {...tip(detached ? '游离 HEAD（R-4）：当前不在任何分支上' : { title: '当前分支', desc: current?.name ?? '' })}
      >
        <IconBranch className="branch-ico" />
        <b>{detached ? 'HEAD（游离）' : current?.name ?? '—'}</b>
      </span>
      <span className="sb-item">↑ {ahead}</span>
      <span className="sb-item">↓ {behind}</span>
      <i className="sb-div" aria-hidden="true" />
      {/*
        v1.2.12 方案 A：已暂存 / 未暂存恒显（含 0）。
        `countsLabel()` 的文案原样拆成三段只为让数字走等宽 `.sb-n`（位数变化不抖），
        文字内容与它逐字一致。
      */}
      <span className={`sb-item ${clean ? 'ok' : 'warn'}`}>
        已暂存 <span className="sb-n">{stagedCount}</span> · 未暂存{' '}
        <span className="sb-n">{unstagedCount}</span>
      </span>
      <i className="sb-div" aria-hidden="true" />
      {/*
        v1.2.12：「未推送 N · 共 M 个提交」。
        - 未推送 = 当前分支相对上游的 `ahead`；无上游分支不计（恒 0），改说「未关联上游」；
        - 总数 = 当前分支 HEAD 可达提交数（后端 `get_commit_total`）；
          还没取回来（首次打开 / 刚切分支）时显示 `—`，不猜一个 0 出来。
      */}
      <span className="sb-item">
        {hasUpstream ? (
          <>
            未推送 <span className="sb-n">{ahead}</span>
          </>
        ) : (
          '未关联上游'
        )}{' '}
        · 共 <span className="sb-n">{commitTotal ?? '—'}</span> 个提交
      </span>

      {/*
        v0.3.1：pull 成功后的「后台更新其他分支」。
        放在状态栏而不是工具栏：它**不阻塞任何操作**（`bgSync` 不进 `busy`），
        状态栏是最不打扰又一定看得见的位置。`aria-live="polite"` 让读屏用户也知道
        有个后台任务起停了。
      */}
      {bgSync === null ? null : (
        <span
          className="sb-bgsync"
          aria-live="polite"
          {...tip({
            title: '后台更新其他分支',
            desc: '主干已更新，正在把其他分支也快进到上游',
            cmd: 'git pull --ff-only',
          })}
        >
          <span className="loading-spin is-sm" aria-hidden="true" />
          后台更新其他分支…
        </span>
      )}

      {/*
        v0.1.0：「合并中」的回程入口。
        
        为什么需要它：冲突视图可以按 Esc 退出（`exitConflict` 只切 `view`），
        退出后**没有任何地方**能再回去 —— 变更页只列冲突文件，不提供「继续 / 放弃」。
        仓库还停在 `MERGE_HEAD` 里，用户却只能去终端收尾。
        
        放状态栏而不是变更页：它是常驻的，且「当前有个没收尾的操作」本来就属于
        状态栏要讲的事（与 `bgSync`、游离 HEAD 同一类）。点它等价于重探中间态，
        `refreshOpState` 自己会把 `view` 切回 `conflict`。
      */}
      {opState !== null && opState.kind !== 'idle' && view !== 'conflict' ? (
        <button
          className="sb-item sb-op"
          type="button"
          {...tip('回到冲突视图')}
          onClick={() => {
            void refreshOpState();
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path
              d="M6 1.2 11 10.4H1L6 1.2Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
            <path d="M6 4.4v2.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            <circle cx="6" cy="8.9" r="0.7" fill="currentColor" />
          </svg>
          {opVerb(opState.kind)}中 · {opState.unresolved} 个未解决
        </button>
      ) : null}

      {/*
        v0.3.3：远端历史被改写的常驻标记。

        为什么必须是常驻而不是一条 toast：这种情况在本地表现为「领先远端」，
        pull 返回「已经是最新的」，一切看起来都正常 —— 用户没有任何别的机会发现
        「别人被抹掉的提交我永远拿不到了」。一次性的提示会被下一个动作冲掉。

        为什么存了 path：切到别的仓库时这里不该挂着别人的告警。`sameRepo` 一比
        就自动隐藏，切回来仍然看得见，不需要在切标签的地方专门清一次。
      */}
      {remoteRewrite !== null && sameRepo(remoteRewrite.path, repo?.path ?? null) ? (
        <button
          className="sb-item sb-op sb-rewrite"
          type="button"
          {...tip({
            title: '远端历史被改写过',
            desc: `${remoteRewrite.refs.join('、')}：有人 force push 抹掉了旧的提交，本地看着是「领先」但那些提交已经拿不到了`,
            tone: 'warn',
          })}
          onClick={() => {
            pushToast(
              'warn',
              `${remoteRewrite.refs.join('、')} 的历史被改写过`,
              '有人 force push 抹掉了旧的提交。本地看着是「领先」，但那些被抹掉的提交已经拿不到了。',
            );
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path
              d="M1.5 8.5h3.2M7.3 8.5h3.2"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
            <path
              d="M6 2.6v5.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeDasharray="1.4 1.6"
            />
          </svg>
          {remoteRewrite.refs.length === 1
            ? `${remoteRewrite.refs[0]} 被改写`
            : `远端历史被改写 · ${remoteRewrite.refs.length}`}
        </button>
      ) : null}

      {/*
        v0.3.18：远端被**我们自己**强推过的常驻标记。

        与上面那条「远端历史被改写」是一对镜像：那条说的是「别人抹了历史，你拿不到了」，
        这条说的是「我用本地覆盖了远端，两侧一致，没事」。

        **两处用色不同，理由不同，别合并成一处：**
        - **常驻 chip 用 `--text-3` 中性色**：它挂在状态栏上一直都在。强推过一次之后
          每次打开仓库都亮一块黄，用户很快就会学会无视黄色 —— 那会连带毁掉旁边那条
          真正的告警（「远端历史被改写」）的份量。
        - **悬停气泡用 `tone: 'warn'`**：只在用户主动把鼠标移过来时才出现。这是他
          主动问「这是什么」，值得一次强调；不问则完全不占视觉。

        也就是说：「不打扰」靠 chip 的颜色，「说清楚」靠气泡的强调，两件事不冲突。

        `rewrite.from` 为空串时**整条隐藏**：reflog 被 gc 过、或者远端跟踪引用刚创建，
        旧值取不到就没什么可说的（也说不出「恢复到哪儿」）。
      */}
      {pushedRewrite !== null ? (
        <button
          className="sb-item sb-op sb-pushed"
          type="button"
          /*
           * v0.3.18（QA 复审 F）：改用自绘 tooltip，`tone: 'warn'` 的第一个生产调用点。
           *
           * 与上面那段注释配套读：**chip 中性、气泡 warn** —— 气泡只在用户主动悬停时
           * 出现，所以这里可以强调，不会变成背景噪音。
           *
           * 三段的分工：主行说「发生了什么」，说明行交代**影响面**（不影响当前操作），
           * 命令行给出「原始记录去哪儿看」。
           */
          {...tip({
            title: '远端被强推覆盖过',
            desc: `${pushedRef} 在 ${pushedClock === '' ? '最近' : pushedClock} 被覆盖成 ${pushedRewrite.to.slice(0, 7)}，不影响你现在的操作`,
            cmd: `git reflog show refs/remotes/${pushedRef}`,
            tone: 'warn',
          })}
          onClick={() => {
            setOverlay({
              kind: 'forcePushNote',
              ref: pushedRef,
              // 远端那条 ref 的名字（`main` / `dev`）—— 恢复时不能拿本地分支名顶替
              targetBranch: pushCtx?.targetBranch ?? '',
              from: pushedRewrite.from,
              to: pushedRewrite.to,
            });
          }}
        >
          {pushedLabel}
        </button>
      ) : null}

      <span className="right">
        {/* F-01：仓库绝对路径放在右侧首位（标题栏的仓库芯片撤掉后，路径挪到这里）。
            `.sb-path` 有 260px 上限 + 省略号：没被截断时气泡只是重复行内已有的字。 */}
        <span className="sb-path" {...tip(repo?.path ?? '', { when: isEllipsized })}>
          {repo?.path ?? ''}
        </span>
        <span>UTF-8</span>
        <span>LF</span>
        {/* v1.2.12：原来这里写的是 `log.length 个提交`（已加载条数，不是总数，分页下误导）
            —— 真总数已挪到左侧「共 M 个提交」，这一格整个删掉 */}
        {/* 版本号：纯展示，不可点、不提示更新 —— 气泡也删了：行里已经写着「泽吉 vX.Y.Z」 */}
        <span className="sb-ver">
          泽吉 v{version || '—'}
        </span>
      </span>
    </footer>
  );
}
