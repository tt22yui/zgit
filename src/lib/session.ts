/**
 * 标签页会话的持久化（v0.7：从 `localStorage` 迁到 `prefs.json`）。
 *
 * 为什么搬走：`localStorage` 按 **origin** 隔离（dev 是 `http://127.0.0.1:<端口>`，
 * 打包后是 `tauri://localhost`），换 dev 端口 / 换 WebView2 用户数据目录就等于换了个
 * 存储空间 —— v0.5 把端口从 1420 改成 2607 时，用户上次的 4 个标签全丢了（磁盘上分属
 * 两个 origin，实测确认）。`prefs.json` 在 `paths::data_dir()` 里，与 origin 无关。
 *
 * v0.3.5：**不再读旧 localStorage 键做迁移**。软件还没上线，没有 v0.5 的用户要照顾；
 * 而那段迁移有个实际害处 —— 它会绕过 `data/` 把旧会话带回来，让「删数据目录」变成假动作。
 *
 * 存**路径、仓库名与 v0.9 的标签元数据**（别名 / 分组 / 固定序号），不存 `perRepo`
 * 快照（视图 / 过滤 / 选中 / 暂存 / 提交草稿仍按既有口径「只存内存」）。
 * 启动时据此先把标签条画出来，数据片懒加载。
 *
 * 四条硬约束：
 * 1. **读必须容错**：后端返回坏结构 / `v` 不匹配 / `tabs` 不是数组 → 当作没有会话，绝不抛；
 * 2. **上限 20**（`MAX_SESSION_TABS`）：保存时截断，保留最近打开的，并保证当前激活的那个一定在列；
 * 3. **写失败静默**：会话只是「下次启动的便利」，写不进去不能影响界面；
 * 4. **diff 子窗口不读不写**（由 store 层决定是否调用，本模块不判断窗口）。
 *
 * 归一化规则与 Rust `prefs.rs::normalize_session` **逐条对齐**（架构 09 §1.5 的规则表），
 * 两侧跑同一份 `__fixtures__/session-cases.json` 防漂移：任一侧改规则而另一侧没改，
 * 两边测试会同时红。
 */
import * as ipc from './ipc';
import { baseName as pathBaseName, normalizeRepoPath, repoKey } from './paths';
import type { SessionTab, TabsSession } from './types';
import {
  normalizeAlias,
  normalizeGroups,
  normalizeTabGroup,
  renumberPins,
  trimLabel,
  type TabMeta,
} from './tabs';

// 类型定义在 `lib/types.ts`（与 Rust `models::SessionTab` / `models::TabsSession` 逐字段一致），
// 这里重新导出，保持既有调用方（`store.ts` / 测试）的 import 路径不变。
export type { SessionTab, TabsSession };

/** 会话结构版本。 */
export const TABS_VERSION = 1;
/** 最多恢复多少个标签（与 Rust `MAX_SESSION_TABS` 同口径）。 */
export const MAX_SESSION_TABS = 20;

/** 空会话（`loadSession` 的所有失败分支都回它）。 */
export function emptySession(): TabsSession {
  return { v: TABS_VERSION, tabs: [], active: null, groups: [] };
}

/**
 * 校验 + 归一化一份「可能来自磁盘 / localStorage 的任意值」。
 *
 * 顺序（与 Rust `normalize_session` 一致，**不能调换**）：
 * 1. `v !== 1` / `tabs` 不是数组 → 空会话；
 * 2. 逐条丢弃「没有 path」的脏数据，`name` 缺失时用路径末段兜底；
 * 3. 同一仓库只留第一条（v0.3.17 起按 `lib/paths.ts::repoKey` 判定：Windows / macOS
 *    忽略大小写与分隔符，**Linux 区分大小写**；判据是 APFS / NTFS 默认不区分、
 *    ext4 区分）；
 * 4. `active` 不在 `tabs` 里 → null（由调用方决定回退到第一个）；
 * 5. 截断到 12 条并保住 `active`（`trimTabs`）；
 * 6. 元数据四条规则（架构 09 §1.5 规则 5~8）：`groups` 归一化 → 孤儿分组补登记 → `pin` 重编号。
 */
