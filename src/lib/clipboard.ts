/**
 * ZGit · 剪贴板（带降级路径）
 *
 * WebView2 里 `navigator.clipboard` 需要安全上下文（Tauri 的 `tauri://localhost` 满足），
 * 但用户可能禁用剪贴板权限，所以保留 `execCommand('copy')` 兜底，
 * 避免 R-6 / R-11 的「复制命令」「复制仓库地址」在个别机器上静默失效。
 */

/**
 * 复制文本到剪贴板。
 *
 * @param text 要复制的原文（多行命令也原样复制）
 * @returns 是否复制成功（失败时调用方应当提示用户手动复制）
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyByExecCommand(text);
  }
}

/** `document.execCommand('copy')` 兜底实现（同步 API，需要临时 textarea）。 */
function copyByExecCommand(text: string): boolean {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
