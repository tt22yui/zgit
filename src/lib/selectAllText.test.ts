// @vitest-environment jsdom
/**
 * 原生「全选文字」兜底（macOS ⌘A 菜单转发路径）。
 *
 * 背景：macOS 自建菜单把 Select All 从原生 `selectAll:` 换成转发事件后，
 * 该放行给文字的现场（输入框 / 可编辑区 / 正文）必须由 `selectAllTextNatively`
 * 补一次原生全选，否则按 ⌘A 会没反应。这里锁四种落点：
 * 输入框单行、文本域、contentEditable、以及没有焦点控件时的文档级全选兜底。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { selectAllTextNatively } from './selectAllText';

describe('selectAllTextNatively', () => {
  let execCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    execCommand = vi.fn();
    // jsdom 默认没有实现 execCommand：手动挂一个可断言的桩
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    delete (document as unknown as { execCommand?: unknown }).execCommand;
    document.body.innerHTML = '';
  });

  it('焦点在单行输入框：只选输入框自己的文字，不触发文档级全选', () => {
    const input = document.createElement('input');
    input.value = 'feat: 全选';
    document.body.appendChild(input);
    input.focus();

    selectAllTextNatively();

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('焦点在多行文本域：整段选中', () => {
    const textarea = document.createElement('textarea');
    textarea.value = '第一行\n第二行';
    document.body.appendChild(textarea);
    textarea.focus();

    selectAllTextNatively();

    expect(textarea.selectionStart).toBe(0);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('焦点在 contentEditable 区域：选中它的内容', () => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('tabindex', '0');
    editor.textContent = '可编辑文本';
    document.body.appendChild(editor);
    editor.focus();

    selectAllTextNatively();

    expect(document.activeElement).toBe(editor);
    expect(window.getSelection()?.toString()).toBe('可编辑文本');
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('焦点不在可编辑控件（正文 / 弹窗文字）：退回文档级全选', () => {
    selectAllTextNatively();

    expect(execCommand).toHaveBeenCalledWith('selectAll');
  });
});
