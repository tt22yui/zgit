/**
 * 贮藏消息（`git stash push -m <message>`）的**默认文案与长度上限**。
 *
 * 为什么单独抽成纯函数（v0.3.2）：
 * 这条文案有两个产出方 —— `store.stashCreate()` 无参调用时的兜底，
 * 和「新建贮藏」弹窗里预填、可编辑的那一份。写两遍必然漂移：只要有一边把
 * `WIP on <branch>: <base> <subject>` 的格式改了，用户就会看到「弹窗里写的是 A、
 * 贮藏列表里躺的是 B」——而这正是他刚刚确认过的动作。
 *
 * 这里不碰 store、不碰 IPC，只用字符串参数，因此可以单独跑单测
 * （`src/lib/stashMessage.test.ts`，与 `branchName.test.ts` 同一写法）。
 */
import { limitChars } from './tabs';

/**
 * 贮藏消息的字符上限（按**码点**计数，与 `limitChars` 同一口径）。
 *
 * 72 来自 git 原生 `WIP on <branch>: <base> <subject>` 在大仓库里的经验长度：
 * 再长就会把侧栏那一行的「几个文件 · 时间」挤掉。截断放在这里而不是让后端做，
 * 是为了让「输入框里看到的」就是「最终落盘的」。
 */
export const MAX_STASH_MESSAGE_CHARS = 72;

/** 默认文案需要的三样东西（都允许缺失，缺了按 git 自己的兜底写法拼）。 */
export interface StashMessageSource {
  /** 当前分支名；游离 HEAD 或拿不到时为 `null`（文案里落成 `HEAD`） */
  branch: string | null;
  /** 当前分支的提交 hash（完整或短都行，这里只取前 7 位） */
  baseHash: string;
  /** HEAD 那条提交的首行信息；空仓库 / 还没加载完时为 `null` */
  subject: string | null;
}

/** 按 git 的原生格式裁到上限（两个产出方都走它，截断口径不会分叉）。 */
export function clampStashMessage(text: string): string {
  return limitChars(text, MAX_STASH_MESSAGE_CHARS);
}

/**
 * 默认的 WIP 文案：`WIP on <branch>: <7位hash> <提交标题>`。
 *
 * 照着 git 自己的 `WIP on main: 9b43b16 feat: ...` 写：用户在终端里 `git stash list`
 * 看到的也是同一行，两边对得上才不会以为是两条不同的贮藏。
 */
export function defaultStashMessage({ branch, baseHash, subject }: StashMessageSource): string {
  const short = baseHash.slice(0, 7);
  const title = subject?.trim() ?? '';
  const tail = title === '' ? '' : ` ${title}`;
  return clampStashMessage(`WIP on ${branch ?? 'HEAD'}: ${short}${tail}`);
}
