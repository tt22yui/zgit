/**
 * 删除本地分支（v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 这个弹窗和同组的「重命名分支」放在一起会超过 400 行，而且它自己就带着
 * 一整套判据（预览 / 上游拆分 / 部分失败补救），单独成文件更好读。
 */
import { useEffect, useState, type ReactElement } from 'react';

import type { Branch } from '../../lib/types';
import { useAppStore } from '../../store';
import { IconBranch, IconCloud, IconWarn } from '../Icons';
import { ModalShell, CheckTick } from './shell';

/**
 * 弹窗自己的判据形状。`unmerged` 允许 `null`：
 * 「后端还没答 / 答不上来」和「真的是 0 个」在界面上必须分得开 ——
 * 0 会被说成「都已合进当前分支」，而 `null` 只能说「有未合并的提交」或「—」。
 */
type DeletePreview = { merged: boolean; unmerged: number | null };

/**
 * 删除本地分支（v0.3.14 重做，计划第 14 条 → 第 22 条）。
 *
 * 三次改动的逻辑是一条线：**别让界面说出它不知道的事**。
 * 1. v0.3.9 拿掉了「事先可勾的强制删除」，改成二选一分段 —— 那时以为「有没有丢提交」
 *    看 `ahead`（相对上游）就够了；
 * 2. v0.3.14 发现那是错的：`git branch -d` 的判据是「分支 tip 是不是 HEAD 的祖先」，
 *    与上游无关。无上游的分支 `ahead` 恒为 0，界面于是把「本地唯一副本」显示成
 *    「什么风险都没有」。现在这一行由 `branch_delete_preview` 现查
 *    （`rev-list --count HEAD..<branch>`），不再猜；
 * 3. 顺着这条判据：**不能安全删除时，安全那一档根本不该出现** —— 它在 git 里必然被拒，
 *    摆出来只会让人点一次撞墙；能安全删除时给它挂「推荐」，默认选中的就是它。
 * 4. 再后来犯了同一类错：把「本地分支没配上游」说成「远端没有副本」。上游只是推送时
 *    `-u` 记下的跟踪关系，没配不代表远端没有同名分支（实机踩到：本地与
 *    `origin/feat/ime-switch` 都指向同一个 commit，弹窗却在劝「删掉就找不回来」）。
 *    现在副本一栏由远端分支列表现查（`<remote>/<name>` 精确匹配），
 *    上游只用来决定「能不能顺手删远端」。
 *
 * 「同时删除远程分支」是这一次新增的能力，**默认不勾**（等于改之前的行为），
 * 没有上游时整块不显示 —— 那种分支上这个选项不可能成立。
 */
