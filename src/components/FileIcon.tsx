/**
 * 文件类型图标（v0.1.0）：把「这个路径是什么东西」变成一眼可辨的形状。
 *
 * 为什么要有它：变更列表原先每行只有一颗状态徽标（新增/修改/删除），那是**改动语义**，
 * 不是**对象语义** —— 整片列表看起来像一张两列的表格。补上文件夹 / 文件类型图标之后，
 * 「这是一棵可以展开、可以点开的树」才有形状上的证据。
 *
 * 分类刻意做得粗（5 类），理由有两条：
 * 1. 行高 30px、图标实绘 14px，再细的分类（区分 ts 与 js、md 与 txt）在这个尺寸下
 *    只能靠颜色，而颜色已经被状态徽标占满了 —— 两套颜色在同一个 14px 区间里会打架；
 * 2. 用户扫列表时判断的是「这是文件还是文件夹」「这是代码还是图片」，不是「这是 ts 还是 tsx」。
 *
 * 配色不带语义：目录用 `--text-2`（比文件亮一档，表示「容器」），文件一律 `--text-3`。
 * 类型信息只由**形状**承担，颜色留给状态徽标与 `+N -M`，一行里只有一套彩色语言。
 */
import type { ReactElement } from 'react';

import { IconCode, IconFileDoc, IconFileImage, IconFilePlain, IconFolder } from './Icons';

/** 图标分类。`folder` 只由目录行显式传入，不会从扩展名推出来。 */
export type FileKind = 'folder' | 'code' | 'doc' | 'image' | 'file';

/**
 * 代码类扩展名。
 *
 * 样式表（css/scss）与标记语言（html/vue）也归在这里：对扫列表的人而言，
 * 它们和「源码」是同一类东西（文本、可读、属于工程），不需要再拆一档图标。
 */
const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
  'rs', 'go', 'py', 'rb', 'php', 'java', 'kt', 'kts', 'swift', 'scala', 'dart',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'fs', 'lua', 'pl', 'r',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql',
  'css', 'scss', 'sass', 'less', 'styl',
  'html', 'htm', 'vue', 'svelte', 'astro', 'xml', 'xaml',
  // 注意：`svg` 不在这一档 —— 它在下面归图片。SVG 既是标记语言又是图片资源，
  // 变更列表里它几乎总是作为「资源文件」被改（换图标、换插画），归图片更符合扫列表的直觉。
]);

/**
 * 文档 / 配置类扩展名。
 *
 * 配置和文档共用一个图标：它们的共同点是「内容是可读文本，但不是源码」，
 * 在 14px 下再分一档只会得到两个长得一样的小纸片。
 */
const DOC_EXT = new Set([
  'md', 'mdx', 'markdown', 'txt', 'rst', 'adoc', 'org', 'tex',
  'json', 'json5', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'lock', 'properties', 'gradle', 'plist', 'csv', 'tsv', 'log',
]);

/** 图片类扩展名。 */
const IMAGE_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'psd', 'ai',
  'svg',
]);

/**
 * 无扩展名但有固定含义的文件名（小写比较）。
 *
 * 不加这张表的话，`Dockerfile`、`Makefile`、`LICENSE` 会全部落到「空白纸张」，
 * 而这几个恰好是仓库里最常出现的无扩展名文件。
 */
const NAME_KIND: Record<string, FileKind> = {
  dockerfile: 'code',
  makefile: 'code',
  cmakelists: 'code',
  rakefile: 'code',
  gemfile: 'code',
  procfile: 'code',
  license: 'doc',
  licence: 'doc',
  readme: 'doc',
  changelog: 'doc',
  authors: 'doc',
  notice: 'doc',
};

/** 取小写扩展名（不含点）；没有扩展名返回空串。`.gitignore` 这类点开头的不算扩展名。 */
function extOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

/** 取文件名（不含目录）。 */
function baseNameOf(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
}

/** 按路径推断图标分类（纯函数，单测友好）。 */
export function fileKindOf(path: string): FileKind {
  const name = baseNameOf(path);
  const byName = NAME_KIND[name];
  if (byName !== undefined) {
    return byName;
  }
  const ext = extOf(path);
  if (ext === '') {
    return 'file';
  }
  if (CODE_EXT.has(ext)) {
    return 'code';
  }
  if (DOC_EXT.has(ext)) {
    return 'doc';
  }
  if (IMAGE_EXT.has(ext)) {
    return 'image';
  }
  return 'file';
}

export interface FileIconProps {
  /** 文件路径（用来推类型）；不传则必须传 `kind`。 */
  path?: string;
  /** 强制指定分类（目录行传 `folder`）。 */
  kind?: FileKind;
}

/**
 * 一颗文件类型图标。
 *
 * `aria-hidden`：语义已经由文件名和状态徽标的 `aria-label` 表达，图标再念一遍
 * 只会让读屏变成「文件夹 文件夹 src」。
 */
export function FileIcon({ path, kind }: FileIconProps): ReactElement {
  const resolved = kind ?? fileKindOf(path ?? '');
  return (
    <span className={`chg-ico${resolved === 'folder' ? ' is-dir' : ''}`} aria-hidden="true">
      {resolved === 'folder' ? <IconFolder /> : null}
      {resolved === 'code' ? <IconCode /> : null}
      {resolved === 'doc' ? <IconFileDoc /> : null}
      {resolved === 'image' ? <IconFileImage /> : null}
      {resolved === 'file' ? <IconFilePlain /> : null}
    </span>
  );
}
