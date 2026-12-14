/**
 * 提交详情「首行标题」的行数封顶契约（2026-12-14）。
 *
 * 起因是一张截图：标题是自动生成的合并提交首行（`Merge branch '…' into '…'`）。
 * 这类首行由分支名拼出来，加上「有人把整段日志写进 `-m`」的习惯，几百字并不罕见。
 *
 * 而 `.d-msg` 当时只有 `word-break: break-word`（折行），**没有任何高度上限**：
 * `.d-head` 不滚动、`.d-files` 才是 E 区唯一的滚动容器（`flex: 1 1 auto`），
 * 于是首行越长，标题越高，「变更文件」被压得越扁，压到 0 高之后连滚都滚不了 ——
 * 这是结构性故障，不是排版口味问题。
 *
 * 这里钉四件事，都是「一改就坏」的：
 * 1. 标题封 2 行（clamp + `overflow: hidden`）；
 * 2. `max-height` 与 `line-height` 必须同源 —— 只改其中一个会让最后一行被切掉半行字；
 * 3. **没有展开态**：`.d-msg.is-open` 那套已撤掉（点标题不再展开，全文只走悬停气泡），
 *    `.d-msg` 是它唯一的规则；
 * 4. 不许写死高度，也不许给 `.d-head` 加滚动 —— 那等于把「标题自己滚」变成面板里套两条滚动条。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./styles.css', import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某个选择器的全部声明（同选择器出现多次时按顺序拼接）。 */
function decls(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\}|,)\\s*${escaped}\\s*\\{([^{}]*)\\}`, 'g');
  const parts: string[] = [];
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    parts.push(m[1] ?? '');
  }
  return parts.join('\n');
}

describe('提交详情 · 首行封顶 2 行', () => {
  const body = decls('.d-msg');

  it('多行截断那套必须齐（clamp + 溢出裁剪 + 竖向取向）', () => {
    expect(body).toContain('display: -webkit-box');
    expect(body).toContain('-webkit-box-orient: vertical');
    expect(body).toContain('-webkit-line-clamp: 2');
    expect(body).toContain('overflow: hidden');
  });

  it('`max-height` 是 clamp 的兜底，且必须正好 2 行（`line-height` × 2）', () => {
    expect(body).toContain('line-height: 1.5');
    expect(body).toContain('max-height: calc(1.5em * 2)');
  });

  it('长串（无空格的分支名 / URL）仍然要能断开，别为了封顶弄丢断词', () => {
    expect(body).toContain('word-break: break-word');
  });

  it('不许写死像素高度：字号随 `--fs-lg` 变，写死就会切掉半行', () => {
    expect(body).not.toMatch(/max-height:\s*\d+px/);
  });
});

describe('提交详情 · 没有展开态（点标题不展开）', () => {
  it('`.d-msg.is-open` 的撤限规则已删除（不留一条能绕过封顶的口子）', () => {
    expect(decls('.d-msg.is-open').trim()).toBe('');
  });

  it('500 字尾注 `.d-msg-cut` 也一并删了（收起后看不见的 DOM 不留）', () => {
    expect(decls('.d-msg .d-msg-cut').trim()).toBe('');
  });
});

describe('提交详情 · 头部不自己滚', () => {
  it('`.d-head` 不许有 `overflow: auto/scroll`（E 区只留 `.d-files` 一条滚动条）', () => {
    const body = decls('.d-head');
    expect(body).not.toMatch(/overflow(-y)?:\s*(auto|scroll)/);
  });
});
