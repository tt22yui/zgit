/**
 * 「重置到此版本」与「合并分支」两个弹窗（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 放一起的原因是两个都靠 `k / v` 两列（`.reset-rows`）把「改的是哪条分支、会动什么」
 * 摊开给用户看，且都在提交前先问后端要一份事实（重置要模式、合并要 `merge_preview`）。
 */
import { useEffect, useState, type ReactElement } from 'react';

import { clipTip } from '../../lib/clip';
import type { MergePreview } from '../../lib/types';
import { shortTime } from '../../lib/time';
import { useAppStore } from '../../store';
import { IconBranch, IconWarn } from '../Icons';
import { tip } from '../Tooltip';
import { Select } from '../Select';
import { ModalShell } from './shell';

/* ==================== v0.3.1：重置到此版本（Mixed / Hard） ==================== */

/** 重置模式的两个选项（值用后端契约里的 `mixed` / `hard`）。 */
const RESET_MODE_OPTIONS = [
  { value: 'mixed', label: '保留改动（Mixed）' },
  { value: 'hard', label: '全部丢弃（Hard）' },
] as const;

/**
 * 「重置 <分支> 到此版本 (Reset)」弹窗（v0.3.1）。
 *
 * 三行字段（当前分支 / 移动到 / Reset 类型）替代了原来那句「硬重置」确认：
 * 用户最需要的信息不是「危险」，而是**我要退到哪、退到什么程度**。
 * 选 Hard 时下方补一句红字 —— 只在真的要丢东西的时候吓人，别一直吓。
 */
export function ResetCommitModal({ hash, msg }: { hash: string; msg: string }): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const resetTo = useAppStore((state) => state.resetTo);

  const [mode, setMode] = useState<'mixed' | 'hard'>('mixed');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const branch = branches.local.find((item) => item.isCurrent)?.name ?? repo?.currentBranch ?? '当前分支';

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError('');
    const outcome = await resetTo(hash, mode);
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    setError('重置失败，具体原因看右下角的提示');
  };

  return (
    <ModalShell
      region="reset-commit"
      title={`重置 ${branch} 到此版本 (Reset)`}
      sub="这个提交之后的本地提交会从分支上消失"
      footer={
        <>
          <button
            className="btn"
            type="button"
            disabled={submitting}
            onClick={() => {
              setOverlay(null);
            }}
          >
            关闭
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={submitting}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '处理中…' : '确定'}
          </button>
        </>
      }
    >
      <div className="reset-rows">
        <div className="reset-row">
          <span className="reset-k">当前分支</span>
          <span className="reset-v">
            <IconBranch className="branch-ico" />
            {branch}
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">移动到</span>
          <span className="reset-v">
            <IconBranch className="branch-ico" />
            <span className="mono">{hash.slice(0, 7)}</span>
            <span className="reset-msg" {...tip(clipTip(msg, { clipHint: '完整内容请复制提交日志查看' }))}>
              {msg === '' ? '（没有提交信息）' : msg}
            </span>
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">Reset 类型</span>
          <span className="reset-v">
            <Select
              value={mode}
              options={RESET_MODE_OPTIONS}
              onChange={(value) => {
                setMode(value === 'hard' ? 'hard' : 'mixed');
                setError('');
              }}
              ariaLabel="Reset 类型"
            />
          </span>
        </div>
      </div>
      {mode === 'hard' ? (
        <div className="modal-danger">
          Hard 会丢弃工作区和暂存区的改动（未跟踪的新文件不受影响）。这个操作无法撤销。
        </div>
      ) : null}
      <div className="err">{error}</div>
    </ModalShell>
  );
}

/* ==================== v0.1.0：合并分支（侧栏右键「合并到当前分支」） ==================== */

/**
 * 「把 `<name>` 合并进 `<当前分支>`」确认弹窗（v0.1.0）。
 *
 * 为什么必须有这一步、且必须带预览：
 * 1. 合并会**改当前分支的历史**（快进就前移 HEAD，真合并多一个合并提交），
 *    而入口只是右键菜单里一行字，误点的代价是一次不该发生的合并；
 * 2. 用户真正想知道的是「这一下会进来几条」—— `merge_preview` 在 `mount` 时算一次，
 *    快进 / 会生成合并提交 / 没有可合并的提交，三种情况给三句不同的话；
 * 3. 预览**算不出来**（IPC 失败 / 仓库刚被改）时**不画那一行**，合并照旧可点：
 *    预览是辅助信息，不该因为一次读失败把功能锁死（后端还有 `ensure_clean` 与冲突兜底）。
 *
 * 提交后的去向由 `runHistoryOp` 的返回值决定：冲突时**主动关窗** —— 冲突视图就在
 * 同一块区域里，弹窗压在上面会让「解决第一个冲突」变成先找一个关闭按钮。
 */
