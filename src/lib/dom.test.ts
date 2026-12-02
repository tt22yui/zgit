// @vitest-environment jsdom
/**
 * 全局快捷键的输入态判据（`isEditableTarget`）。
 *
 * 守的是「输入框里的按键归输入框」：冲突视图的 Ctrl+Z / Esc、菜单的方向键
 * 都先问这一句。漏掉它 = 用户按一下 Ctrl+Z 撤掉的是应用的历史而不是自己的输入。
 */
import { describe, expect, it } from 'vitest';

import { isEditableTarget } from './dom';

describe('isEditableTarget', () => {
  it('输入类控件与 contentEditable 判为可编辑', () => {
    for (const tag of ['input', 'textarea', 'select']) {
      const el = document.createElement(tag);
      document.body.appendChild(el);
      expect(isEditableTarget(el), tag).toBe(true);
      el.remove();
    }
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    expect(isEditableTarget(editable)).toBe(true);
  });

  it('普通元素、window、null 都不算可编辑', () => {
    const div = document.createElement('div');
    expect(isEditableTarget(div)).toBe(false);
    expect(isEditableTarget(window)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });

  it('祖先声明 contenteditable 时后代也算（真实浏览器里输入会作用到祖先）', () => {
    const host = document.createElement('div');
    host.setAttribute('contenteditable', 'true');
    const child = document.createElement('span');
    host.appendChild(child);
    expect(isEditableTarget(child)).toBe(true);

    // contenteditable="false" 的子树是例外：它恢复成普通区域
    host.setAttribute('contenteditable', 'false');
    expect(isEditableTarget(child)).toBe(false);
  });
});