export function sanitizeSession(raw: unknown): TabsSession {
  if (raw === null || typeof raw !== 'object') {
    return emptySession();
  }
  const source = raw as Record<string, unknown>;
  if (source['v'] !== TABS_VERSION || !Array.isArray(source['tabs'])) {
    return emptySession();
  }

  const tabs: SessionTab[] = [];
  const seen = new Set<string>();
  for (const item of source['tabs'] as unknown[]) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const entry = item as Record<string, unknown>;
    // `path` / `name` 与别名 / 分组名用同一套裁剪口径（`trimLabel`，与 Rust
    // `trim_label` 逐字符对齐）：`String.trim()` 去 BOM、Rust `str::trim()` 不去。
    const path = typeof entry['path'] === 'string' ? trimLabel(entry['path']) : '';
    if (path === '') {
      continue;
    }
    const key = repoKey(path);
    if (seen.has(key)) {
      continue; // 同一个仓库只留一条（判定口径见 `lib/paths.ts::repoKey`）
    }
    seen.add(key);
    const rawName = typeof entry['name'] === 'string' ? trimLabel(entry['name']) : '';
    const name = rawName === '' ? baseName(path) : rawName;
    tabs.push({
      path,
      name,
      // 类型不对一律先落 null，具体收口交给 `normalizeMeta`（与 Rust 的宽容反序列化同口径）
      alias: typeof entry['alias'] === 'string' ? entry['alias'] : null,
      group: typeof entry['group'] === 'string' ? entry['group'] : null,
      pin: typeof entry['pin'] === 'number' ? entry['pin'] : null,
    });
  }

  // `active` 也 trim 后再匹配（与 Rust `normalize_session` 同口径）：
  // 手改过的 JSON 里带一格空格很常见，不 trim 就会「标签在、active 却认不出来」。
  const rawActive = typeof source['active'] === 'string' ? trimLabel(source['active']) : null;
  const active =
    rawActive !== null && tabs.some((tab) => repoKey(tab.path) === repoKey(rawActive))
      ? (tabs.find((tab) => repoKey(tab.path) === repoKey(rawActive)) as SessionTab).path
      : null;

  // 截断规则只有一处实现（`trimTabs`）：保留最近打开的 12 个并保住 active。
  // 注意不能在这里「边收集边截断」—— 那会留下最老的 12 个，与保存时保留「最近」的口径相反。
  const trimmed = trimTabs(tabs, active);
  // `groups` 归一化必须**排在截断之后**：被截掉的标签不该再往 `groups` 里登记分组。
  const groups = normalizeGroups(source['groups']);
  const withMeta = normalizeMeta(trimmed, groups);
  return { v: TABS_VERSION, tabs: withMeta, active, groups };
}

/**
 * 元数据四条规则（架构 09 §1.5 规则 5~8）的**唯一实现**，`sanitizeSession` 与
 * `buildSession` 共用：`alias` 截断 → `group` 孤儿补登记 → `pin` 重编号。
 *
 * 就地改 `groups`（补登记会追加），返回带收口后元数据的标签数组。
 */
function normalizeMeta(tabs: readonly SessionTab[], groups: string[]): SessionTab[] {
  const withGroups = tabs.map((tab) => ({
    ...tab,
    alias: normalizeAlias(tab.alias),
    group: normalizeTabGroup(tab.group, groups),
  }));
  const pins = renumberPins(withGroups.map((tab) => tab.pin));
  return withGroups.map((tab, index) => ({ ...tab, pin: pins[index] ?? null }));
}

/**
 * 读会话（异步：后端 IPC）。
 *
 * 顺序（每一步失败都不能阻断启动）：
 * 1. `prefs.json` 里有会话 → 用它（再过一遍 `sanitizeSession`，防手改 / 旧结构）；
 * 2. 没有 → 空会话（调用方回退到「打开最近一个仓库」）。
 *
 * 只有一个来源是刻意的：多一条「从 localStorage 搬回来」的兜底，就等于多一条
 * 绕过 `data/` 复活状态的路径，删数据目录再也不是重置。
 */
export async function loadSession(): Promise<TabsSession> {
  let remote: TabsSession | null = null;
  try {
    remote = await ipc.getTabsSession();
  } catch {
    // IPC 暂时不可用：当作没有会话，交给调用方的「最近仓库」兜底
    remote = null;
  }
  if (remote !== null) {
    const session = sanitizeSession(remote);
    if (session.tabs.length > 0) {
      return session;
    }
  }
  return emptySession();
}

