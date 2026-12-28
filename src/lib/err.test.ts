/**
 * `lib/err.ts` 错误文案总表测试（P0-13 / R-1~R-11）。
 *
 * 契约（架构 §B4）：**错误码是唯一契约**，组件只 `switch (err.code)`。
 * 所以这张表必须对全部错误码全覆盖——漏一条，用户就会在某个失败场景下看到空白提示。
 * 这里用 `ERR_CODES`（`lib/types.ts` 里的运行时常量，`ErrCode` 由它推导）做表驱动枚举，
 * 新增码时 tsc 会先报 `ERROR_INFO` 缺项，这个测试再兜一层「文案不能为空 / 不能是英文占位」。
 */
import { describe, expect, it } from 'vitest';

import {
  AppError,
  ERROR_INFO,
  errorDetail,
  errorInfoOf,
  errorText,
  normalizeError,
  type ErrorActionKind,
} from './err';
import { ERR_CODES } from './types';

/** 至少包含一个汉字，用来挡「忘了翻译，直接写英文」的情况。 */
const CJK_RE = /[\u4e00-\u9fa5]/;

const VALID_ACTION_KINDS: readonly ErrorActionKind[] = [
  'retry',
  'pull-ff-only',
  'override-remote-tag',
  'open-terminal',
  'web-authorize',
  'copy-remote',
  'login-credential',
  'copy-public-key',
  'open-download-page',
  'open-editor',
  'recheck-git',
  'pick-folder',
  'git-init',
  'show-detail',
];

describe('ERROR_INFO · 全部错误码全覆盖（P0-13）', () => {
  it('ERR_CODES 恰好 29 个且无重复', () => {
    expect(ERR_CODES).toHaveLength(29);
    expect(new Set(ERR_CODES).size).toBe(29);
  });

  it('ERROR_INFO 的键集合与 ERR_CODES 完全一致（不多不少）', () => {
    expect(Object.keys(ERROR_INFO).sort()).toEqual([...ERR_CODES].sort());
  });

  it.each(ERR_CODES)('%s 有非空中文标题与合法的动作列表', (code) => {
    const info = ERROR_INFO[code];
    // 标题：非空、含汉字
    expect(info.title.trim().length).toBeGreaterThan(0);
    expect(info.title).toMatch(CJK_RE);
    // 说明：可以不写，但写了就必须是中文
    if (info.hint !== undefined) {
      expect(info.hint.trim().length).toBeGreaterThan(0);
      expect(info.hint).toMatch(CJK_RE);
    }
    // 「查看详细输出」开关必须是显式布尔
    expect(typeof info.showDetail).toBe('boolean');
    // 动作：kind 合法、label 非空中文、最多一个 primary
    const primaries = info.actions.filter((action) => action.primary === true);
    expect(primaries.length).toBeLessThanOrEqual(1);
    for (const action of info.actions) {
      expect(VALID_ACTION_KINDS).toContain(action.kind);
      expect(action.label.trim().length).toBeGreaterThan(0);
      expect(action.label).toMatch(CJK_RE);
    }
  });

  it('可展开 stderr 的错误码都必须 showDetail=true', () => {
    // R-7 / R-8 / R-11 明确要求能看原始输出
    expect(ERROR_INFO.NON_FAST_FORWARD.showDetail).toBe(true);
    expect(ERROR_INFO.STASH_CONFLICT.showDetail).toBe(true);
    expect(ERROR_INFO.AUTH_REQUIRED.showDetail).toBe(true);
    expect(ERROR_INFO.SSH_AUTH_REQUIRED.showDetail).toBe(true);
    expect(ERROR_INFO.GIT_FAILED.showDetail).toBe(true);
  });

  it('R-7：NON_FAST_FORWARD 的主按钮是「先拉取（--ff-only）」', () => {
    const primary = ERROR_INFO.NON_FAST_FORWARD.actions.find((action) => action.primary === true);
    expect(primary?.kind).toBe('pull-ff-only');
    expect(primary?.label).toBe('先拉取（--ff-only）');
  });

  /**
   * v0.3.4：R-11 从「复制仓库地址 / 打开终端」改成「登录 / 打开终端」。
   *
   * 预期行为变更（不是放宽断言）：原来两个动作都做不成那件事 ——
   * 应用内没有任何地方能填令牌，「复制地址」复制的东西还得用户自己拿去终端再用一次。
   * 现在主按钮就地展开令牌表单，填完直接重跑推送。
   *
   * v1.2.x：第二个动作换成「使用网页授权」（GitHub / Gitee 打开站点令牌页）。
   * 「打开终端」不再是表里的固定项，而是**弹窗按站点决定**的退路
   * （认不出的站点 / 本机存不住凭据时露出来），所以这里断言的是一对：
   * 表里给 `web-authorize`，且弹窗实现在没有网页授权时会退回终端。
   */
  it('R-11：AUTH_REQUIRED 的主按钮是「登录」，第二个动作是「使用网页授权」', () => {
    const kinds = ERROR_INFO.AUTH_REQUIRED.actions.map((action) => action.kind);
    expect(kinds).toContain('login-credential');
    expect(kinds).toContain('web-authorize');
    const primary = ERROR_INFO.AUTH_REQUIRED.actions.find((action) => action.primary === true);
    expect(primary?.kind).toBe('login-credential');
    expect(primary?.label).toBe('登录');
  });

  /**
   * SSH 的认证失败必须和 HTTP 的分开：前者没有令牌表单，只有「复制公钥 / 打开终端 / 重试」。
   *
   * 守住这条的是一句用户可感知的事实：在 SSH 远端上填令牌**永远没用**。
   */
  it('v0.3.4：SSH_AUTH_REQUIRED 给出「复制公钥」，且不出现令牌登录动作', () => {
    const kinds = ERROR_INFO.SSH_AUTH_REQUIRED.actions.map((action) => action.kind);
    expect(kinds).toContain('copy-public-key');
    expect(kinds).toContain('open-terminal');
    expect(kinds).toContain('retry');
    expect(kinds).not.toContain('login-credential');
  });

  it('标签冲突：同提交给「覆盖远端标签」，异提交只给终端（不提供一键覆盖）', () => {
    const same = ERROR_INFO.TAG_EXISTS_SAME_COMMIT.actions.find((action) => action.primary === true);
    expect(same?.kind).toBe('override-remote-tag');
    expect(same?.label).toBe('覆盖远端标签');
    expect(ERROR_INFO.TAG_EXISTS_SAME_COMMIT.showDetail).toBe(true);

    const otherKinds = ERROR_INFO.TAG_EXISTS_OTHER_COMMIT.actions.map((action) => action.kind);
    expect(otherKinds).toContain('open-terminal');
    expect(otherKinds).not.toContain('override-remote-tag');
    expect(ERROR_INFO.TAG_EXISTS_OTHER_COMMIT.showDetail).toBe(true);
  });

  it('AC-12：NOTHING_TO_COMMIT 的标题就是提交框的禁用提示', () => {
    expect(ERROR_INFO.NOTHING_TO_COMMIT.title).toBe('暂存区为空，先暂存文件才能提交');
  });
});

