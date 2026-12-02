/**
 * 提交框（S-30 / P0-8 / AC-12 / R-4 / R-6）。
 *
 * v0.2.1：**从 D 区底部搬到 E 区（`DetailPanel` 的变更分支顶部）**，位置变了、
 * 行为一个字没变 —— 它就贴在「这次要提交什么」的预览上方。下面的要点 1 描述的是
 * 它当初在 `.chg-body` 里的定位方式，保留作历史说明；现在它在 `.detail` 里靠
 * `.detail .commit-box { flex: none }` 常驻顶部（见 `styles.css`）。
 *
 * 设计要点：
 * 1. **常驻**：`flex: none`，永远贴在所属容器的一端，不会被长列表挤出视口；
 * 2. **全局唯一 primary 按钮**：工具栏的拉取 / 推送都是次级样式，提交才是主 CTA；
 * 3. **禁用规则**（AC-12）：已暂存 = 0 → 禁用（空态不再挂那行橙字，见 `hint` 的注释）；
 *    信息为空 → 禁用；身份未配置（R-6）→ 禁用 + 内联命令 + 重新检测；
 * 4. `Ctrl+Enter` 提交、`Enter` 换行。
 */
import { useRef, useState, type ReactElement } from 'react';

import * as ipc from '../lib/ipc';
import { copyText } from '../lib/clipboard';
import { AppError, errorText } from '../lib/err';
import { useCommitStuff } from '../hooks/useCommitStuff';
import { isBusyFor, useAppStore } from '../store';
import { IconWarn } from './Icons';
import { tip } from './Tooltip';

/** R-6 提示里给用户复制的两条命令（与 ERROR_INFO.COMMIT_IDENTITY_MISSING 一致）。 */
const IDENTITY_COMMANDS = [
  'git config --global user.name "你的名字"',
  'git config --global user.email "you@example.com"',
].join('\n');