export function DeleteBranchModal({ name }: { name: string }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const deleteBranch = useAppStore((state) => state.deleteBranch);
  const deleteRemoteBranch = useAppStore((state) => state.deleteRemoteBranch);
  const branchDeletePreview = useAppStore((state) => state.branchDeletePreview);
  const branches = useAppStore((state) => state.branches);

  const [force, setForce] = useState(false);
  /**
   * 删前判据。`null` = 正在查（或查失败）—— 这时**两档都给**、不打「推荐」，
   * 退化成 v0.3.9 的行为；查到了再按事实收窄。
   */
  const [preview, setPreview] = useState<DeletePreview | null>(null);
  /** 「同时删除远程分支」，默认不勾 */
  const [deleteRemote, setDeleteRemote] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** 本地删掉了、远端没删成：此时这一屏只能陈述事实，不能再假装「将要删」 */
  const [partial, setPartial] = useState(false);
  /**
   * 提交那一刻记下的远端引用快照。
   *
   * 为什么要快照：本地删成功后 `reloadRefs()` 会把分支从列表里摘掉，`target` 变 null，
   * `upstream` 跟着丢 —— 而「只删远端」这颗补救键恰恰只需要它。
   */
  const [attempt, setAttempt] = useState<{ upstream: string; remote: string; branch: string } | null>(
    null,
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      const result = await branchDeletePreview(name);
      if (alive) {
        // `null`（查不到）与「查到 0」是两件事，所以整条结果照搬，不折成 0
        setPreview(
          result === null ? null : { merged: result.merged, unmerged: result.unmerged },
        );
      }
    })();
    return () => {
      alive = false;
    };
  }, [branchDeletePreview, name]);

  const target = branches.local.find((branch) => branch.name === name) ?? null;
  const currentName = branches.local.find((branch) => branch.isCurrent)?.name ?? null;

  /*
   * 三种状态必须分开，不能合并成「有 / 没有上游」两种：
   * - `known === false`：分支列表还没回来，我们**不知道**有没有远端 —— 只能说「—」；
   * - 远端列表里没有同名副本：这是**风险事实**（本地唯一副本），要讲出来；
   * - 有远端副本：给出名字，并允许同时删远端。
   * 把第一种说成第二种，就是 v0.3.9 那个 bug 的翻版：界面替 git 编了个结论。
   */
  const known = target !== null;
  /*
   * 上游拆成 remote + 分支名两段。
   * 远端名本身不含 `/`（git 的 refname 规则），所以第一个 `/` 就是分界；
   * 拆不出来（本地分支当上游这种怪配置）就当作「没有可删的远端」——宁可不显示，
   * 也不要拼一个 `git push undefined --delete` 给用户看。
   */
  const upstream = target?.upstream ?? null;
  const upstreamSplit = upstream === null ? null : splitUpstream(upstream);
  const remoteRef = upstreamSplit?.remote ?? null;
  const remoteBranch = upstreamSplit?.branch ?? null;
  const hasRemote = upstream !== null && remoteRef !== null && remoteBranch !== null;

  /**
   * 远端有没有这条分支的副本 —— 与「有没有配上游」是**两件事**。
   *
   * 上游是推送时 `-u` 写进 config 的跟踪关系；没配只说明当初没带 `-u`，
   * 不说明远端没有同名分支。判据必须是远端列表里真有 `<remote>/<name>`。
   * `known === false` 与 `copy === null` 也分得开：前者是「不知道」，
   * 后者才是「确定没有」。
   */
  const copy = known ? findRemoteCopy(branches.remote, name, remoteRef) : null;
  /**
   * 副本的**名字**（事实行显示用），同时是「远端有没有副本」的判据。
   *
   * 有上游就先信上游：它是「这条分支推上去过」的凭证，而 `branches.remote` 可能
   * 只到上次 fetch 为止（远端新建的分支、或刚把本地推上去还没刷新），拿过期列表
   * 否认上游存在过，就会把「删了能拉回来」说成「删了就没了」。
   */
  const copyName = upstream ?? copy?.name ?? null;
  /**
   * 远端副本是否**包含**本地分支的全部提交。
   *
   * 有上游：`ahead === 0` 就是答案（`behind > 0` 不影响「远端有这些提交」）。
   * 无上游：只能比 tip —— 两个 hash 相同才敢说那边是同一份；不同就不知道谁新，
   * 宁可说「远端那份不包含它们」，也不能替远端保证。
   */
  const copyCoversAll =
    copyName === null
      ? false
      : upstream !== null
        ? (target?.ahead ?? 0) === 0
        : target !== null && copy !== null && copy.commitHash === target.commitHash;

  const merged = preview?.merged ?? null;
  const unmerged = preview?.unmerged ?? null;
  /** 只剩强制一档：判据说「没合并」，或后端用 BRANCH_NOT_MERGED 当场告发了它 */
  const onlyForce = merged === false;
  const effectiveForce = onlyForce || force;
  const lossText =
    unmerged === null ? '有提交没合进当前分支' : `这 ${unmerged} 个提交`;

  /** 出口那句话：删哪几处 + 有提交会丢时它们还剩不剩副本 */
  const targets = deleteRemote && hasRemote ? upstream : null;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setError('');
    /*
     * 先把「要删哪几个远端引用」记下来再动手。
     *
     * 本地删掉后 `reloadRefs()` 会把这条分支从列表里摘掉，`target` 随即变成 null ——
     * 如果到了部分失败时再去读 `upstream`，拿到的是 null，补救键会拿不到 remote/branch，
     * 界面上也会出现「已删除；远端 还在」这种半截话。所以这份信息必须在删之前快照。
     */
    const attempt =
      deleteRemote && remoteRef !== null && remoteBranch !== null && upstream !== null
        ? { upstream, remote: remoteRef, branch: remoteBranch }
        : null;
    const result = await deleteBranch(name, effectiveForce);
    if (result === 'unmerged') {
      /*
       * 预览说「已合并」但 git 拒绝了（别人刚推了新提交、或预览根本没查成）。
       * 以 git 为准：把判据改成「没合并」，数量未知（`null`），让弹窗收到只剩强制一档。
       */
      setPreview({ merged: false, unmerged: null });
      setError('这个分支还有没合并的提交。确实不要了，就点「强制删除」。');
      setSubmitting(false);
      return;
    }
    if (result !== 'ok') {
      setError('删除失败，具体原因看右下角的提示');
      setSubmitting(false);
      return;
    }
    if (attempt !== null) {
      const ok = await deleteRemoteBranch(attempt.branch, attempt.remote);
      if (!ok) {
        // 本地已经没了：关掉弹窗等于把「远端还在」这件事瞒下来
        setAttempt(attempt);
        setPartial(true);
        setError(
          `本地已经删掉了，远端 ${attempt.upstream} 没删成：多半是保护分支，或这个账号没有删除权限。`,
        );
        setSubmitting(false);
        return;
      }
    }
    setOverlay(null);
  };

  /** 部分失败后的补救：只重试删远端（本地那条已经不在了，靠 `attempt` 记住远端） */
  const retryRemote = async (): Promise<void> => {
    if (attempt === null) {
      return;
    }
    setSubmitting(true);
    setError('');
    const ok = await deleteRemoteBranch(attempt.branch, attempt.remote);
    if (ok) {
      setOverlay(null);
      return;
    }
    setError('远端还是没删成，原因同上。');
    setSubmitting(false);
  };

  return (
    <ModalShell
      title={`删除分支 ${name}？`}
      sub={
        partial
          ? '本地已经删掉了，远端还留着'
          : !known
            ? '删掉之后本地就没有这条分支了'
            : copyName === null
              ? '这条分支只在本地，删掉就没有别的副本了'
              : upstream === null
                ? `远端还有副本 ${copyName}，删掉本地也能从那里拉回来`
                : '本地和远端可以分开删，也可以一起删'
      }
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
            className={effectiveForce ? 'btn danger' : 'btn primary'}
            type="button"
            disabled={submitting || partial || merged === null}
            onClick={() => {
              void submit();
            }}
          >
            {submitting ? '删除中…' : effectiveForce ? '强制删除' : '删除'}
          </button>
        </>
      }
    >
      {/* 事实四行：远端与未合并常显 —— 判 -d 的是「未合并」，不是「领先上游」 */}
      <div className="reset-rows">
        <div className="reset-row">
          <span className="reset-k">本地分支</span>
          <span className="reset-v">
            <IconBranch className="branch-ico" />
            {name}
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">远端</span>
          <span className="reset-v">
            {partial && attempt !== null ? (
              <>
                <IconCloud />
                <span className="del-fact-mono">{attempt.upstream}</span>
              </>
            ) : !known ? (
              <span className="del-fact-mono">—</span>
            ) : copyName === null ? (
              <span className="del-no-remote">没有远端副本</span>
            ) : (
              <>
                <IconCloud />
                <span className="del-fact-mono">{copyName}</span>
                {/* 没配上游 = 这个弹窗里删不掉远端那份，标出来，别让人找勾选框 */}
                {upstream === null ? <span className="reset-msg">未设上游</span> : null}
              </>
            )}
          </span>
        </div>
        <div className="reset-row">
          <span className="reset-k">未合并提交</span>
          <span className="reset-v">
            {merged === null || partial ? (
              <span className="del-fact-mono">—</span>
            ) : (
              <>
                <span>{unmerged === null ? '有未合并的提交' : `${unmerged} 个提交`}</span>
                <span className="reset-msg">
                  {merged ? '都已合进当前分支' : `${currentName ?? '当前分支'} 里没有`}
                </span>
              </>
            )}
          </span>
        </div>
        {partial || upstream === null || (target?.ahead ?? 0) === 0 ? null : (
          <div className="reset-row">
            <span className="reset-k">领先上游</span>
            <span className="reset-v">
              {target?.ahead} 个提交
              <span className="reset-msg">还没推上去</span>
            </span>
          </div>
        )}
      </div>

      {/* 确定没有任何远端副本时讲风险：隐藏一个勾选框讲不了「这是本地唯一副本」 */}
      {!partial && known && copyName === null ? (
        <div className="modal-note">
          <IconWarn />
          <span className="modal-note-body">
            这条分支只在本地 —— 删掉之后没有任何远端副本可以再拉回来。
          </span>
        </div>
      ) : null}

      {merged === null ? (
        <div className="del-loading">正在核对这条分支有没有没合并的提交…</div>
      ) : merged ? (
        <>
          <div className="set-label" style={{ marginTop: '10px' }}>
            怎么删
          </div>
          <div className="del-opts" role="radiogroup" aria-label="删除方式">
            <label className={force ? 'del-opt' : 'del-opt is-on'}>
              <input
                type="radio"
                name="delete-mode"
                value="safe"
                checked={!force}
                onChange={() => {
                  setForce(false);
                  setError('');
                }}
              />
              <span className="del-opt-dot" aria-hidden="true" />
              <span className="del-opt-body">
                <span className="del-opt-t">
                  安全删除
                  <span className="del-opt-tag">推荐</span>
                  <span className="del-opt-cmd">git branch -d</span>
                </span>
                <span className="del-opt-desc">已合并进当前分支，删除不丢任何提交。</span>
              </span>
            </label>
            <label className={force ? 'del-opt is-on is-danger' : 'del-opt'}>
              <input
                type="radio"
                name="delete-mode"
                value="force"
                checked={force}
                onChange={() => {
                  setForce(true);
                  setError('');
                }}
              />
              <span className="del-opt-dot" aria-hidden="true" />
              <span className="del-opt-body">
                <span className="del-opt-t">
                  强制删除
                  <span className="del-opt-cmd">git branch -D</span>
                </span>
                <span className="del-opt-desc">
                  已经合进当前分支了，和安全的区别只是少一层「已合并」检查。
                </span>
              </span>
            </label>
          </div>
        </>
      ) : (
        /*
         * 只剩一档时不画圆圈、也不写「怎么删」：一个选项的 radio 组是假选择。
         * 这一块是**陈述**（只能这样删），不是选项。
         */
        <div className="del-opts is-only" data-region="delete-only-force">
          <div className="del-opt is-on is-danger">
            <span className="del-opt-body">
              <span className="del-opt-t">
                强制删除
                <span className="del-opt-cmd">git branch -D</span>
              </span>
              <span className="del-opt-desc">
                {currentName ?? '当前分支'} 里还没有{unmerged === null ? '它的提交' : `它的 ${unmerged} 个提交`}
                ，安全删除过不了 —— 只能强制，这些提交会消失。
              </span>
            </span>
          </div>
        </div>
      )}

      {/* 没有上游（或还不知道）就整块不显示：这个选项在那种分支上不可能成立 */}
      {hasRemote && !partial ? (
        <div className="del-remote">
          <label className="modal-check" htmlFor="delete-branch-remote">
            <input
              id="delete-branch-remote"
              type="checkbox"
              checked={deleteRemote}
              disabled={partial || submitting}
              onChange={(event) => {
                setDeleteRemote(event.target.checked);
                setError('');
              }}
            />
            {/* v0.3.17：对勾图形与标签那两个弹窗共用同一段（`shell.CheckTick`） */}
            <CheckTick />
            <span className="del-remote-lb">
              同时删除远程分支 <code>{upstream}</code>
            </span>
          </label>
          <div className="del-remote-sub">
            本地删完后接着跑{' '}
            <code>
              git push {remoteRef} --delete {remoteBranch}
            </code>
            ，远端那份历史也一起消失。
          </div>
        </div>
      ) : null}

      {partial ? (
        <div className="del-sum">
          本地 <code>{name}</code> 已删除；远端 <code>{attempt?.upstream}</code> 还在。
        </div>
      ) : (
        <div className={`del-sum${effectiveForce && unmerged !== 0 ? ' is-danger' : ''}`}>
          将删除本地分支 <code>{name}</code>
          {targets === null ? null : (
            <>
              {' '}
              和远端 <code>{targets}</code>
            </>
          )}
          。
          {onlyForce
            ? copyName === null
              ? `${lossText}没有任何副本，找不回来。`
              : copyCoversAll
                ? '远端还有这些提交，之后能从远端拉回来。'
                : `${lossText}里有没推上去的，远端那份不包含它们。`
            : null}
        </div>
      )}
      <div className="err">{error}</div>
      {partial ? (
        <div className="del-fix">
          <button className="btn" type="button" disabled={submitting} onClick={() => void retryRemote()}>
            {submitting ? '删除中…' : '只删远端'}
          </button>
        </div>
      ) : null}
    </ModalShell>
  );
}

