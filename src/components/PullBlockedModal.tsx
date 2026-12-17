/**
 * 拉取受阻的决策框（v0.3.3）。
 *
 * 只在两种条件同时成立时出现：`git pull --ff-only` 判定失败、**且**存在两条以上
 * 不同出路。它替掉的是原来那个只说「去终端」的错误弹窗 —— 不是确认框，是引导。
 *
 * 三层结构，顺序不能换：
 * 1. **标题**说发生了什么（一句话，带数字）；
 * 2. **事实**说现在在哪（本地几个、远端几个、哪几个文件）—— 用户不做任何计算就能判断；
 * 3. **选项**说下一步有哪几条路，每条下面一行代价。
 *
 * 四条设计约束（改这个文件前先读）：
 * - **选项是竖排卡片，不是横排按钮**。横排只能放动词，竖排放得下动词 + 代价，
 *   而这些决策一旦选错是不可逆的，解释比按钮本身重要。
 * - **一屏最多三个选项**，危险项永远排在推荐项之后，且要行内二次确认。
 * - **不做「记住我的选择」**：低频、高风险，记住只会制造事故。
 * - **事实区不编数字**：拿不到就只写名字（`upstreamGone` 就是这么办 —— 上游 `gone`
 *   时 `%(upstream:track)` 恒为 `0/0`，那是「查不到」不是「本地没有未推送的提交」），
 *   选项的代价说明也必须与事实区自洽，不能出现「把本地 0 个提交推上去」这种话。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';

import type { PullBlockedInfo } from '../lib/types';
import { useAppStore } from '../store';
import { tipIcon } from './Tooltip';

interface Option {
  key: string;
  title: string;
  desc: string;
  /** rec = 推荐（带标签）；risk = 危险（红标题 + 行内二次确认） */
  tone?: 'rec' | 'risk';
  tag?: string;
  /** 危险项点第一次时展开的那句话；没有就不需要二次确认 */
  confirm?: string;
  run: () => void | Promise<void>;
}

interface View {
  tone: 'warn' | 'risk';
  title: string;
  sub: string;
  facts: Array<{ label: string; value: string }>;
  options: Option[];
}

/** 名字清单最多列三个，剩下的折成「等 N 个」—— 事实区不是列表，撑开会顶掉选项。 */
function listText(names: readonly string[]): string {
  if (names.length <= 3) {
    return names.join('、');
  }
  return `${names.slice(0, 3).join('、')} 等 ${names.length} 个`;
}

/** 挡路的文件清单（空清单说的是另一件事，不能退化成空字符串）。 */
function filesText(files: readonly string[]): string {
  if (files.length === 0) {
    return '有未提交的改动';
  }
  return listText(files);
}

/** 空数组常量：selector 里 `?? []` 每次都会造新引用，会让 zustand 每帧都判定「变了」。 */
const NO_REMOTES: readonly string[] = [];

/**
 * `origin/master` → `origin`（remote 名可能带斜杠，所以按**已知 remote 列表**比最长前缀，
 * 拿不到列表时才退回按第一个斜杠切）。
 */
function remoteOf(remotes: readonly string[], upstream: string): string {
  let best = '';
  for (const remote of remotes) {
    if (remote !== '' && upstream.startsWith(`${remote}/`) && remote.length > best.length) {
      best = remote;
    }
  }
  if (best !== '') {
    return best;
  }
  const slash = upstream.indexOf('/');
  return slash <= 0 ? '' : upstream.slice(0, slash);
}