/**
 * 写会话（异步：后端 IPC）。
 *
 * 失败**静默吞掉**：写会话只是为了让下次启动舒服一点，
 * 不能因为 `prefs.json` 不可写（只读目录 / 磁盘满）就在界面上弹错误或中断操作。
 */
export async function saveSession(session: TabsSession): Promise<void> {
  try {
    await ipc.setTabsSession(session);
  } catch {
    /* 忽略：下次启动顶多拿到旧会话，不影响当前操作 */
  }
}

/** 清空会话（用户把所有标签关完或选择「不再恢复」时用）。 */
export async function clearSession(): Promise<void> {
  try {
    await ipc.setTabsSession(null);
  } catch {
    /* 忽略：写不进去只影响「下次启动恢复什么」，不该冒泡到界面 */
  }
}

/**
 * 截断到 `max` 条：保留**最近打开**的（`openTabs` 尾部最新），
 * 并保证 `active` 一定在列（不在尾部窗口里就替换掉窗口里最老的一条）。
 *
 * @param tabs 按打开顺序排列（旧的在前）
 * @param active 当前激活标签的路径
 */
export function trimTabs(
  tabs: readonly SessionTab[],
  active: string | null,
  max: number = MAX_SESSION_TABS,
): SessionTab[] {
  if (tabs.length <= max) {
    return tabs.slice();
  }
  const limited = tabs.slice(tabs.length - max);
  if (active === null || limited.some((tab) => repoKey(tab.path) === repoKey(active))) {
    return limited;
  }
  const activeTab = tabs.find((tab) => repoKey(tab.path) === repoKey(active));
  if (activeTab === undefined) {
    return limited;
  }
  // 保 active：放在最前，挤掉窗口里最老的一条
  return [activeTab, ...limited.slice(1)];
}

/**
 * 从 store 现状生成要落盘的会话。
 *
 * `tabMeta` 是元数据的**唯一来源**（v0.9 起不再有第二份 `tabMeta` 映射表，
 * 架构 09 §1.1：元数据与标签同生共死）。
 * 生成完再过一遍 `normalizeMeta`，保证「保存出来的东西」与「读回来的东西」同口径 ——
 * 否则 `buildSession → sanitizeSession` 往返会变形，`assign_session` 的幂等判断就失效了。
 *
 * @param openTabs 标签顺序（旧的在前）
 * @param tabMeta 每个标签的名字与元数据（懒加载标签只有名字，元数据视为空）
 * @param active 当前激活标签
 * @param groups 分组名列表（数组顺序 = 创建顺序）；`store.ts` 暂不传，保持编译通过
 */
export function buildSession(
  openTabs: readonly string[],
  tabMeta: Readonly<
    Record<string, Pick<TabMeta, 'name' | 'alias' | 'group' | 'pin'>>
  >,
  active: string | null,
  groups: readonly string[] = [],
): TabsSession {
  const tabs: SessionTab[] = openTabs.map((path) => {
    const meta = tabMeta[path];
    return {
      path,
      name: meta?.name ?? baseName(path),
      alias: meta?.alias ?? null,
      group: meta?.group ?? null,
      pin: meta?.pin ?? null,
    };
  });
  const trimmed = trimTabs(tabs, active);
  const normalized = normalizeGroups(groups);
  return {
    v: TABS_VERSION,
    tabs: normalizeMeta(trimmed, normalized),
    active: active === null ? null : active,
    groups: normalized,
  };
}

/**
 * 路径末段（`D:/a/b` → `b`，也兼容 `D:\a\b` 与尾斜杠）。
 *
 * v0.3.17：改为复用 `lib/paths.ts` 的拆分（先归一化再取末段），不再就地手写
 * `replace(/\\/g, '/')`。**行为保持不变**：整条路径一个段都没有时回落原文
 * （`'/'` → `'/'`），与 `paths.baseName('/')` 的 `''` 有意不同 —— 这里的结果会
 * 直接当标签名用，空标签名比一个 `/` 更糟。
 */
export function baseName(path: string): string {
  const name = pathBaseName(normalizeRepoPath(path));
  return name === '' ? path : name;
}
