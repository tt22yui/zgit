/**
 * 「强制推送」弹窗（v0.3.18）。
 *
 * 与 `ForceUpdateModal` 是镜像关系：那个是「用远端覆盖本地」，这个是「用本地覆盖
 * 远端」，所以整个骨架照抄 —— 打开时先算一份计划（会丢掉远端几个提交、本地会推上去
 * 几个），再让人点。
 *
 * 三条与 `ForceUpdateModal` **有意不同**的地方：
 *
 * 1. **不加强制勾选框**。那边要勾是因为「丢的是你自己的东西」，多一道确认不算贵；
 *    这边丢的是远端的、别人也能找回来的，而且用户是在菜单里主动选了「强制推送」
 *    才走到这里的 —— 意图早已表达过。再加一个勾，只会变成闭眼点的第二个按钮。
 * 2. **主按钮可以被禁用**（`fastForward === true`）。这是安全网：远端是本地祖先时
 *    普通推送就能成功，强推在这里纯属多余，而它多推一次就多一次覆盖别人的机会。
 * 3. **命令预览里带着 lease 的键值**。这条命令是这次操作的**完整证据**：
 *    用户能拿它去终端复现，也能一眼看到「远端现在被钉在哪个 hash 上」。
 */
import { useEffect, useState, type ReactElement } from 'react';

import * as ipc from '../../lib/ipc';
import { AppError, errorText } from '../../lib/err';
import type { ForcePushPlan } from '../../lib/types';
import { useAppStore } from '../../store';
import { ModalShell, PlanRow } from './shell';

/** 短 hash（7 位）；空串原样返回（还没算出来的那一帧）。 */
function shortOf(hash: string): string {
  return hash.length > 7 ? hash.slice(0, 7) : hash;
}

/**
 * 「强制推送」弹窗。
 *
 * 打开时调 `prepareForcePush`（`fetch` + 算计划）—— 没有这一步就没有「会丢几个远端
 * 提交」这个数字，而它正是用户点确认的唯一依据。计划失败时**留在弹窗里**显示原因并
 * 禁用主按钮：直接关掉窗口会让人不知道刚才发生了什么。
 */
export function ForcePushModal(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const forcePush = useAppStore((state) => state.forcePush);

  const [plan, setPlan] = useState<ForcePushPlan | null>(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const path = repo?.path ?? null;

  useEffect(() => {
    if (path === null) {
      return;
    }
    let alive = true;
    setPlan(null);
    setError('');
    void ipc
      .prepareForcePush(path)
      .then((value) => {
        if (alive) {
          setPlan(value);
        }
      })
      .catch((e: unknown) => {
        if (alive) {
          setError(e instanceof AppError ? errorText(e) : String(e));
        }
      });
    return () => {
      alive = false;
    };
  }, [path]);

  const submit = async (): Promise<void> => {
    if (plan === null) {
      return;
    }
    setSubmitting(true);
    /*
     * 传的是**屏幕上这个** `remoteHead`，不是「现在的远端」。
     * 它是 `--force-with-lease` 的 lease 值 —— 用户在确认之后远端又变了的话，
     * 后端会拒绝并回 `LEASE_OUTDATED`（store 那边已经挂好了那句 toast）。
     *
     * `targetBranch` 是**远端**那条分支（`dev`），不是本地分支名：本地 `main` 关联到
     * `origin/dev` 时，拿 `main` 顶替会把 `origin/main` 覆盖掉。
     */
    const outcome = await forcePush(plan.remoteHead, plan.targetBranch);
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setSubmitting(false);
    setError('强制推送失败，具体原因看右下角的提示');
  };

  const ready = plan !== null && error === '' && !plan.fastForward;
  /*
   * 命令预览要显示**真实落点**：`main:refs/heads/dev` 而不是 `main:refs/heads/main`。
   * 这条命令是用户去终端复现的唯一凭据，写错分支等于把这次操作说成另一回事。
   */
  const commandPreview =
    plan === null
      ? ''
      : `git push --force-with-lease=${plan.leaseRef}:${plan.remoteHead} ${plan.remote} ${plan.branch}:refs/heads/${plan.targetBranch}`;

  return (
    <ModalShell
      region="force-push"
      title="强制推送到远端"
      sub="用本地覆盖远端，不可恢复"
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
            disabled={!ready || submitting}
            onClick={() => {
              void submit();
            }}
          >
            {plan !== null && plan.fastForward
              ? '无需强推，直接推送即可'
              : submitting
                ? '处理中…'
                : '强制推送'}
          </button>
        </>
      }
    >
      {plan === null ? (
        <div className="modal-note is-dim">
          <span className="modal-note-body">
            {error === '' ? '正在获取远端并计算影响…' : ''}
          </span>
        </div>
      ) : (
        <div className="reset-rows">
          <PlanRow label="当前分支">{plan.branch}</PlanRow>
          <PlanRow label="上游">
            <span className="mono">{plan.upstream}</span>
            <span className="mono">{plan.remoteHead === '' ? '（远端还没有）' : shortOf(plan.remoteHead)}</span>
          </PlanRow>
          <PlanRow label="本地">
            <span className="mono">{shortOf(plan.localHead)}</span>
          </PlanRow>
          <PlanRow label="远端将丢失">{plan.lostCommits} 个提交</PlanRow>
          <PlanRow label="本地领先">{plan.aheadCommits} 个提交</PlanRow>
          {/*
            命令预览放在 `PlanRow` 里而不是另起一个块：这里没有新增 `.modal-cmd`
            这类样式，`.reset-k / .reset-v / .mono` 是这套弹窗已有的零件。
            这条命令是这次操作的**完整证据** —— lease 的键值就在里面，用户能拿去终端复现。
          */}
          <PlanRow label="命令">
            <span className="mono">{commandPreview}</span>
          </PlanRow>
        </div>
      )}
      <div className="modal-danger">
        用本地覆盖远端。远端若在你确认之后又被改过，这次推送会被拒绝（--force-with-lease），不会盲推。
      </div>
      <div className="err">{error !== '' ? error : ''}</div>
    </ModalShell>
  );
}