describe('errorText / errorDetail / errorInfoOf', () => {
  it('errorText 优先用后端 message，缺失时退回文案表标题', () => {
    const withMessage = new AppError('GIT_FAILED', 'fatal: not a git repository');
    expect(errorText(withMessage)).toBe('fatal: not a git repository');

    const placeholder = new AppError('GIT_FAILED', '操作失败', 'fatal: something');
    expect(errorText(placeholder)).toBe(ERROR_INFO.GIT_FAILED.title);

    const empty = new AppError('PATH_MISSING', '');
    expect(errorText(empty)).toBe(ERROR_INFO.PATH_MISSING.title);
  });

  /**
   * v0.3.17：后端 `error.rs::failed_command` 里这 7 条 message 已置空
   * （文案只在 `ERROR_INFO` 里留一份）。这里锁住「空 message → 表里的 title」
   * 这条兜底路径 —— 谁把这 7 条的后端文案重新写回去，那条重复就会复活；
   * 谁把 `errorText` 的兜底删掉，弹窗会变成空标题。
   */
  it('后端 message 为空 → 显示文案表里的 title（v0.3.17 去重后的依赖）', () => {
    const deduped = [
      'NOT_A_REPO',
      'AUTH_REQUIRED',
      'SSH_AUTH_REQUIRED',
      'NON_FAST_FORWARD',
      'DIVERGED',
      'NETWORK',
      'GIT_FAILED',
    ] as const;
    for (const code of deduped) {
      expect(errorText(new AppError(code, ''))).toBe(ERROR_INFO[code].title);
      // 顺带拒绝「白空格」这种半吊子置空
      expect(errorText(new AppError(code, '   '))).toBe(ERROR_INFO[code].title);
    }
  });

  it('errorDetail 把 null detail 归一成空串（可直接拼进 UI）', () => {
    expect(errorDetail(new AppError('BUSY', '忙'))).toBe('');
    expect(errorDetail(new AppError('BUSY', '忙', 'stderr 原文'))).toBe('stderr 原文');
  });

  it('errorInfoOf 对未知码兜底到 GIT_FAILED（防御后端新增码）', () => {
    const future = new AppError('SOME_NEW_CODE' as never, '新错误');
    expect(errorInfoOf(future)).toBe(ERROR_INFO.GIT_FAILED);
  });

  it('normalizeError 保留后端带回的 tagConflict（覆盖动作的入参来源）', () => {
    const err = normalizeError({
      code: 'TAG_EXISTS_SAME_COMMIT',
      message: '标签 v1 在本地和远端指向同一个提交',
      detail: 'git push\n ! [rejected] v1 -> v1 (already exists)',
      tagConflict: {
        tag: 'v1',
        remote: 'origin',
        sameCommit: true,
        localCommit: 'aaaaaaa',
        remoteCommit: 'aaaaaaa',
      },
    });
    expect(err.code).toBe('TAG_EXISTS_SAME_COMMIT');
    expect(err.tagConflict).toEqual({
      tag: 'v1',
      remote: 'origin',
      sameCommit: true,
      localCommit: 'aaaaaaa',
      remoteCommit: 'aaaaaaa',
    });
    // 普通错误没有这个字段 → null（组件不会误以为有标签可覆盖）
    expect(normalizeError({ code: 'GIT_FAILED', message: 'x', detail: null }).tagConflict).toBeNull();
  });
});
