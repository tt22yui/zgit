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
  /** 该程序的**默认**安装路径（`''` = 没有固定路径，如「系统默认程序」） */
  p: string;
  /**
   * 默认路径之外的常见安装位置（v1.3，可省略）。
   *
   * 为什么需要：判断「本机装没装」只看 `p` 会漏掉一片人 —— 同一款 VS Code
   * 可能装在 `Program Files (x86)`、`%LOCALAPPDATA%\Programs`、`D:\Tools` 或用户目录。
   * 探测（`probe_tools`）会把这些位置和 PATH 一起试，命中任一就算装了。
   *
   * 这里仍然保留 `%USER%` / `%HOME%` 占位符：探测与启动都由**后端**替换，
   * 前端只存字符串（见文件头）。
   */
  alt?: readonly string[];
}

/**
 * 「自定义」这一档的 key（v1.3）。
 *
 * 它**不在** `toolList()` 的表里：表里每一项都是「一个具体程序 + 它的常见安装位置」，
 * 而「自定义」是「用户自己指一个文件」—— 没有默认路径、不参与探测、不可被过滤掉。
 * 存进偏好时与预设共用同一个字段（`prefs.editor`），靠这个值区分。
 */
export const CUSTOM_KEY = 'custom';

/** 这个 key 是不是「自定义」档。 */
export function isCustomKey(key: string): boolean {
  return key === CUSTOM_KEY;
}

/**
 * 外部编辑器（含「系统默认程序」）—— Windows。
 *
 * `alt` 只放**真实存在过**的安装位置：VS Code 的 32 位版与用户级安装、Sublime 3 的目录名、
 * Notepad++ 的 x86 目录。不放「理论上可能有」的猜测 —— 探测表越长，装没装这件事越难讲清。
 */
export const EDITORS: readonly ToolOption[] = [
  {
    k: 'vscode',
    n: 'Visual Studio Code',
    p: 'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
    alt: [
      'C:\\Program Files (x86)\\Microsoft VS Code\\bin\\code.cmd',
      'C:\\Users\\%USER%\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd',
    ],
  },
  {
    k: 'cursor',
    n: 'Cursor',
    p: 'C:\\Users\\%USER%\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
    alt: ['C:\\Program Files\\Cursor\\Cursor.exe'],
  },
  {
    k: 'sublime',
    n: 'Sublime Text',
    p: 'C:\\Program Files\\Sublime Text\\sublime_text.exe',
    alt: ['C:\\Program Files\\Sublime Text 3\\sublime_text.exe'],
  },
  {
    k: 'notepadpp',
    n: 'Notepad++',
    p: 'C:\\Program Files\\Notepad++\\notepad++.exe',
    alt: ['C:\\Program Files (x86)\\Notepad++\\notepad++.exe'],
  },
  { k: 'system', n: '系统默认程序', p: '' },
];

/** 外部资源管理器 —— Windows。 */
export const FILESMGR: readonly ToolOption[] = [
  { k: 'explorer', n: 'Windows 资源管理器', p: 'C:\\Windows\\explorer.exe' },
  {
    k: 'totalcmd',
    n: 'Total Commander',
    p: 'C:\\Program Files\\totalcmd\\TOTALCMD64.EXE',
    alt: ['C:\\Program Files (x86)\\totalcmd\\TOTALCMD64.EXE', 'C:\\totalcmd\\TOTALCMD64.EXE'],
  },
  {
    k: 'dopus',
    n: 'Directory Opus',
    p: 'C:\\Program Files\\GPSoftware\\Directory Opus\\dopus.exe',
    alt: ['C:\\Program Files (x86)\\GPSoftware\\Directory Opus\\dopus.exe'],
  },
  {
    k: 'doublecmd',
    n: 'Double Commander',
    p: 'C:\\Program Files\\Double Commander\\doublecmd.exe',
    alt: ['C:\\Program Files (x86)\\Double Commander\\doublecmd.exe'],
  },
];