/**
 * 把 `origin/feature/x` 拆成 `{ remote: 'origin', branch: 'feature/x' }`。
 *
 * 远端名里不会有 `/`（git refname 规则），所以切第一个就够了；
 * 切不出来（没有 `/`、或任一侧为空）返回 `null` —— 调用方据此认为「没有可删的远端」。
 */
export function splitUpstream(upstream: string): { remote: string; branch: string } | null {
  const at = upstream.indexOf('/');
  if (at <= 0 || at === upstream.length - 1) {
    return null;
  }
  return { remote: upstream.slice(0, at), branch: upstream.slice(at + 1) };
}

/**
 * 在远端分支里找本地分支 `name` 的同名副本（`<remote>/<name>`）。
 *
 * 只做精确匹配，不能用 `endsWith('/' + name)`：`origin/foo/bar` 也以 `/bar` 结尾，
 * 但它对应的是远端分支 `foo/bar`，不是 `bar`。远端名集合从列表自身取（第一段），
 * 优先用上游指定的那个远端 —— 多远端都有同名分支时，上游才是用户心里那一份。
 */
export function findRemoteCopy(
  remotes: readonly Branch[],
  name: string,
  prefer: string | null,
): Branch | null {
  const remotesSeen = new Set<string>();
  for (const branch of remotes) {
    const at = branch.name.indexOf('/');
    if (at > 0) {
      remotesSeen.add(branch.name.slice(0, at));
    }
  }
  const ordered =
    prefer !== null && remotesSeen.has(prefer)
      ? [prefer, ...[...remotesSeen].filter((item) => item !== prefer)]
      : [...remotesSeen];
  for (const remote of ordered) {
    const hit = remotes.find((branch) => branch.name === `${remote}/${name}`);
    if (hit !== undefined) {
      return hit;
    }
  }
  return null;
}