/**
 * 状态栏「强推过」点开的那张说明（v0.3.18）。
 *
 * 默认没有任何可点的动作：**强推过不代表出了问题** —— 多半是自己刚推的，
 * 两侧已经一致，什么都不用做。所以这张对话框的主结论是一句「没有需要处理的事」。
 *
 * 但「把远端恢复到被覆盖前的旧值」确实是一条真实诉求（推错了、覆盖了同事的工作），
 * 所以它在正文**最弱**的一行：一段 `underline` 文字按钮，而且点了还**不是马上推** ——
 * 先进本弹窗内部的二次确认（远端现值的 hash 会被覆盖，这一步必须再复述一遍）。
 * 两步都在这个弹窗里完成，不再往 `overlay` 上加第二个槽位。
 */
export function ForcePushNoteModal({
  refName,
  targetBranch,
  from,
  to,
}: {
  refName: string;
  /** 远端那条分支的短名（`main` / `dev`）—— 恢复的目标 ref */
  targetBranch: string;
  from: string;
  to: string;
}): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const forcePush = useAppStore((state) => state.forcePush);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');

  const restore = async (): Promise<void> => {
    setError('');
    /*
     * 三个参数各有出处，别串位：
     * - lease 值 = `to`（**当前**远端值，也就是用户刚刚看到的那个）；
     * - 目标分支 = `targetBranch`（远端那条 `refs/heads/<它>`）；
     * - `pushSha` = `from`（被覆盖**前**的那个提交，就是「要恢复到的旧值」）。
     */
    const outcome = await forcePush(to, targetBranch, from);
    if (outcome === 'ok') {
      setOverlay(null);
      return;
    }
    setError('恢复失败，具体原因看右下角的提示');
  };

  const footer = confirming ? (
    <>
      <button
        className="btn"
        type="button"
        onClick={() => {
          setConfirming(false);
        }}
      >
        取消
      </button>
      <button
        className="btn primary"
        type="button"
        onClick={() => {
          void restore();
        }}
      >
        恢复到 {shortOf(from)}
      </button>
    </>
  ) : (
    <button
      className="btn"
      type="button"
      onClick={() => {
        setOverlay(null);
      }}
    >
      知道了
    </button>
  );

  return (
    <ModalShell region="force-push-note" title="远端被强推过" sub="--force-with-lease 的记录" footer={footer}>
      {confirming ? (
        <>
          <div className="reset-rows">
            <PlanRow label="远端分支">
              <span className="mono">{refName}</span>
            </PlanRow>
            <PlanRow label="恢复到">
              <span className="mono">{shortOf(from)}</span>
            </PlanRow>
            <PlanRow label="会被丢弃">
              <span className="mono">{shortOf(to)}</span>
            </PlanRow>
          </div>
          <div className="modal-danger">
            这会把 {refName} 再覆盖回 {shortOf(from)}：现在远端上的 {shortOf(to)}
            {' '}以及它之后的内容会从这条分支上消失。确认一次才会真的推。
          </div>
        </>
      ) : (
        <>
          <div className="modal-note is-dim">
            <span className="modal-note-body">
              远端 {refName} 从 {shortOf(from)} 被覆盖成 {shortOf(to)}，两侧一致，没有需要处理的事。
            </span>
          </div>
          <div className="modal-note is-dim">
            <span className="modal-note-body">
              {/* 最弱的一行：文字按钮（`.link`，无底色、带下划线），点它只是进二次确认，不会立刻推 */}
              <button className="link" type="button" onClick={() => setConfirming(true)}>
                恢复到 {shortOf(from)}
              </button>
            </span>
          </div>
        </>
      )}
      <div className="err">{error !== '' ? error : ''}</div>
    </ModalShell>
  );
}
