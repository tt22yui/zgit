/**
 * F 区：状态栏（分支 / ↑↓ / 已暂存·未暂存 / 编码行尾 / 提交数 / 版本）。
 *
 * R-4：detached HEAD 用警示色标出（`.sb-item.warn`）。
 *
 * v0.4：末尾的版本号从写死改成 `app_version`，并兼任**自动更新入口** ——
 * 点一下查一次；查到新版本后它自己变成「更新 vX.Y.Z」，再点一次走确认弹窗。
 * 放这里是因为状态栏常驻，比藏进「设置 → 关于」更容易被发现。
 *
 * 更新状态**不在这里订阅**：`update-available` 由顶层 `useUpdateWatch` 收进
 * `store.updateInfo`，标题栏红点、本组件、设置 → 关于读的是同一份（见 `store.ts`）。
 */
import { useEffect, useState, type ReactElement } from 'react';

import { AppError, errorText } from '../lib/err';
import * as ipc from '../lib/ipc';
import { opVerb } from '../lib/opKind';
import { countsLabel, isClean } from '../lib/paths';
import { pad2, parseTime } from '../lib/time';
import { sameRepo, useAppStore } from '../store';
import { IconBranch } from './Icons';
import { tip } from './Tooltip';

export function StatusBar(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const log = useAppStore((state) => state.log);
  const logLoading = useAppStore((state) => state.logLoading);
  const status = useAppStore((state) => state.status);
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
  /* SVN 模式不画 ↑↓（见下面渲染处）：svn 没有 upstream，这两个数是恒 0 的噪声 */
  const isSvn = repo?.vcs === 'svn';
  const ahead = current?.ahead ?? 0;
  const behind = current?.behind ?? 0;
  const detached = repo?.detached ?? false;
  const clean = isClean(status);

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

  /**
   * 更新状态。探测由 Rust 在启动 30 秒后做一次并推过来，结论存在 store 里
   * （顶层 `useUpdateWatch` 写的）；这里只读，不主动多查一遍
   * ——两次探测会白等一次网络往返。
   */
  const update = useAppStore((state) => state.updateInfo);
  const setUpdateInfo = useAppStore((state) => state.setUpdateInfo);
  const [checking, setChecking] = useState(false);

  const checkOrUpdate = async (): Promise<void> => {
    if (checking) {
      return;
    }
    // 已经有新版本：这一步只负责弹确认，下载在确认弹窗里做
    if (update !== null) {
      setOverlay({ kind: 'confirmUpdate', info: update });
      return;
    }
    setChecking(true);
    try {
      const info = await ipc.checkUpdate();
      if (info !== null) {
        setUpdateInfo(info);
        pushToast('info', `发现新版本 v${info.version}`, '点击状态栏右下角的「更新」即可下载');
      } else {
        // 已是最新：必须清空 —— 探测那次留下的旧结论会让标题栏红点一直挂着
        setUpdateInfo(null);
        pushToast('ok', '已是最新版本', version === '' ? undefined : `当前 v${version}`);
      }
    } catch (err) {
      // 网络不通 / 还没发过版：只能提示，不能当成程序故障
      const text = err instanceof AppError ? errorText(err) : String(err);
      pushToast('warn', '检查更新失败', text);
    } finally {
      setChecking(false);
    }
  };

  return (
    <footer className="statusbar" data-region="F">
      <span
        className={`sb-item ${detached ? 'warn' : ''}`}
        {...tip(detached ? '游离 HEAD（R-4）：当前不在任何分支上' : '')}
      >
        <IconBranch className="branch-ico" />
        <b>{detached ? 'HEAD（游离）' : current?.name ?? '—'}</b>
      </span>
      {/*
       * docs/14 §3.3 白名单（本版新增第 7 个文件）：SVN 没有 upstream 概念，
       * `Branch.ahead/behind` 在 svn 数据里恒 0 —— 渲染出来就是两个没有意义的
       * 「↑ 0 ↓ 0」。这里只在 svn 模式下不渲染这两个 span，**Git 分支逐字不变**。
       */}
      {isSvn ? null : (
        <>
          <span className="sb-item">↑ {ahead}</span>
          <span className="sb-item">↓ {behind}</span>
        </>
      )}
      <span className={`sb-item ${clean ? 'ok' : 'warn'}`}>{clean ? '工作区干净' : countsLabel(status)}</span>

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
        {/* F-01：仓库绝对路径放在右侧首位（标题栏的仓库芯片撤掉后，路径挪到这里） */}
        <span className="sb-path" {...tip(repo?.path ?? '')}>
          {repo?.path ?? ''}
        </span>
        {/*
         * svn 下不报编码 / 行尾：这两格是写死的 UTF-8 / LF，工作副本的编码与行尾
         * 由 `svn:eol-style` / 文件本身决定，写死就是在替版本库撒谎。
         */}
        {isSvn ? null : (
          <>
            <span>UTF-8</span>
            <span>LF</span>
          </>
        )}
        {/* 首次加载时别报「0 个提交」：数字还没到就下结论，和列表的空态是同一类假消息 */}
        <span>{log.length === 0 && logLoading ? '读取中…' : `${log.length} 个提交`}</span>
        {/* 版本号：点一下检查更新；查到新版后变成高亮的「更新 vX.Y.Z」 */}
        <button
          className={`sb-ver ${update === null ? '' : 'has-update'}`}
          type="button"
          tabIndex={-1}
          disabled={checking}
          {...tip(
            update === null
              ? { title: '检查更新', desc: '从 GitHub Releases 取最新版本' }
              : { title: `发现新版本 v${update.version}`, desc: '从 GitHub Releases 下载并重启' },
          )}
          onClick={() => {
            void checkOrUpdate();
          }}
        >
          {update === null ? (
            checking ? '检查中…' : `泽吉 v${version || '—'}`
          ) : (
            <>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path
                  d="M6 1v7M3.2 5.4L6 8.2l2.8-2.8M1.5 10.5h9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              更新 v{update.version}
            </>
          )}
        </button>
      </span>
    </footer>
  );
}