export function PullBlockedModal({ info }: { info: PullBlockedInfo }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const syncPullRebase = useAppStore((state) => state.syncPullRebase);
  const pullStashAndGo = useAppStore((state) => state.pullStashAndGo);
  const refreshOpState = useAppStore((state) => state.refreshOpState);
  const setUpstream = useAppStore((state) => state.setUpstream);
  const remoteBranches = useAppStore((state) => state.branches.remote);
  const remotes = useAppStore((state) => state.repo?.remotes ?? NO_REMOTES);
  const currentBranchName = useAppStore(
    (state) => state.branches.local.find((branch) => branch.isCurrent)?.name ?? '',
  );

  /** 危险项的二次确认态：存的是 option.key */
  const [arming, setArming] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  /** 「关联到远端现有分支」选中的那条（远端分支全名，如 `origin/main`） */
  const [picked, setPicked] = useState('');

  /*
   * 上游失效时可以改投的**远端现有分支**。
   *
   * 三处过滤，都是「选错等于做错事」的那种：
   * 1. 只留**同一个 remote** 下的：远端分支被改名 / 重建时，新名字还在原来那个远端上，
   *    跨 remote 关联基本不是用户想要的（原配置里那个 remote 也带不出别的意思）；
   * 2. 剔掉 `origin/HEAD` 这类符号引用（后端已经滤过一遍，这里防别的来源）；
   * 3. 剔掉失效的那个 upstream 名 —— 它要是还在候选里，点「关联」就是把这个已经
   *    不存在的上游原样设回去，`--set-upstream-to` 必然失败。
   */
  const candidates = useMemo<readonly string[]>(() => {
    if (info.reason !== 'upstreamGone') {
      return [];
    }
    const gone = info.upstream ?? '';
    const remote = remoteOf(remotes, gone);
    return remoteBranches
      .map((branch) => branch.name)
      .filter(
        (name) =>
          name.includes('/') &&
          !name.endsWith('/HEAD') &&
          name !== gone &&
          (remote === '' || name.startsWith(`${remote}/`)),
      )
      .sort((left, right) => left.localeCompare(right));
  }, [info.reason, info.upstream, remoteBranches, remotes]);

  /** 真正生效的目标：选过且还在候选里就用它，否则用第一条（只有一条时等于默认选中） */
  const target = picked !== '' && candidates.includes(picked) ? picked : (candidates[0] ?? '');

  const close = useCallback((): void => {
    setOverlay(null);
  }, [setOverlay]);

  /*
   * Esc 关闭。ModalHost 没有全局 Esc（各弹窗自己管），而底部那行写着「取消（Esc）」
   * —— 文案说了就得做到，否则那句话是假的。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [close]);

  const view = useMemo<View>(() => {
    const ahead = info.ahead ?? 0;
    const behind = info.behind ?? null;

    if (info.reason === 'diverged') {
      return {
        tone: 'warn',
        title: '本地和远端都有新提交',
        sub: '快进更新做不到，需要选一条路往下走',
        facts: [
          { label: '本地未推送', value: `${ahead} 个提交` },
          { label: '远端新提交', value: behind === null ? '未知' : `${behind} 个` },
          { label: '文件冲突', value: '0 个（选完才会知道）' },
        ],
        options: [
          {
            key: 'rebase',
            title: '变基更新',
            tag: '推荐',
            tone: 'rec',
            /*
             * 这里敢推荐变基，靠的是一个前提：分叉时 `ahead > 0` 说明这些提交
             * 一定还没推到远端（ahead 本来就是相对 upstream 算的），所以不会
             * 改写任何远端已有的历史。前提一旦不成立，这条推荐就得撤。
             */
            desc: `把本地 ${ahead} 个提交重放到远端之上，历史保持线性；这 ${ahead} 个提交的 hash 会变`,
            /*
             * 这里**不演**三段式动效（v0.4.7 的取舍）：决策框还开着、用户刚点完一张卡片，
             * 此时把记录「散」进列表会和「关掉弹窗」抢同一拍；而这条路径的结局
             * 由 store 的 toast 与冲突视图负责。菜单里的「变基更新」才走飞行动效。
             */
            run: () => {
              void syncPullRebase();
            },
          },
          {
            key: 'force',
            title: '强制更新',
            tag: '危险',
            tone: 'risk',
            confirm: `确定丢弃这 ${ahead} 个提交和所有未提交的改动？`,
            desc: '用远端覆盖本地，丢弃未推送的提交与工作区改动',
            run: () =>
              setOverlay({
                kind: 'forceUpdate',
              }),
          },
        ],
      };
    }

    if (info.reason === 'dirty') {
      const files = info.files ?? [];
      return {
        tone: 'risk',
        title:
          files.length === 0
            ? '工作区有改动会被这次拉取覆盖'
            : `有 ${files.length} 个文件的改动会被覆盖`,
        sub: '远端也改了这些文件，先处理掉才能更新',
        facts: [
          { label: '挡路的文件', value: filesText(files) },
          { label: '你的改动', value: '未提交，也未贮藏' },
        ],
        options: [
          {
            key: 'stash',
            title: '贮藏并更新',
            tag: '推荐',
            tone: 'rec',
            desc: '先贮藏这些改动，更新完自动恢复；恢复时可能需要解冲突',
            run: () => pullStashAndGo(),
          },
        ],
      };
    }

    if (info.reason === 'midOp') {
      const verb = info.verb ?? '操作';
      const step = info.step;
      const unresolved = info.unresolved ?? 0;
      /*
       * `abortable === false` 是 `unmerged` 那一态（索引里有未合并项，典型是「贮藏并更新」
       * 恢复改动撞车）：它不隶属任何**可放弃**的操作，`git stash pop` 早就把改动写进
       * 工作区与 index 了，没有「回到开始之前」这回事 —— 所以不给「放弃」按钮
       * （必然失败，只会让用户白点一次），也不说「继续{verb}」（没有这个收尾动作）。
       */
      if (info.abortable === false) {
        return {
          tone: 'warn',
          title: `还有 ${unresolved} 个冲突文件没解决`,
          sub: '先把它们解决掉，才能拉取新的提交',
          facts: [
            { label: '未解决文件', value: `${unresolved} 个` },
            { label: '怎么收尾', value: '逐块选好，然后「标记为已解决」—— 不需要提交' },
          ],
          options: [
            {
              key: 'continue',
              title: '打开冲突视图',
              tag: '推荐',
              tone: 'rec',
              desc: '逐块解决后回来重试',
              run: async () => {
                setOverlay(null);
                // 这个动作的全部意义就是把视图切到冲突视图，正是 `refreshOpState` 干的事
                await refreshOpState();
              },
            },
          ],
        };
      }
      return {
        tone: 'warn',
        title: `上一次${verb}还没收尾`,
        sub: `先结束它，才能拉取新的提交`,
        facts: [
          { label: '进行中的操作', value: verb },
          {
            label: '进度',
            value: step === null || step === undefined ? '未知' : `第 ${step.index} / ${step.total} 个提交`,
          },
          { label: '未解决文件', value: `${unresolved} 个` },
        ],
        options: [
          {
            key: 'continue',
            title: '继续处理冲突',
            tag: '推荐',
            tone: 'rec',
            desc: `打开冲突视图，解决完点「继续${verb}」，处理完再回来拉取`,
            run: async () => {
              setOverlay(null);
              // 这个动作的全部意义就是把视图切到冲突视图，正是 `refreshOpState` 干的事
              await refreshOpState();
            },
          },
          {
            key: 'abort',
            title: `放弃这次${verb}`,
            tag: '危险',
            tone: 'risk',
            confirm: `确定放弃？已经解决的进度会一起作废。`,
            desc: `回到${verb}开始之前，过程中改过的内容一起丢掉`,
            run: () => setOverlay({ kind: 'confirmAbortOp', verb }),
          },
        ],
      };
    }

    /*
     * 上游失效（`upstreamGone`）。
     *
     * 这一态**一个数字都不报**：`ahead` 来自 `%(upstream:track)`，上游 `gone` 时 git
     * 一律输出 `(0, 0)` —— 拿它写成「本地未推送 0 个提交」是把「查不到」当成了事实，
     * 紧接着那句「把本地 0 个提交推上去」更是自相矛盾。事实区只说名字。
     *
     * 两条出路对应远端上的两种真实情况，**都在改跟踪关系，一个都不猜**：
     * - 远端那条分支被改名 / 重建了（`master` → `main`）→ 把本地分支**关联到远端现有的
     *   那条**：`git branch --set-upstream-to`，纯改 config，不动提交、不推送；
     * - 远端确实没有对应分支了 → 用 `push -u` **重新建立**并关联。
     *
     * 所以「重新建立」不能走 `syncPush`：那条路会在 `!noUpstream && ahead === 0` 时
     * 提前 return（gone 的 ahead 恒为 0、upstream 又非 null），在本态 100% 空转。
     * 两条路都交给后端的 `set_upstream` —— 它自己按「远端 ref 在不在」选命令。
     */
    const upstream = info.upstream ?? '上游分支';
    const branch = info.branch ?? currentBranchName;
    const branchLabel = branch === '' ? '当前分支' : branch;
    const goneRemote = remoteOf(remotes, upstream);
    const remoteLabel = goneRemote === '' ? '远端' : goneRemote;
    const recreate = goneRemote === '' || branch === '' ? '' : `${goneRemote}/${branch}`;

    const link = (upstreamRef: string): (() => Promise<void>) => {
      return async () => {
        await (branch === '' ? setUpstream() : setUpstream(branch, upstreamRef));
      };
    };

    const facts: Array<{ label: string; value: string }> = [
      { label: 'upstream', value: `${upstream}（已失效）` },
      { label: '本地分支', value: branchLabel },
    ];
    if (candidates.length > 0) {
      facts.push({ label: `${remoteLabel} 现有分支`, value: listText(candidates) });
    }

    const options: Option[] = [];
    if (target !== '') {
      options.push({
        key: 'link',
        title: `关联到 ${target}`,
        tag: '推荐',
        tone: 'rec',
        desc: `只改跟踪关系（git branch --set-upstream-to=${target} ${branchLabel}）：提交一个都不动，也不推送；关联完再点「获取更新」把远端的新提交拉下来`,
        run: link(target),
      });
    }
    options.push({
      key: 'push',
      title: `在 ${remoteLabel} 重新建立 ${branchLabel}`,
      tag: options.length === 0 ? '推荐' : undefined,
      tone: options.length === 0 ? 'rec' : undefined,
      desc: `远端没有这条分支了，就重新建一条并把本地提交推上去（git push -u ${remoteLabel} ${branchLabel}）；${remoteLabel} 上会多出 ${branchLabel}`,
      run: link(recreate),
    });

    return {
      tone: 'risk',
      title: '远端分支已经不在了',
      sub: `${upstream} 被删除或改名，没有东西可拉`,
      facts,
      options,
    };
  }, [
    candidates,
    currentBranchName,
    info,
    pullStashAndGo,
    refreshOpState,
    remotes,
    setOverlay,
    setUpstream,
    syncPullRebase,
    target,
  ]);

  const fire = (option: Option): void => {
    if (running) {
      return;
    }
    if (option.tone === 'risk' && option.confirm !== undefined && arming !== option.key) {
      setArming(option.key);
      return;
    }
    setRunning(true);
    void Promise.resolve(option.run()).finally(() => {
      setRunning(false);
      // 动作自己可能会先开另一个弹窗（比如转给 `forceUpdate`），这时不要再关一次：
      // `setOverlay(null)` 会把刚打开的那个抹掉
      const current = useAppStore.getState().overlay;
      if (current !== null && typeof current === 'object' && current.kind === 'pullBlocked') {
        setOverlay(null);
      }
    });
  };

  return (
    <div
      className="modal pb-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pb-title"
      aria-describedby="pb-sub"
    >
      <div className="pb-h">
        <span className="pb-dot" data-tone={view.tone} aria-hidden="true" />
        <div className="pb-h-text">
          <div className="pb-title" id="pb-title">
            {view.title}
          </div>
          <div className="pb-sub" id="pb-sub">
            {view.sub}
          </div>
        </div>
        {/* 右上角 `×` 是纯图标：`tipIcon` 顺带补 `aria-label`（这里名字就叫「关闭」），
            原来只有 aria-label、悬停什么都不弹 —— 与其它弹窗的关闭键不一致。 */}
        <button
          className="pb-x"
          type="button"
          {...tipIcon('关闭', '关闭')}
          onClick={close}
        >
          {'\u00d7'}
        </button>
      </div>

      <div className="pb-b">
        <div className="pb-facts">
          {view.facts.map((fact) => (
            <div className="pb-fact" key={fact.label}>
              <span className="pb-k">{fact.label}</span>
              <span className="pb-v">{fact.value}</span>
            </div>
          ))}
        </div>

        {/*
          * 上游失效时的「改投哪条远端分支」。做成横排小胶囊而不是下拉：候选通常只有
          * 一两条（远端分支被改名 / 重建），一眼看完；也让「点哪条」这件事留在弹窗内，
          * 不用再叠一层浮层。默认选中第一条 —— 卡片标题里写的就是它的名字，没有暗箱。
          */}
        {info.reason === 'upstreamGone' && candidates.length > 0 ? (
          <div className="pb-pick">
            <div className="pb-pick-h" id="pb-pick-h">
              远端现有分支（选一条改投）
            </div>
            <div className="pb-pick-list" role="radiogroup" aria-labelledby="pb-pick-h">
              {candidates.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={name === target}
                  className={`pb-pick-item${name === target ? ' is-on' : ''}`}
                  disabled={running}
                  onClick={() => setPicked(name)}
                >
                  {name}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="pb-opts">
          {view.options.map((option) => (
            <button
              key={option.key}
              type="button"
              className={`pb-opt${option.tone === 'risk' ? ' is-risk' : ''}${
                arming === option.key ? ' is-arming' : ''
              }`}
              disabled={running}
              onClick={() => fire(option)}
            >
              <span className="pb-opt-row">
                <span className="pb-opt-t">{option.title}</span>
                {option.tag === undefined ? null : (
                  <span className={`pb-tag${option.tone === 'risk' ? ' is-risk' : ''}`}>
                    {option.tag}
                  </span>
                )}
              </span>
              <span className="pb-opt-d">
                {arming === option.key && option.confirm !== undefined ? option.confirm : option.desc}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="pb-f">
        <button className="pb-link" type="button" onClick={close}>
          取消（Esc）
        </button>
        <span className="pb-hint">关闭不会改动仓库的当前状态</span>
      </div>
    </div>
  );
}
