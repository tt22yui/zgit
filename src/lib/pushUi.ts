/**
 * 推送按钮的「该显示什么」纯函数（v0.3.18）。
 *
 * 为什么单独成文件而不是写在 `Toolbar.tsx` 里：这颗按钮要表达九个局面
 * （发布分支 / 关联远端 / 已经同步 / 领先 / 落后 / 分叉 / 没 remote / 游离 HEAD /
 * 远端分支被删），每个局面有五个互相牵连的字段（标题、说明、数字、色调、可点性、
 * 点下去干什么）。塞在组件里只能靠 `? :` 嵌套读，谁也不敢改。
 *
 * 这里只做**映射**：输入是后端 `push_context` 的 `state` + 分支列表，
 * 输出是五个能直接铺到 DOM 上的值。判定表与 `src-tauri/src/git/push_ctx.rs`
 * 文件头那张表逐行对应，改一边必须改另一边。
 *
 * `ctx === null` 走的是**旧逻辑**（v0.3.18 之前那套「有没有 upstream + ahead」），
 * 它只会在两种情况下出现：后端那条命令还没回来（首帧），或者后端降级返回了空对象。
 * 保留它而不是显示空按钮 —— 按钮在首帧闪一下「推送」比整颗消失安静得多。
 */
import type { BranchSet, PushContext, PushStateKind } from './types';
import type { TipSpec } from '../components/Tooltip';

/** 点主按钮时该干什么：普通推送，还是先建关联。 */
export type PushUiAction = 'push' | 'link';

/** 主按钮的色调。`link` 是「关联远端」那一态专用的强调色（见 styles.css 的 `.tl-main`）。 */
export type PushUiTone = 'none' | 'link';

export interface PushUi {
  /** 按钮上那行小字（上游 / 分支名）：`.tl-cap` */
  cap: string;
  /** 主行动词（`.tl-main`）：推送 / 发布分支 / 关联远端 */
  main: string;
  /** 主行动词后面的数字；`null` = 不渲染那个 `<span>`（零不该占位） */
  count: number | null;
  tone: PushUiTone;
  /** 结构性不可用（没 remote / 游离 HEAD）。**忙碌态不在这里** —— 那是暂时的，由按钮自己叠加 */
  disabled: boolean;
  /** 多段式 tooltip：主行 / 说明 / 等价命令 */
  tip: TipSpec;
  onClick: PushUiAction;
}

/**
 * 这些状态下「强制推送」没有意义。
 *
 * 前五种是推不了 / 不需要覆盖；`synced` 是**两侧完全一致** —— 强推它什么都不会发生，
 * 只会让人误以为自己做了一件危险的事。`behind` 反而**要**留着：那正是「本地是旧值、
 * 我想用本地盖掉远端」的场景（强制更新解决不了，因为方向相反）。
 */
export const FORCE_PUSH_BLOCKED_STATES: readonly PushStateKind[] = [
  'noRemote',
  'detached',
  'newBranch',
  'upstreamDeleted',
  'needsLink',
  'synced',
];

/**
 * 某个状态为什么不能强推 —— 一条一句，直接当菜单项的 `title`。
 *
 * 不给统一的一句「当前状态不支持」：六种的下一步完全不同（配 remote / 切回分支 /
 * 直接发布 / 重建分支 / 只需关联 / 什么都不用做），混成一句等于什么都没说。
 */
export function forcePushBlockedReason(state: PushStateKind): string {
  switch (state) {
    case 'noRemote':
      return '这个仓库没有配置远程地址，无法强制推送';
    case 'detached':
      return '当前不在任何分支上（detached HEAD），无法强制推送';
    case 'newBranch':
      return '远端还没有这条分支，直接点「发布分支」即可';
    case 'upstreamDeleted':
      return '远端这条分支已被删除，重新发布即可，不需要覆盖';
    case 'needsLink':
      return '本地与远端是同一个提交，只需要建立关联';
    case 'synced':
      return '本地与远端完全一致，没有需要覆盖的东西（用本地覆盖远端）';
    default:
      return '用本地覆盖远端（远端会丢掉自己的提交）';
  }
}

/** 从上下文中取「上游名」：优先 `upstream`，没有就拼 `remote/branch`。 */
function upstreamNameOf(ctx: PushContext): string {
  if (ctx.upstream !== '') {
    return ctx.upstream;
  }
  if (ctx.remote !== '' && ctx.branch !== '') {
    return `${ctx.remote}/${ctx.branch}`;
  }
  return '';
}

/**
 * 推送上下文 → 按钮的五个字段（判定表见文件头）。
 *
 * @param ctx 后端 `push_context` 的返回；`null` = 还没拿到，走旧逻辑
 * @param branches 分支列表，只在 `ctx === null` 时用来还原旧文案
 */
