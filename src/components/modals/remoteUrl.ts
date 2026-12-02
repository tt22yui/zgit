/**
 * 从远端地址里取主机名（v0.3.4，v0.3.17 拆分自 `components/Modal.tsx`）。
 *
 * 归属说明：这段逻辑原来长在 `Modal.tsx` 里，只因为它是登录表单（`ErrorModal`）的
 * 前置计算。拆文件时它跟着「谁在用」走会破坏 `Modal.tsx` 的导出面，所以单独成文件、
 * 由 `Modal.tsx` 原样 re-export —— 外部 `import { hostFromRemoteUrl } from '../Modal'`
 * 一个字都不用改。
 *
 * 登录表单要把令牌存到「某个主机」名下（`git credential approve` 的 `host=`），
 * 而应用里唯一能拿到主机的地方就是 remote URL。四种写法都要认：
 * `https://github.com/a/b.git`、`https://user@github.com:443/a/b`、
 * `git@github.com:a/b.git`、`ssh://git@github.com:22/a/b.git`。
 *
 * 取不出来返回空串 —— 调用方据此拦住提交，并让用户去终端配置（凭空猜一个主机名
 * 写进凭据助手，比不做更糟）。
 */
export function hostFromRemoteUrl(url: string): string {
  const text = url.trim();
  if (text === '') {
    return '';
  }
  // scp 风格：`git@github.com:a/b.git`（没有 `://`，主机在 `@` 之后、`:` 之前）
  const scp = /^[^/@\s]+@([^:/\s]+):/.exec(text);
  if (scp !== null) {
    return (scp[1] ?? '').toLowerCase();
  }
  // 带协议：剥掉 `scheme://` 与可选的 `user@`，再剥端口
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]+@)?([^/?#\s]+)/i.exec(text);
  if (withScheme !== null) {
    return (withScheme[1] ?? '').replace(/:\d+$/, '').toLowerCase();
  }
  return '';
}
