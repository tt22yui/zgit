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
 * 三条设计约束（改这个文件前先读）：
 * - **选项是竖排卡片，不是横排按钮**。横排只能放动词，竖排放得下动词 + 代价，
 *   而这些决策一旦选错是不可逆的，解释比按钮本身重要。
 * - **一屏最多三个选项**，危险项永远排在推荐项之后，且要行内二次确认。
 * - **不做「记住我的选择」**：低频、高风险，记住只会制造事故。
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

/** 文件清单最多列三个，剩下的折成「等 N 个」—— 事实区不是列表，撑开会顶掉选项。 */
function filesText(files: readonly string[]): string {
  if (files.length === 0) {
    return '有未提交的改动';
  }
  if (files.length <= 3) {
    return files.join('、');
  }
  return `${files.slice(0, 3).join('、')} 等 ${files.length} 个`;
}

export function PullBlockedModal({ info }: { info: PullBlockedInfo }): ReactElement {
  const setOverlay = useAppStore((state) => state.setOverlay);
  const syncPullRebase = useAppStore((state) => state.syncPullRebase);
  const syncPush = useAppStore((state) => state.syncPush);
  const pullStashAndGo = useAppStore((state) => state.pullStashAndGo);
  const refreshOpState = useAppStore((state) => state.refreshOpState);

  /** 危险项的二次确认态：存的是 option.key */
  const [arming, setArming] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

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
              desc: '逐块解决这些冲突，解决完标记为已解决即可，处理完再回来拉取',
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

    const upstream = info.upstream ?? '上游分支';
    return {
      tone: 'risk',
      title: '远端分支已经不在了',
      sub: `${upstream} 被删除或改名，没有东西可拉`,
      facts: [
        { label: 'upstream', value: `${upstream}（已失效）` },
        { label: '本地未推送', value: `${ahead} 个提交` },
      ],
      options: [
        {
          key: 'push',
          title: '重新推送并建立上游',
          tag: '推荐',
          tone: 'rec',
          desc: `把本地 ${ahead} 个提交推上去，重新建立跟踪关系（git push -u）`,
          run: () => {
            void syncPush();
          },
        },
      ],
    };
  }, [info, pullStashAndGo, refreshOpState, setOverlay, syncPullRebase, syncPush]);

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