export function derivePushUi(ctx: PushContext | null, branches: BranchSet): PushUi {
  if (ctx === null) {
    return legacyUi(branches);
  }

  const upstream = upstreamNameOf(ctx);
  const remote = ctx.remote === '' ? 'origin' : ctx.remote;
  const branch = ctx.branch;

  switch (ctx.state) {
    case 'noRemote':
      return {
        // 没有 remote 时上游名无从谈起：留「无上游」而不是空串，跟旧逻辑一致
        cap: '无上游',
        main: '推送',
        count: null,
        tone: 'none',
        disabled: true,
        tip: {
          title: '推送',
          desc: '这个仓库还没有配置远程地址，推送和拉取都用不了',
        },
        onClick: 'push',
      };
    case 'detached':
      return {
        cap: 'HEAD（游离）',
        main: '推送',
        count: null,
        tone: 'none',
        disabled: true,
        tip: {
          title: '推送',
          desc: '当前不在任何分支上（detached HEAD），先切回一个分支才能推送',
        },
        onClick: 'push',
      };
    case 'newBranch':
      return {
        cap: branch,
        main: '发布分支',
        count: null,
        tone: 'none',
        disabled: false,
        tip: {
          title: '发布分支',
          desc: `远端还没有 ${remote}/${branch}，首次推送会自动建立关联`,
          cmd: `git push -u ${remote} ${branch}`,
        },
        onClick: 'push',
      };
    case 'upstreamDeleted':
      return {
        cap: branch,
        main: '发布分支',
        count: null,
        tone: 'none',
        disabled: false,
        tip: {
          title: '发布分支',
          desc: `远端这条分支已被删除，重新发布会重建并改关联`,
          cmd: `git push -u ${remote} ${branch}`,
        },
        onClick: 'push',
      };
    case 'needsLink':
      return {
        cap: upstream,
        main: '关联远端',
        count: null,
        tone: 'link',
        disabled: false,
        tip: {
          title: '关联远端',
          desc: `本地与 ${upstream} 是同一个提交，只缺关联`,
          cmd: `git branch --set-upstream-to=${upstream} ${branch}`,
        },
        onClick: 'link',
      };
    case 'behind':
      return {
        cap: upstream,
        main: '推送',
        count: null,
        tone: 'none',
        disabled: false,
        tip: {
          title: '推送',
          desc: `远端有 ${ctx.behind} 个新提交，先拉取`,
          cmd: 'git push',
        },
        onClick: 'push',
      };
    case 'diverged':
      return {
        cap: upstream,
        main: '推送',
        count: ctx.ahead,
        tone: 'none',
        disabled: false,
        tip: {
          title: '推送',
          desc: '远端与本地已分叉，普通推送会被拒绝',
          cmd: 'git push',
        },
        onClick: 'push',
      };
    case 'synced':
      return {
        cap: upstream,
        main: '推送',
        count: null,
        tone: 'none',
        disabled: false,
        tip: {
          title: '推送',
          desc: '没有需要推送的提交',
          cmd: 'git push',
        },
        onClick: 'push',
      };
    case 'ahead':
    default:
      return {
        cap: upstream,
        main: '推送',
        /*
         * `ahead === 0` 时**不渲染数字位**，而不是渲染一个「0」。
         *
         * 后端理论上不会给出「`state: 'ahead'` 且 ahead=0」（那是 `synced`），但这条
         * 分支是 `default`，也是上下文刚刷新到一半时唯一能落到的地方。旧实现
         * （`noUpstream || ahead === 0 ? null : …`）在这里就是隐藏 —— 保留这个行为：
         * 「推送 0」比「推送」更让人困惑，用户会以为按钮坏了。
         */
        count: ctx.ahead === 0 ? null : ctx.ahead,
        tone: 'none',
        disabled: false,
        tip: {
          title: '推送',
          desc: ctx.ahead === 0 ? '没有需要推送的提交' : `${ctx.ahead} 个待推送提交`,
          cmd: 'git push',
        },
        onClick: 'push',
      };
  }
}

/**
 * `ctx === null` 时的旧逻辑（v0.3.18 之前 `Toolbar` 里那几行 `? :` 的原样搬运）。
 *
 * 判断依据只有「有没有 upstream」和「ahead 几」，所以它**分不清**
 * 「从没推过」和「远端被删了」—— 这正是新方案要解决的问题，这里只为兜首帧。
 */
function legacyUi(branches: BranchSet): PushUi {
  const current = branches.local.find((item) => item.isCurrent) ?? branches.local[0] ?? null;
  const ahead = current?.ahead ?? 0;
  const noUpstream = current !== null && current.upstream === null;
  const branchName = current?.name ?? '当前分支';
  const cap = noUpstream ? branchName : (current?.upstream ?? '无上游');
  const main = noUpstream ? '发布分支' : '推送';

  let tip: TipSpec;
  if (noUpstream) {
    tip = {
      title: '发布分支',
      desc: `把「${branchName}」发布到远端：首次推送会自动建立并关联上游`,
      cmd: `git push -u origin ${branchName}`,
    };
  } else if (ahead === 0) {
    tip = { title: '推送', desc: '没有需要推送的提交', cmd: 'git push' };
  } else {
    tip = { title: '推送', desc: `${ahead} 个待推送提交`, cmd: 'git push' };
  }

  return {
    cap,
    main,
    count: noUpstream || ahead === 0 ? null : ahead,
    tone: 'none',
    disabled: false,
    tip,
    onClick: 'push',
  };
}