export function CommitBox(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const status = useAppStore((state) => state.status);
  const msg = useAppStore((state) => state.msg);
  const setMsg = useAppStore((state) => state.setMsg);
  const pushAfter = useAppStore((state) => state.pushAfter);
  const setPushAfter = useAppStore((state) => state.setPushAfter);
  const busy = useAppStore((state) => state.busy);
  const activeTab = useAppStore((state) => state.activeTab);
  // 提交框只受**当前仓库**的写操作影响（A 在推送时切到 B，B 仍可提交）
  const busyHere = isBusyFor(busy, activeTab);
  const committing = useAppStore((state) => state.committing);
  const commitChanges = useAppStore((state) => state.commitChanges);
  const applyRepo = useAppStore((state) => state.applyRepo);
  const pushToast = useAppStore((state) => state.pushToast);

  const [rechecking, setRechecking] = useState(false);
  /*
   * v0.3.17（计划第 26 条）：「入袋」动效。
   * 动效自己调 `commitChanges`（几何、时序、失败退回都在 hook 里），
   * 这里只负责把**实测节点**交出去 —— 提交按钮、输入框、暂存行、两个落点。
   */
  const stuff = useCommitStuff();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const msgRef = useRef<HTMLTextAreaElement | null>(null);

  const changes = status?.changes ?? [];
  const stagedCount = changes.filter((change) => change.staged).length;
  const unstagedCount = changes.length - stagedCount;
  const hasMessage = msg.trim().length > 0;
  const userConfigured = repo?.userConfigured ?? false;
  /**
   * SVN：身份来自服务端账号（`userConfigured` 恒 true），两条命令提示里
   * `git add` / `git commit` 在工作副本上是假话 —— 换成 svn 自己的两条。
   */
  const isSvn = repo?.vcs === 'svn';
  /*
   * 「提交中」要一直持续到**卡片落地**（v0.4.7 起动效整套约 2s）。
   *
   * `committing` 只覆盖 `git commit` 本身，通常 100~300ms 就回来了 —— 如果按钮据此
   * 提前解锁，剩下那一秒多里它看着能点、点了却被钩子的 busy 守卫吞掉，像坏了。
   * 仪式感的前提是「这段时间按钮本来就不该能点」，所以把动效的 `active` 一并算进来。
   */
  const submitting = committing || stuff.active;
  const busyBlocked = busyHere || submitting;

  const canCommit = stagedCount > 0 && hasMessage && userConfigured && !busyBlocked;
  /**
   * 「这颗按钮现在是**忙**着，不是**没条件**」（v0.3.17）。
   *
   * 两种禁用长得完全不一样：忙是暂时的（`git commit` 在跑，最多几秒），要保住
   * 主按钮的实心底 + 反白字让人看清「提交中…」；空闲禁用（暂存区为空 / 没写文案 /
   * 身份没配）是「现在还不该点」，得退回中性灰，否则纯蓝看着像能点。
   * CSS 靠这个类分流（`.btn.primary[disabled].is-busy`），`aria-busy` 同步给读屏。
   */
  const busySubmitting = submitting;

  /**
   * 副文案：实时反映「将提交 N 个文件 · 另有 M 个未暂存不提交」（AC-12）。
   *
   * 只在**有已暂存文件**时才有一行字（v0.4.12）：暂存区空的时候原来会在按钮左边挂一句
   * 橙色「暂存区为空，先暂存文件才能提交」，而同一句话按钮的悬停气泡里已经写着
   * （`.ti-d`「暂存区为空，先把要提交的文件暂存起来」）—— 同一句说两遍，且橙色在
   * 一个「本来就没事可做」的状态里像在报警。空态交给禁用样式 + 气泡就够了。
   */
  const hint = `将提交 ${stagedCount} 个文件${
    unstagedCount > 0 ? ` · 另有 ${unstagedCount} 个未暂存不提交` : ''
  }`;

  const submit = (): void => {
    if (!canCommit) {
      return;
    }
    const button = buttonRef.current;
    if (button === null) {
      // 拿不到按钮就没有回执、也没有落点参照 —— 退回纯提交（不演）
      void commitChanges();
      return;
    }
    /*
     * 目的地按结果分流：
     * - 「提交后立即推送」且仓库有远端 → B 支，飞进**推送按钮**；
     * - 否则 → A 支，飞进**「历史」页签**（只作落点，不点亮、不切视图）。
     *
     * 两处都是**实测**：页签宽度随字号变、推送按钮中线随 caret 与计数变。
     */
    const pushSplit =
      pushAfter && (repo?.hasRemote ?? false)
        ? (document.querySelector('#pushBtn')?.closest('.tool-split') as HTMLElement | null)
        : null;
    /*
     * 「历史」页签按位置取第二颗按钮 —— `ViewSwitch` 不在本次可改文件里，
     * 所以用「文本里含『历史』」做二次校验：取不到就退回纯提交（不演），
     * 免得哪天页签改了结构、卡片飞到一个错的落点上去。
     */
    const tabs = [...document.querySelectorAll<HTMLElement>('.view-switch .vs-btn')];
    const historyTab = tabs.find((tab) => (tab.textContent ?? '').includes('历史')) ?? null;

    stuff.play({
      rows: [...document.querySelectorAll<HTMLElement>('.chg-pane.is-staged .chg-row')],
      button,
      message: msgRef.current,
      unstagedHead: document.querySelector<HTMLElement>('.chg-pane.is-unstaged .chg-group-title'),
      historyTab,
      pushSplit,
      /*
       * `quiet`：提交成功那条 toast 由动效按分支自己发，否则会和动效的播报重复成两条。
       * v0.4.4：视图不再随提交切换（两支都不切），所以这里只传 `quiet` —— 原先 B 支
       * 靠 `keepView: pushSplit !== null` 单独挡住「切到历史」，那个参数已随
       * `commitChanges` 一起删掉。
       */
      run: () => commitChanges({ quiet: true }),
    });
  };

  /** R-6：重新检测身份（重新拉一次概览即可）。 */
  const recheckIdentity = async (): Promise<void> => {
    if (repo === null) {
      return;
    }
    setRechecking(true);
    try {
      const snapshot = await ipc.refreshRepo(repo.path);
      applyRepo(snapshot);
      if (snapshot.userConfigured) {
        pushToast('ok', '身份已配置', '现在可以提交了');
      } else {
        pushToast('warn', '仍然没有读到 user.name / user.email', '确认命令是否执行成功，然后再点一次');
      }
    } catch (e) {
      const err = e instanceof AppError ? e : new AppError('GIT_FAILED', '重新检测失败', String(e));
      pushToast('error', '重新检测失败', errorText(err));
    } finally {
      setRechecking(false);
    }
  };

  const copyCommands = (): void => {
    void copyText(IDENTITY_COMMANDS).then((ok) => {
      if (ok) {
        pushToast('ok', '命令已复制', '粘贴到终端里执行，把名字和邮箱换成你自己的');
      } else {
        pushToast('warn', '复制失败，请手动选中上面的命令', '');
      }
    });
  };

  return (
    // v0.2.1：区域名随搬家一起改（`D-commit` → `E-commit`），组件已经在 E 区顶部。
    // `data-region` 只用作「这块在哪一区」的自述，`RegionLayer` 只认 A~F 单字母，
    // 所以这里没有定位副作用（全仓 `grep D-commit` 只有本文件一处引用）。
    <div className="commit-box" data-region="E-commit">
      {/* R-6：身份缺失时内联命令 + 重新检测（此时按钮同时被禁用） */}
      {userConfigured ? null : (
        <div className="inline-notice is-compact">
          <span className="in-ico">
            <IconWarn />
          </span>
          <span className="in-main">
            <span className="in-t">还没有配置 Git 身份，提交会被拒绝</span>
            <code className="in-cmd">{IDENTITY_COMMANDS}</code>
          </span>
          <span className="in-acts">
            <button className="link" type="button" onClick={copyCommands}>
              复制命令
            </button>
            <button
              className="link"
              type="button"
              disabled={rechecking}
              onClick={() => {
                void recheckIdentity();
              }}
            >
              {rechecking ? '检测中…' : '我已配置好，重新检测'}
            </button>
          </span>
        </div>
      )}

      <textarea
        ref={msgRef}
        id="msgBox"
        value={msg}
        placeholder="填写提交信息（必填），例如 feat: 增加分支筛选"
        spellCheck={false}
        onChange={(event) => {
          setMsg(event.target.value);
        }}
        onKeyDown={(event) => {
          // Ctrl+Enter 提交；单独 Enter 走默认换行（PRD S-30）
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />

      <div className="commit-actions">
        {/*
          svn 没有「推送」这个动作（更新=svn update、提交=svn commit），
          这颗开关在 svn 下点了也不会有任何效果 —— 直接不渲染，别留一颗点了没反应的按钮。
        */}
        {repo?.vcs === 'svn' ? null : (
          <button
            className={`switch ${pushAfter ? 'on' : ''}`}
            type="button"
            role="switch"
            aria-checked={pushAfter}
            disabled={busyBlocked}
            {...tip({ title: '提交后立即推送', desc: '提交成功后自动把当前分支推到上游' })}
            onClick={() => {
              setPushAfter(!pushAfter);
            }}
          >
            <span className="track" />
            提交后立即推送
          </button>
        )}

        {/* v0.2.1：E 区（400px）里这一行是整行宽度，长文案按单行截断（见
            `styles.css` 的 `.detail .commit-actions .hint`），气泡保住全文。
            v0.4.12：暂存区为空时整行不渲染 —— 那句话按钮气泡里已经有了 */}
        {stagedCount === 0 ? null : (
          <span className="hint" id="commitHint" {...tip(hint)}>
            {hint}
          </span>
        )}

        <span className="kbd-hint" {...tip('Ctrl + Enter')}>
          <kbd>Ctrl</kbd>
          <kbd>↵</kbd>
        </span>

        <button
          ref={buttonRef}
          className={`btn primary${busySubmitting ? ' is-busy' : ''}`}
          type="button"
          disabled={!canCommit}
          /* 忙碌时才报「忙」：空闲禁用是「没条件」，不是「正在处理」 */
          aria-busy={busySubmitting ? true : undefined}
          /*
           * 悬停提示按「为什么现在不能点」分四支，**不做一句兜底**：
           * 身份没配 → 指路 R-6 并给配置命令；暂存区空 → 说清先暂存；
           * 没写信息 → 说清缺什么；可以提交 → 主行固定「提交」，说明补快捷键与等价命令。
           */
          {...tip(
            !userConfigured
              ? {
                  title: '提交',
                  desc: '请先配置 Git 用户名与邮箱（R-6），否则 git 会拒绝这次提交',
                  /*
                   * 两条**分行**给：只给 `user.name` 的话用户照抄完仍会被拒（缺 email）。
                   * `.tip .ti-c` 是 `white-space: pre-wrap`，换行会真的换行；
                   * 挤成一行要在 300px 里折成两行，反而更难抄。
                   */
                  cmd: 'git config --global user.name "你的名字"\ngit config --global user.email "you@example.com"',
                }
              : stagedCount === 0
                ? {
                    title: '提交',
                    desc: '暂存区为空，先把要提交的文件暂存起来',
                    cmd: isSvn ? 'svn add <文件>' : 'git add <文件>',
                  }
                : !hasMessage
                  ? {
                      title: '提交',
                      desc: '填写提交信息后才能提交',
                      cmd: isSvn ? 'svn commit -m "提交说明"' : 'git commit -m "提交说明"',
                    }
                  : {
                      title: '提交',
                      desc: '提交已暂存的文件（Ctrl + Enter）',
                      cmd: isSvn ? 'svn commit -m "提交说明"' : 'git commit -m "提交说明"',
                    },
          )}
          onClick={submit}
        >
          {busySubmitting ? '提交中…' : '提交'}
        </button>
      </div>
    </div>
  );
}