/** Shell —— Windows。 */
export const SHELLS: readonly ToolOption[] = [
  { k: 'cmd', n: 'Command Prompt', p: 'C:\\Windows\\System32\\cmd.exe' },
  {
    k: 'powershell',
    n: 'PowerShell',
    p: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  },
  {
    k: 'pwsh',
    n: 'PowerShell 7',
    p: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    alt: ['C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe'],
  },
  {
    k: 'gitbash',
    n: 'Git Bash',
    p: 'C:\\Program Files\\Git\\bin\\bash.exe',
    alt: [
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Users\\%USER%\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
    ],
  },
  {
    k: 'wt',
    n: 'Windows Terminal',
    p: 'C:\\Users\\%USER%\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
    /*
     * `wt.exe` 是「应用执行别名」：**0 字节的 reparse point**，目标在 WindowsApps 的
     * 版本化目录里。`is_file()` 对它返回 false（实测：`existsSync` false、
     * `lstatSync` 正常），所以后端探测用 `symlink_metadata` 兜这一档 —— 见 `system/tools.rs`。
     */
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
  {
    k: 'vscode',
    n: 'Visual Studio Code',
    p: '/Applications/Visual Studio Code.app',
    alt: ['%HOME%/Applications/Visual Studio Code.app'],
  },
  { k: 'cursor', n: 'Cursor', p: '/Applications/Cursor.app', alt: ['%HOME%/Applications/Cursor.app'] },
  {
    k: 'sublime',
    n: 'Sublime Text',
    p: '/Applications/Sublime Text.app',
    alt: ['%HOME%/Applications/Sublime Text.app'],
  },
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

/** 取显示名时要剥掉的已知可执行 / 应用后缀（小写比较，保留原文件名的大小写）。 */
const NAME_SUFFIXES: readonly string[] = ['.exe', '.cmd', '.bat', '.com', '.lnk', '.app', '.sh'];

/** 自定义档路径为空时的兜底显示名（跨平台迁移后路径可能被清掉）。 */
const CUSTOM_FALLBACK_NAME = '自定义程序';

/**
 * 去掉粘贴进来的双引号（Windows 资源管理器「复制为路径」会带成对引号）。
 *
 * 两种形态都要认：
 * 1. 整串被一对引号包住 —— `"D:\App\CodeBuddy\CodeBuddy.exe"`，这是「复制为路径」的原样输出；
 * 2. 只剩一侧 —— 用户手动删了一半，或引号恰好落在末段里（`CodeBuddy.exe"`）。
 *
 * 为什么不直接 `replace(/"/g, '')`：那会把路径**中间**的引号也吃掉，一个本来能认的
 * 名字会被改坏。而落单的一侧可以放心删：Windows 文件名里 `"` 是非法字符，
 * 「程序名的一部分」这种可能性不存在。
 */
function stripQuotes(value: string): string {
  const paired = value.replace(/^"(.*)"$/, '$1');
  if (paired !== value) {
    return paired;
  }
  return value.replace(/^"/, '').replace(/"$/, '');
}

/**
 * 某类工具、某个 key 在 UI 上的**显示名**（提示气泡 / toast 用）。
 *
 * ## 为什么不能直接 `progOf(toolList(kind), key).n`
 *
 * 1. `progOf` 在 key 找不到时兜底到 `list[0]`，而编辑器表的 `list[0]` 恰好是 `vscode`；
 * 2. `'custom'` **有意不在** `toolList()` 的表里（见 `CUSTOM_KEY` 的注释：它没有默认路径、
 *    不参与探测），于是 `progOf(toolList('editor'), 'custom')` 必然回落成
 *    「Visual Studio Code」—— 用户明明选了 CodeBuddy，实际也确实用 CodeBuddy 打开了，
 *    按钮提示与成功 toast 却写着 VS Code。这正是本函数要消掉的那种「说的和做的不一致」。
 *
 * ## 自定义档为什么从路径里取文件名
 *
 * 自定义档没有名字可查，路径是唯一的线索。这里**不用** `normalizePath()`：它会
 * `toLowerCase()`，显示名会变成 `codebuddy` —— 能认出来但很难看。所以只把分隔符
 * 统一成 `/` 后取最后一段，大小写原样保留。
 *
 * 后缀只剥已知的那几个：`D:\Tools\myeditor` 这种没有后缀（或后缀不在集合里）时
 * 原样返回，盲目 `slice` 会得到 `myedi` 这种更糟的结果。
 *
 * @param kind 工具类别（非自定义档按它查表）
 * @param key 偏好里存的 key（`vscode` / `custom`…）
 * @param path 偏好里存的路径（只有自定义档用得上）
 * @param platform 目标平台；默认当前平台
 */
export function toolName(
  kind: ToolKind,
  key: string,
  path: string,
  platform: Platform = PLATFORM,
): string {
  if (!isCustomKey(key)) {
    return progOf(toolList(kind, platform), key).n;
  }
  const trimmed = path.trim().replace(/\\/g, '/');
  /*
   * Windows 资源管理器 Shift+右键「复制为路径」给的是带**成对**引号的形式
   * （`"D:\App\CodeBuddy\CodeBuddy.exe"`）—— 用户整段粘贴过来是常态。
   * 不剥引号的话末段会变成 `CodeBuddy.exe"`：后缀不匹配、名字末尾还多一个引号。
   *
   * 顺序有讲究：先剥**整串**的引号再切末段，否则首引号随第一段被切走、
   * 末段只剩一个落单的尾引号，成对匹配就再也对不上了。末段再剥一次兜「只有末段带引号」。
   * 剥完才判空，于是 `""` 这种退化成空串的写法会落到「自定义程序」。
   */
  const base0 = stripQuotes(trimmed).split('/').pop() ?? '';
  /*
   * 剥完引号还要再 `trim()` 一次：`path.trim()` 发生在**剥引号之前**，于是
   * `'" "'`（引号里就一个空格 —— 复制粘贴时手抖很容易留下）会剥成一个 `' '`，
   * 判空判不到、后缀也剥不到，toast 最后变成「用  打开项目」。
   * 只做这一处 trim（不是「判空用 trim、返回值不 trim」那种双份逻辑），
   * 顺手把 `" CodeBuddy.exe "` 这种连空白一起粘进来的形态也收干净。
   */
  const base = stripQuotes(base0).trim();
  if (base === '') {
    return CUSTOM_FALLBACK_NAME;
  }
  const lower = base.toLowerCase();
  for (const suffix of NAME_SUFFIXES) {
    // 长度必须大于后缀长度：文件名恰好叫 `.exe` 时不该被剥成空串
    if (lower.endsWith(suffix) && base.length > suffix.length) {
      return base.slice(0, base.length - suffix.length);
    }
  }
  return base;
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

/* ============================ 安装探测（v1.3） ============================ */

/** 三类工具的枚举（探测一次要按这个顺序批量问）。 */
export const TOOL_KINDS = ['editor', 'filesMgr', 'shell'] as const;

/** 探测请求里的一项：某类工具的某个预设，连同它的候选路径表。 */
export interface ToolProbeItem {
  kind: ToolKind;
  key: string;
  /** 默认路径 + `alt`，已去掉空项；**保持占位符原样**（后端替换后再判存在） */
  candidates: string[];
}

/** 一个选项的候选路径表（`p` + `alt`，丢掉空串）。 */
export function candidatesOf(option: ToolOption): string[] {
  return [option.p, ...(option.alt ?? [])].filter((path) => path !== '');
}

/**
 * 拼一次批量探测请求（三类工具、全部预设）。
 *
 * `p === ''` 的项（系统默认程序 / Finder / 终端）**不进请求**：它们没有可探的位置，
 * 后端永远「找不到」，那会让「系统默认程序」从下拉里消失 —— 而它恰恰是必须永远在的兜底。
 *
 * @param platform 目标平台；默认当前平台（单测可注入）
 */
export function probeRequest(platform: Platform = PLATFORM): ToolProbeItem[] {
  const out: ToolProbeItem[] = [];
  for (const kind of TOOL_KINDS) {
    for (const option of toolList(kind, platform)) {
      const candidates = candidatesOf(option);
      if (candidates.length === 0) {
        continue;
      }
      out.push({ kind, key: option.k, candidates });
    }
  }
  return out;
}

/**
 * 探测结果的键：`<kind>:<key>`。
 *
 * 三类工具里 `vscode` / `cursor` 之类不会重名，但 `custom` 会在三组里同时出现，
 * 所以键必须带 kind —— 只用 key 的话编辑器选了自定义，资源管理器也会跟着变。
 */
export function probeKey(kind: ToolKind, key: string): string {
  return `${kind}:${key}`;
}

/** 探测结果表：`<kind>:<key>` → 命中的路径（`null` = 本机没找到）。 */
export type ToolProbeMap = Record<string, string | null>;

/**
 * 这个预设在本机「装了」吗。
 *
 * @param probes 探测结果；`null` = **还没探完** → 一律当作装了。
 *   不能按「没探到」处理：打开设置页的那几十毫秒里，三个下拉会先塌成「什么都没装」，
 *   再跳回来 —— 那种闪动比「暂时多列几个」难看得多。
 */
export function toolInstalled(
  probes: ToolProbeMap | null,
  kind: ToolKind,
  option: ToolOption,
): boolean {
  if (candidatesOf(option).length === 0) {
    // 系统默认程序 / Finder / 终端：永远在（它们不靠路径工作）
    return true;
  }
  if (probes === null) {
    return true;
  }
  const hit = probes[probeKey(kind, option.k)];
  return hit !== undefined && hit !== null && hit !== '';
}

/** 探测到的实际路径（没探到 / 还没探 → 表里的默认路径，供菜单显示）。 */
export function probedPath(
  probes: ToolProbeMap | null,
  kind: ToolKind,
  option: ToolOption,
): string {
  const hit = probes?.[probeKey(kind, option.k)];
  return hit !== undefined && hit !== null && hit !== '' ? hit : option.p;
}

/** 路径归一化：分隔符统一成 `/`、去尾部斜杠、转小写（跨平台比较用）。 */
export function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 两个路径是不是同一个（大小写 / 分隔符 / 尾部斜杠都不敏感）。 */
export function isSamePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

/**
 * 这个路径是不是该预设的**标准位置**（v1.3 迁移用）。
 *
 * 命中判据两条，任一成立即可：
 * 1. 与候选表里某个路径完全相同（忽略大小写与分隔符）—— 用户没改过路径；
 * 2. **文件名**与某个候选相同 —— 覆盖「存的路径是展开过的」这种：
 *    候选是 `C:\Users\%USER%\...\wt.exe`，而探测命中后回来的是
 *    `C:\Users\张三\...\wt.exe`，两者字符串不等，但明显是同一个位置。
 *
 * 为什么只认标准位置：新规则下「预设」的语义就是「用它装在该在的地方」。
 * 路径跑到别处（`D:\App\CodeBuddy\CodeBuddy.exe` 配着 vscode）就不再是预设，
 * 而是「自定义」—— 判据宽松一点就会让这条规则形同虚设。
 */
export function isStandardPath(
  kind: ToolKind,
  key: string,
  path: string,
  platform: Platform = PLATFORM,
): boolean {
  const option = toolList(kind, platform).find((item) => item.k === key);
  if (option === undefined) {
    return false;
  }
  const want = normalizePath(path);
  if (want === '') {
    return false;
  }
  const nameOf = (raw: string): string => normalizePath(raw).split('/').pop() ?? '';
  return candidatesOf(option).some(
    (candidate) => normalizePath(candidate) === want || nameOf(candidate) === nameOf(want),
  );
}
