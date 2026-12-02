/**
 * 「打开文件夹 / 选择文件」对话框封装（P0-1 / v0.3 T07）。
 *
 * 单独成模块是因为多处要用：标题栏标签条的 `+` 菜单、守卫空态页、设置里的「选择…」。
 */
import { open } from '@tauri-apps/plugin-dialog';

/**
 * 弹出系统目录选择器。
 *
 * @param title 对话框标题（默认「选择 Git 仓库文件夹」；历史右键导出补丁时换成别的说法）
 * @returns 选中的绝对路径；用户取消返回 null
 */
export async function pickFolder(title = '选择 Git 仓库文件夹'): Promise<string | null> {
  const picked = await open({
    directory: true,
    multiple: false,
    title,
  });
  if (typeof picked === 'string' && picked.trim() !== '') {
    return picked;
  }
  return null;
}

/**
 * 弹出系统「选择文件」对话框（v0.3，设置 → 工具 → 选择…）。
 *
 * 不需要新增后端命令：`lib.rs:444` 已注册 `tauri_plugin_dialog`。
 *
 * @returns 选中的绝对路径；用户取消返回 null
 */
export async function pickFile(title = '选择可执行文件'): Promise<string | null> {
  const picked = await open({
    directory: false,
    multiple: false,
    title,
  });
  if (typeof picked === 'string' && picked.trim() !== '') {
    return picked;
  }
  return null;
}
