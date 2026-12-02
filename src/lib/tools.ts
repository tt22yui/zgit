/**
 * ZGit · 「工具」设置里的程序表（Windows / macOS 各一套）
 *
 * 纯数据 + 纯函数，可单测。`%USER%` / `%HOME%` 由**后端**替换（`shell.rs::expand_placeholders`），
 * 前端只负责把字符串存进偏好。
 *
 * ## 为什么有两套表
 *
 * 改造前三张表全是 `C:\...` 路径，macOS 上必然一个都拉不起来。这里保留
 * `EDITORS` / `FILESMGR` / `SHELLS` 三个导出**等于 Windows 表**（既有测试与调用零改动），
 * 另加 `MAC_*` 三张；取值统一走 `toolList(kind, platform)`。
 *
 * ## 为什么 Finder / 终端用空串
 *
 * mac 上「系统默认的资源管理器 / 终端」没有稳定路径：Finder 在
 * `/System/Library/CoreServices/Finder.app`（不同大版本会变），`Terminal.app` 也在
 * `/System/Applications/` 与 `/Applications/` 之间搬过。空串会让后端落到「legacy 分支」，
 * 由 `/usr/bin/open`（或 `open -a Terminal`）交给系统自己解析 —— 不写死路径就不会失效。
 */
import { PLATFORM, type Platform } from './platform';

/** 一组可选程序。 */
export interface ToolOption {
  /** 存进偏好的 key（`vscode` / `cmd` / `explorer`…） */
  k: string;
  /** 下拉里显示的名字 */
  n: string;
  /** 该程序的默认安装路径（`''` = 没有固定路径，如「系统默认程序」） */
  p: string;
}

