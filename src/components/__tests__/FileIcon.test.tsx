// @vitest-environment jsdom
/**
 * 文件类型图标（v0.1.0）：分类映射与 DOM 契约。
 *
 * 只测两件「改坏了用户能看出来」的事：
 * 1. 分类映射 —— 把 `.md` 认成代码、把 `Dockerfile` 认成未知，列表里就会出现
 *    一片长得一样的空白纸张，图标等于白加；
 * 2. 可访问性 —— 图标必须 `aria-hidden`，否则读屏会把每个文件念成「文件夹 文件夹 src」。
 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FileIcon, fileKindOf } from '../FileIcon';

describe('fileKindOf：按扩展名 / 文件名分类', () => {
  it('代码类：源码、样式、标记语言都归 code', () => {
    for (const path of ['a.ts', 'a.tsx', 'x/y.js', 'lib.rs', 'main.go', 'styles.css', 'index.html', 'App.vue']) {
      expect(fileKindOf(path), path).toBe('code');
    }
  });

  it('文档 / 配置类：md、txt、json、yaml 都归 doc', () => {
    for (const path of ['README.md', 'notes.txt', 'package.json', 'ci.yml', 'Cargo.toml', 'pnpm-lock.yaml']) {
      expect(fileKindOf(path), path).toBe('doc');
    }
  });

  it('图片类', () => {
    for (const path of ['shot.png', 'a/b.JPG', 'icon.svg', 'sprite.webp']) {
      expect(fileKindOf(path), path).toBe('image');
    }
  });

  it('无扩展名文件按文件名识别（仓库里最常见的几个）', () => {
    expect(fileKindOf('Dockerfile')).toBe('code');
    expect(fileKindOf('docker/Dockerfile')).toBe('code');
    expect(fileKindOf('Makefile')).toBe('code');
    expect(fileKindOf('LICENSE')).toBe('doc');
    expect(fileKindOf('README')).toBe('doc');
  });

  it('认不出来的落到空白纸张（不是随便猜一个彩色图标）', () => {
    expect(fileKindOf('a.xyzzy')).toBe('file');
    expect(fileKindOf('somefile')).toBe('file');
    // `.gitignore` 这种点开头的没有扩展名，不该被当成「扩展名 gitignore」
    expect(fileKindOf('.gitignore')).toBe('file');
  });

  it('扩展名大小写不敏感', () => {
    expect(fileKindOf('A.TS')).toBe('code');
    expect(fileKindOf('B.Md')).toBe('doc');
  });
});

describe('FileIcon：DOM 契约', () => {
  it('目录图标带 is-dir 修饰类（配色靠它跟文件区分）', () => {
    const { container } = render(<FileIcon kind="folder" />);
    const icon = container.querySelector('.chg-ico');
    expect(icon?.className).toBe('chg-ico is-dir');
  });

  it('文件图标不带 is-dir，且对读屏隐藏（语义由文件名承担）', () => {
    const { container } = render(<FileIcon path="src/store.ts" />);
    const icon = container.querySelector('.chg-ico');
    expect(icon?.className).toBe('chg-ico');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
  });

  it('每种分类都渲染出一个 svg（不会出现「有 span 没图形」的空槽）', () => {
    for (const path of ['a.ts', 'a.md', 'a.png', 'a.unknown']) {
      const { container, unmount } = render(<FileIcon path={path} />);
      expect(container.querySelectorAll('.chg-ico svg'), path).toHaveLength(1);
      unmount();
    }
    const { container } = render(<FileIcon kind="folder" />);
    expect(container.querySelectorAll('.chg-ico svg')).toHaveLength(1);
  });
});
