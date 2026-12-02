// @vitest-environment jsdom
/**
 * QA 补测：设置 → 列表 → **「恢复默认列宽」必须把 `desc` 清成「自动」**（T13 / D-05②）。
 *
 * 已有 `SettingsModal.test.tsx` 只验证了「恢复默认」整组偏好，没有覆盖列宽这一条；
 * 而 `desc` 是**可缺省字段**（缺省 = 自动撑满），若复位时写成 `0` 或保留原值，
 * 表格会进入 `data-desc="fixed"` 分支 → 时间列跟着 `1fr`，视觉上是「时间列莫名其妙变宽」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { SettingsModal } from '../SettingsModal';
import {
  COL_DEFAULT,
  cloneDefaults,
  loadUiPrefs,
  saveUiPrefs,
} from '../../lib/prefs';
import { useAppStore } from '../../store';

beforeEach(() => {
  localStorage.clear();
  const prefs = cloneDefaults();
  saveUiPrefs(prefs);
  useAppStore.setState({
    prefs,
    // 模拟「用户已经拖过三列」
    cols: { desc: 420, hash: 150, author: 200 },
    overlay: { kind: 'settings' },
    toasts: [],
  });
});

describe('SettingsModal · 恢复默认列宽', () => {
  it('点「恢复默认列宽」→ desc 清空（= 自动）、hash / author 回默认、并写回 localStorage', async () => {
    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '列表' }));
    await userEvent.click(screen.getByRole('button', { name: '恢复默认列宽' }));

    const cols = useAppStore.getState().cols;
    expect(cols.desc).toBeUndefined();
    expect(cols.hash).toBe(COL_DEFAULT.hash);
    expect(cols.author).toBe(COL_DEFAULT.author);

    // 落盘的表里也不应残留 desc（否则重启又变回固定宽）
    const stored = loadUiPrefs().cols;
    expect(stored.desc).toBeUndefined();
    expect(stored.hash).toBe(COL_DEFAULT.hash);

    expect(useAppStore.getState().toasts.at(-1)?.title).toBe('列宽已恢复默认');
  });

  it('只复位列宽，不动其它偏好（主题 / 时间 / 排序 / 树视图开关保持用户原样）', async () => {
    /*
     * 这条是「不许顺手改别的偏好」的护栏。v0.3.17 删掉 density / refLimit 后，
     * 样本换成仍在的几个字段：外观（theme）、列表（time / sort）、变更区（树视图）。
     * 断言写法不变 —— 复位列宽**只能**碰 `cols`。
     */
    useAppStore.getState().setPref('theme', 'light');
    useAppStore.getState().setPref('time', 'absolute');
    useAppStore.getState().setPref('sort', { tags: 'name-asc', stash: 'time-asc' });
    useAppStore.getState().setPref('changeTreeUnstaged', true);

    render(<SettingsModal />);
    await userEvent.click(screen.getByRole('button', { name: '列表' }));
    await userEvent.click(screen.getByRole('button', { name: '恢复默认列宽' }));

    const prefs = useAppStore.getState().prefs;
    expect(prefs.theme).toBe('light');
    expect(prefs.time).toBe('absolute');
    expect(prefs.sort).toEqual({ tags: 'name-asc', stash: 'time-asc' });
    expect(prefs.changeTreeUnstaged).toBe(true);
  });
});
