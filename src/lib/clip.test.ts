/**
 * 提交信息展示裁剪（2026-12-14 用户口径）。
 *
 * 这一条上限存在的理由不是「好看」：首行可以被写成几千字（把整段日志塞进 `-m`），
 * 而它同时出现在**两处** —— 详情标题（展开后会吃掉整个 E 区）与历史行的悬停气泡
 * （460px 宽会折成几十行、糊住半屏）。所以两处共用同一个上限、同一份实现。
 *
 * 钉的是**边界与单位**，不是某个数字恰好是 500：500 由 `MSG_CLIP_CHARS` 单点定义，
 * 这里一律引用它。
 */
import { describe, expect, it } from 'vitest';

import { clipMsg, clipTip, MSG_CLIP_CHARS } from './clip';

describe('clipMsg · 边界', () => {
  it('正好等于上限 → 原样返回，不算裁剪', () => {
    const text = 'a'.repeat(MSG_CLIP_CHARS);
    const out = clipMsg(text);
    expect(out.text).toBe(text);
    expect(out.clipped).toBe(false);
    expect(out.total).toBe(MSG_CLIP_CHARS);
    expect(out.omitted).toBe(0);
  });

  it('多一个字 → 裁掉那一个，`clipped` 为真', () => {
    const out = clipMsg('a'.repeat(MSG_CLIP_CHARS) + 'b');
    expect(out.clipped).toBe(true);
    expect(Array.from(out.text)).toHaveLength(MSG_CLIP_CHARS);
    expect(out.text.endsWith('b')).toBe(false);
    expect(out.omitted).toBe(1);
    expect(out.total).toBe(MSG_CLIP_CHARS + 1);
  });

  it('极长文本也只返回前 500 字（不是「截到某处」再拼回去）', () => {
    const out = clipMsg('日志'.repeat(3000));
    expect(Array.from(out.text)).toHaveLength(MSG_CLIP_CHARS);
    expect(out.total).toBe(6000);
    expect(out.omitted).toBe(6000 - MSG_CLIP_CHARS);
  });
});

describe('clipMsg · 按码点切，不劈代理对', () => {
  /**
   * `String.prototype.slice` 按 UTF-16 码元切，正好切在代理对中间时，
   * 剩下的半个代理对渲染成「�」。提交信息里 emoji 很常见（`feat: …🎉`）。
   */
  it('emoji 不会变成半个字符', () => {
    const out = clipMsg('🎉'.repeat(10), 5);
    expect(out.text).toBe('🎉🎉🎉🎉🎉');
    expect(out.text).not.toContain('\uFFFD');
    expect(out.text.length).toBe(10); // 10 个码元 = 5 个字符，说明没被劈开
    expect(out.total).toBe(10);
    expect(out.omitted).toBe(5);
  });

  it('中文与 ASCII 混排按字符数算，不按字节', () => {
    const out = clipMsg('中文ab中文cd', 4);
    expect(out.text).toBe('中文ab');
    expect(out.omitted).toBe(4);
  });
});

describe('clipTip · 悬停气泡（五处共用）', () => {
  it('没裁剪 → 原样主行，不许多出一行说明', () => {
    const tip = clipTip('feat: 短标题');
    expect(tip.title).toBe('feat: 短标题');
    expect(tip.desc).toBeUndefined();
    expect(tip.wide).toBe(true);
  });

  it('裁剪 → 主行 500 字 + 省略号，说明行交代总字数与去向', () => {
    const text = 'x'.repeat(MSG_CLIP_CHARS + 20);
    const tip = clipTip(text, { clipHint: '完整内容请复制提交日志查看' });
    expect(Array.from(tip.title)).toHaveLength(MSG_CLIP_CHARS + 1);
    expect(tip.title.endsWith('…')).toBe(true);
    expect(tip.desc).toContain(String(text.length));
    expect(tip.desc).toContain(String(MSG_CLIP_CHARS));
    expect(tip.desc).toContain('复制提交日志');
  });

  it('`desc`（没裁剪时的说明）在裁剪时沿用为说明尾部，不会被丢掉', () => {
    const short = clipTip('贮藏信息', { desc: '右键有恢复 / 删除 / 重命名' });
    expect(short.desc).toBe('右键有恢复 / 删除 / 重命名');
    const long = clipTip('x'.repeat(MSG_CLIP_CHARS + 1), { desc: '右键有恢复 / 删除 / 重命名' });
    expect(long.desc).toContain('右键有恢复 / 删除 / 重命名');
  });
});
