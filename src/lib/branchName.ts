/**
 * 分支名校验（`git check-ref-format` 的主要拒绝条件，中文文案）。
 *
 * 单独放在 lib 里而不是组件文件里，原因有二：
 * 1. 可以单测；
 * 2. 组件文件只导出组件，Vite Fast Refresh 不会因「混合导出」而整页刷新。
 */

/** 与 git 冲突的字符：`~ ^ : ? * [ \`、控制字符，以及 `..`、`@{`。 */
const ILLEGAL = /[~^:?*[\\\x00-\x1f]/;

/**
 * 校验分支名。
 *
 * @param name 用户输入（内部会 trim）
 * @param existing 已存在分支名（本地 + 远程），用于重名检查
 * @returns 中文错误文案；空串表示通过
 */
export function validateBranchName(name: string, existing: readonly string[]): string {
  const trimmed = name.trim();
  if (trimmed === '') {
    return '分支名不能为空';
  }
  if (/\s/.test(trimmed)) {
    return '分支名不能包含空格';
  }
  if (existing.includes(trimmed)) {
    return '同名分支已存在';
  }
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/')) {
    return '分支名不能以 - 或 / 开头，也不能以 / 结尾';
  }
  if (trimmed.includes('..') || trimmed.includes('@{')) {
    return '分支名不能包含 .. 或 @{';
  }
  if (ILLEGAL.test(trimmed)) {
    return '分支名不能包含 ~ ^ : ? * [ \\ 等字符';
  }
  return '';
}
