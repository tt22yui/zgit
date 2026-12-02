/**
 * macOS 覆盖配置（`tauri.macos.conf.json`）的**契约测试**（M04 / M05 / M22）。
 *
 * 为什么需要这个文件：mac 上的实际观感在 Windows 开发机上**验证不了**，
 * 但「配置有没有写对」是纯静态事实，可以在这里钉死。三条最重要的契约：
 *
 * 1. **Windows 形态一个字节都不许动**：`tauri.conf.json` 仍然是无边框 + 透明 + 关阴影，
 *    `titleBarStyle` / `hiddenTitle` 这两个 mac 专属键不许渗进来；
 * 2. **mac 换成原生装饰**：decorations / Overlay / hiddenTitle / 非透明；
 * 3. **几何参数与主配置一致**：Tauri 合并平台配置用的是 `json_patch::merge`，
 *    而它遇到**数组是整体替换**（不是逐元素合并）。`app.windows` 正是数组 ——
 *    所以 `tauri.macos.conf.json` 里必须写全窗口对象，漏一个 `width` 就会静默掉回
 *    schema 默认值（800×600），而这在 mac 上肉眼才看得出。本文件的合并模拟就是为了
 *    把「漏写」变成一条红色的断言。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** JSON 值（够用就行，不做完整类型体操）。 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** 读 `src-tauri/` 下的一个 JSON 配置（剥掉可能的 BOM）。 */
function readConfig(name: string): Json {
  const path = fileURLToPath(new URL(`../src-tauri/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
}

/**
 * 复刻 `json_patch::merge`（Tauri 合并平台配置用的就是它）。
 *
 * 关键语义：**非对象（含数组）直接替换**，对象逐键递归，`null` 表示删键。
 * 这里必须复刻而不是「深合并」，否则测出来的结果比真实构建更乐观。
 */
function mergePatch(doc: Json, patch: Json): Json {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return patch;
  }
  const base = doc !== null && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
  const out: { [key: string]: Json } = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
    } else {
      out[key] = mergePatch(out[key] ?? null, value);
    }
  }
  return out;
}

/** 窗口配置里参与「几何 / 行为」的键（两套配置必须完全一致）。 */
const GEOMETRY_KEYS = [
  'label',
  'title',
  'width',
  'height',
  'minWidth',
  'minHeight',
  'resizable',
  'fullscreen',
  'center',
  'visible',
] as const;

/** 只是一层便于断言的取值包装。 */
function windowOf(config: Json): Record<string, Json> {
  const windows = (config as { app?: { windows?: Json[] } }).app?.windows;
  expect(Array.isArray(windows), 'app.windows 必须是数组').toBe(true);
  expect(windows?.length, '只允许一个主窗口').toBe(1);
  const first = windows?.[0];
  expect(first !== null && typeof first === 'object' && !Array.isArray(first)).toBe(true);
  return first as Record<string, Json>;
}

const main = readConfig('tauri.conf.json');
const macos = readConfig('tauri.macos.conf.json');
const merged = mergePatch(main, macos);

describe('tauri.conf.json · Windows 形态保持不变', () => {
  const win = windowOf(main);

  it('仍然是无边框 + 透明 + 关 DWM 阴影（自绘三键 + CSS 圆角那一套）', () => {
    expect(win['decorations']).toBe(false);
    expect(win['transparent']).toBe(true);
    expect(win['shadow']).toBe(false);
  });

  it('不许出现 mac 专属的标题栏键', () => {
    expect(win['titleBarStyle']).toBeUndefined();
    expect(win['hiddenTitle']).toBeUndefined();
  });
});

describe('tauri.macos.conf.json · 合并后是原生窗口形态', () => {
  const win = windowOf(merged);

  it('打开原生装饰，用 Overlay 保留系统红绿灯', () => {
    expect(win['decorations']).toBe(true);
    expect(win['titleBarStyle']).toBe('Overlay');
    expect(win['hiddenTitle']).toBe(true);
  });

  it('不要透明窗口（Overlay + 透明在 mac 上有已知怪相，原生窗口才有圆角/阴影/resize 边）', () => {
    expect(win['transparent']).toBe(false);
  });

  it('不显式关阴影（缺省即 true，交给系统画）', () => {
    expect('shadow' in win).toBe(false);
  });

  it('合并结果的几何参数与主配置逐项一致（数组是整体替换，漏写就掉回默认值）', () => {
    const base = windowOf(main);
    for (const key of GEOMETRY_KEYS) {
      expect(`${key}=${String(win[key])}`).toBe(`${key}=${String(base[key])}`);
    }
  });

  it('bundle 的其余字段不被覆盖（仍出 dmg）', () => {
    const bundle = (merged as { bundle?: { targets?: Json } }).bundle;
    expect(bundle?.targets).toEqual(['dmg']);
  });

  it('bundle.macOS 是空签名占位：不许出现 signingIdentity（空串会破坏签名流程）', () => {
    const mac = (macos as { bundle?: { macOS?: Record<string, Json> } }).bundle?.macOS;
    expect(mac, 'bundle.macOS 应当存在（给签名/公证留位置）').toBeTruthy();
    expect(Object.keys(mac ?? {})).toEqual(['hardenedRuntime']);
    expect(mac?.['signingIdentity']).toBeUndefined();
  });

  it('只覆盖 app.windows 与 bundle.macOS，不夹带其它字段', () => {
    expect(Object.keys(macos as Record<string, Json>).sort()).toEqual(['app', 'bundle']);
    expect(Object.keys((macos as { app: Record<string, Json> }).app)).toEqual(['windows']);
    expect(Object.keys((macos as { bundle: Record<string, Json> }).bundle)).toEqual(['macOS']);
  });
});