export function MergeBranchModal({ name, remote }: { name: string; remote: boolean }): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const mergeBranch = useAppStore((state) => state.mergeBranch);
  const previewMerge = useAppStore((state) => state.previewMerge);

  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const current =
    branches.local.find((branch) => branch.isCurrent)?.name ?? repo?.currentBranch ?? '当前分支';
  const lastFetchAt = repo?.lastFetchAt ?? null;

  useEffect(() => {
    let alive = true;
    setPhase('loading');
    setPreview(null);
    void previewMerge(name).then((value) => {
      if (!alive) {
        return;
      }
      if (value === null) {
        setPhase('failed');
        return;
      }
      setPreview(value);
      setPhase('ok');
    });
    return () => {
      alive = false;
    };
  }, [name, previewMerge]);

  /** 没有任何可合并的提交 → 主按钮禁用（点了也只会得到一句 `Already up to date`）。 */
  const nothingToMerge = phase === 'ok' && preview !== null && preview.ahead === 0;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError('');
    const outcome = await mergeBranch(name, remote);
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    if (outcome === 'conflict') {
      /*
       * 关窗：`runHistoryOp` 已经把 view 切成 conflict 并探过一次中间态。
       * 弹窗留着会盖住冲突视图 —— 用户要么先找关闭按钮，要么以为「什么都没发生」。
       */
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    /*
     * 留在弹窗里说明原因。**不再弹 toast**：脏工作区与其它失败的 toast 由
     * `runHistoryOp` 内部已经发过一条，这里再弹就是同一句话出现两遍。
     */
    setError(
      outcome === 'dirty'
        ? '工作区有未提交的改动，先提交或贮藏再合并'
        : '合并失败，具体原因看右下角的提示',
    );
  };

  return (
    <ModalShell
      region="merge-branch"
      title={`把 ${name} 合并进 ${current}？`}
      sub={`合并完成后会留在 ${current}，不需要先切到 ${name}`}
      footer={
        <>
          <button
            className="btn"
            type="button"
            disabled={submitting}
            onClick={() => {
              setOverlay(null);
            }}
          >
            取消
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={submitting || nothingToMerge}
            {...tip(nothingToMerge ? { title: '合并', desc: `${name} 没有新提交可合并` } : '')}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '合并中…' : '合并'}
          </button>
        </>
      }
    >
      <div className="reset-rows">
        <div className="reset-row">
          <span className="reset-k">当前分支</span>
          <span className="reset-v">
            <IconBranch className="branch-ico" />
            {current}
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">合并来自</span>
          <span className="reset-v">
            <IconBranch className="branch-ico" />
            {name}
          </span>
        </div>
        {phase === 'loading' ? (
          <div className="reset-row">
            <span className="reset-k">提交差额</span>
            <span className="reset-v">
              <span className="reset-msg">正在计算两边差异…</span>
            </span>
          </div>
        ) : phase === 'ok' && preview !== null ? (
          <div className="reset-row">
            <span className="reset-k">提交差额</span>
            <span className="reset-v">
              {preview.ahead === 0 ? (
                <span>没有可合并的提交</span>
              ) : (
                <>
                  <span>
                    {name} 比 {current} 多 {preview.ahead} 个提交
                  </span>
                  <span className="reset-msg">
                    {preview.behind === 0
                      ? '可以快进，不会生成合并提交'
                      : `${current} 有 ${preview.behind} 个提交不在 ${name} 上，会生成一个合并提交`}
                  </span>
                </>
              )}
            </span>
          </div>
        ) : null}
      </div>
      <div className="modal-note">
        <IconWarn />
        <span className="modal-note-body">
          可能停在冲突状态，处理完再点「继续合并」。
        </span>
      </div>
      {remote ? (
        <div className="modal-note is-dim">
          <span className="modal-note-body">
            合并的是上次获取到的 {name}（
            {lastFetchAt === null ? '还没获取过' : shortTime(lastFetchAt)}），不是远端此刻的状态。
          </span>
        </div>
      ) : null}
      <div className="err">{error}</div>
    </ModalShell>
  );
}