/** 外部编辑器（含「系统默认程序」）—— Windows。 */
export const EDITORS: readonly ToolOption[] = [
  { k: 'vscode', n: 'Visual Studio Code', p: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd' },
  { k: 'cursor', n: 'Cursor', p: 'C:\\Users\\%USER%\\AppData\\Local\\Programs\\cursor\\Cursor.exe' },
  { k: 'sublime', n: 'Sublime Text', p: 'C:\\Program Files\\Sublime Text\\sublime_text.exe' },
  { k: 'notepadpp', n: 'Notepad++', p: 'C:\\Program Files\\Notepad++\\notepad++.exe' },
  { k: 'system', n: '系统默认程序', p: '' },
];

/** 外部资源管理器 —— Windows。 */
export const FILESMGR: readonly ToolOption[] = [
  { k: 'explorer', n: 'Windows 资源管理器', p: 'C:\\Windows\\explorer.exe' },
  { k: 'totalcmd', n: 'Total Commander', p: 'C:\\Program Files\\totalcmd\\TOTALCMD64.EXE' },
  { k: 'dopus', n: 'Directory Opus', p: 'C:\\Program Files\\GPSoftware\\Directory Opus\\dopus.exe' },
  { k: 'doublecmd', n: 'Double Commander', p: 'C:\\Program Files\\Double Commander\\doublecmd.exe' },
];

/** Shell —— Windows。 */
export const SHELLS: readonly ToolOption[] = [
  { k: 'cmd', n: 'Command Prompt', p: 'C:\\Windows\\System32\\cmd.exe' },
  {
    k: 'powershell',
    n: 'PowerShell',
    p: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  },
  { k: 'pwsh', n: 'PowerShell 7', p: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
  { k: 'gitbash', n: 'Git Bash', p: 'C:\\Program Files\\Git\\bin\\bash.exe' },
  {
    k: 'wt',
    n: 'Windows Terminal',
    p: 'C:\\Users\\%USER%\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
  },
];

/**
 * 外部编辑器 —— macOS。
 *
 * 填 `.app` 包路径而不是里面的可执行文件：后端靠「`is_dir()` 且以 `.app` 结尾」
 * 来认它（`.app` 是**目录**，`is_file()` 永远是 false），然后走 `open -a <app> <path>`。
 * 这样交给 LaunchServices 处理，签名 / 沙箱 / 已运行实例复用都由系统负责。
 */
export const MAC_EDITORS: readonly ToolOption[] = [
  { k: 'vscode', n: 'Visual Studio Code', p: '/Applications/Visual Studio Code.app' },
  { k: 'cursor', n: 'Cursor', p: '/Applications/Cursor.app' },
  { k: 'sublime', n: 'Sublime Text', p: '/Applications/Sublime Text.app' },
  { k: 'system', n: '系统默认程序', p: '' },
];

/** 外部资源管理器 —— macOS（`finder` 用空串走系统默认，见文件头）。 */
export const MAC_FILESMGR: readonly ToolOption[] = [
  { k: 'finder', n: 'Finder', p: '' },
  { k: 'forklift', n: 'ForkLift', p: '/Applications/ForkLift.app' },
  { k: 'pathfinder', n: 'Path Finder', p: '/Applications/Path Finder.app' },
];

/** 终端程序 —— macOS（`terminal` 用空串走系统默认，见文件头）。 */
export const MAC_SHELLS: readonly ToolOption[] = [
  { k: 'terminal', n: '终端', p: '' },
  { k: 'iterm', n: 'iTerm', p: '/Applications/iTerm.app' },
  { k: 'warp', n: 'Warp', p: '/Applications/Warp.app' },
];

/** 三类工具的键名（与 `UiPrefs` 的字段一致）。 */
export type ToolKind = 'editor' | 'filesMgr' | 'shell';

/**
 * 取某类工具的程序表。
 *
 * @param kind 工具类别
 * @param platform 目标平台；默认当前平台（Windows 上老调用点零改动）
 */
export function toolList(kind: ToolKind, platform: Platform = PLATFORM): readonly ToolOption[] {
  if (platform === 'mac') {
    switch (kind) {
      case 'editor':
        return MAC_EDITORS;
      case 'filesMgr':
        return MAC_FILESMGR;
      case 'shell':
        return MAC_SHELLS;
      default:
        return MAC_EDITORS;
    }
  }
  switch (kind) {
    case 'editor':
      return EDITORS;
    case 'filesMgr':
      return FILESMGR;
    case 'shell':
      return SHELLS;
    default:
      return EDITORS;
  }
}

/** 取某类工具的全部合法 key（供偏好校验 / 迁移用）。 */
export function toolKeys(kind: ToolKind, platform: Platform = PLATFORM): readonly string[] {
  return toolList(kind, platform).map((item) => item.k);
}

/** 库里找不到该 key 时兜底到第一个程序（与原型 `progOf` 一致）。 */
export function progOf(list: readonly ToolOption[], key: string): ToolOption {
  return list.find((item) => item.k === key) ?? (list[0] as ToolOption);
}

/** 某类工具、某个 key 的默认安装路径（找不到返回空串）。 */
export function defaultPathOf(kind: ToolKind, key: string, platform: Platform = PLATFORM): string {
  return progOf(toolList(kind, platform), key).p;
}

/**
 * 该平台某类工具的默认 key（= 表里第一项）。
 *
 * 用于偏好迁移：「Windows 老偏好在 mac 上打开」时，`cmd` / `explorer` 这类 key
 * 在 mac 表里不存在，要换成 mac 的默认项。
 */
export function defaultKeyOf(kind: ToolKind, platform: Platform = PLATFORM): string {
  return (toolList(kind, platform)[0] as ToolOption).k;
}

/** Windows 盘符绝对路径：`C:\`、`d:/`…（大小写不敏感，任意盘符）。 */
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

/**
 * 这个路径是不是**别的平台**的（跨平台偏好迁移用，纯函数）。
 *
 * - `mac`：形如 `<盘符>:\` 或 `<盘符>:/`（**任意盘符**，D:\ 也常见：工具装在 D 盘），
 *   或以 `.exe` / `.cmd` / `.bat` 结尾（Windows 可执行 / 脚本）→ true；
 * - `windows`：以 `/` 开头（POSIX 绝对路径）→ true；
 * - 空串 → false（空串 = 「系统默认程序」，是合法值，不能当外来路径清掉）。
 *
 * 只判「明显属于另一个平台」的形态：用户手填的跨平台路径（如 mac 上的
 * `/opt/homebrew/bin/code`）在 mac 上不算外来，在 Windows 上算 —— 这正是想要的。
 *
 * 盘符用正则而不用 `startsWith('c:\\')`：只认 C 盘会让 `D:\Tools\code`（无 `.exe` 后缀）
 * 这种路径在 mac 上被原样保留，随后后端报「找不到 D:\Tools\code」—— 迁移等于没做。
 */
export function isForeignPath(path: string, platform: Platform): boolean {
  if (path === '') {
    return false;
  }
  if (platform === 'mac') {
    const lower = path.toLowerCase();
    return (
      WINDOWS_DRIVE.test(path) ||
      lower.endsWith('.exe') ||
      lower.endsWith('.cmd') ||
      lower.endsWith('.bat')
    );
  }
  return path.startsWith('/');
}
