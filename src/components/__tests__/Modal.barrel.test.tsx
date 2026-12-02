// @vitest-environment jsdom
/**
 * `Modal.tsx` 拆分后的**契约守卫**（v0.3.17）。
 *
 * 拆分把 17 个弹窗搬进 `components/modals/`，`Modal.tsx` 变成「汇聚导出 + 路由」。
 * 这个文件只盯两件在这一轮里最容易被搞坏、而且坏了很难被发现的事：
 *
 * 1. **导出面不能变**。改动前 `components/Modal.tsx` 恰好导出四个名字，其中三个
 *    （`hostFromRemoteUrl` / `TabAliasModal` / `TabGroupModal`）是被测试与右键菜单
 *    直接用的。拆分时最容易的失手是「搬过去就忘了转出来」—— 那种错 tsc 抓不到
 *    （没人 import 就不报），但运行时会炸。这里把**改之前的名单逐字硬编码**，
 *    谁日后误删一个导出，这条立刻红；
 * 2. **路由不能漏**。`ModalHost` 的 if-else 链是整个应用里唯一知道「有哪些弹窗」的
 *    地方，搬文件时漏掉一条 `else if` 的后果是那个 overlay 打开后一片空白。
 *    代表性挑四种（含 `ConfirmModal` 那一支），确保每条分支都还能渲染出东西。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import * as ModalModule from '../Modal';
import { ModalHost } from '../Modal';
import { useAppStore, type Overlay } from '../../store';

/**
 * 拆分**之前** `components/Modal.tsx` 的全部导出名（顺序无关，逐字照抄）。
 *
 * 名单来源：`grep -n '^export' src/components/Modal.tsx`（拆分前那一版）。
 * 这个数组是契约，不是快照 —— 加导出要同时想清楚「为什么外部需要它」。
 */
const EXPORTS_BEFORE_SPLIT = ['hostFromRemoteUrl', 'TabAliasModal', 'TabGroupModal', 'ModalHost'];

describe('Modal.tsx 的导出面（v0.3.17 拆分契约）', () => {
  it('导出名集合与拆分前逐字相同', () => {
    expect(Object.keys(ModalModule).sort()).toEqual([...EXPORTS_BEFORE_SPLIT].sort());
  });

  it('三个被外部直接使用的导出都还是可用的值', () => {
    // 只断言「有东西」：漏转出（re-export 写错路径）时这里是 undefined
    expect(typeof ModalModule.ModalHost).toBe('function');
    expect(typeof ModalModule.TabAliasModal).toBe('function');
    expect(typeof ModalModule.TabGroupModal).toBe('function');
    // 纯函数，顺手验一次行为没搬坏（`ErrorModal.auth.test.tsx` 依赖的就是它）
    expect(ModalModule.hostFromRemoteUrl('git@github.com:a/b.git')).toBe('github.com');
  });
});

/** `ModalHost` 的代表性路由：`overlay` 值 → 标题文案 + 根节点的 `data-region`。 */
const ROUTE_CASES: Array<{
  label: string;
  overlay: Overlay;
  /** 屏幕上必须出现的标题（`modal-h` 那一段） */
  title: string;
  /** 根节点上的 `data-region`；`null` = 该弹窗本来就没有这个属性 */
  region: string | null;
}> = [
  {
    label: "字面量 'newBranch'",
    overlay: 'newBranch',
    title: '新建分支',
    region: null,
  },
  {
    label: 'tabAlias（TabAliasModal，直接导出的那个）',
    overlay: { kind: 'tabAlias', path: 'D:/work/demo' },
    title: '设置别名',
    region: 'tab-alias',
  },
  {
    label: 'undoCommit（UndoCommitModal）',
    overlay: { kind: 'undoCommit' },
    title: '撤销最近一次提交',
    region: 'undo-commit',
  },
  {
    label: 'confirmAbortOp（走 ConfirmModal 的那一支）',
    overlay: { kind: 'confirmAbortOp', verb: '合并' },
    title: '放弃这次合并？',
    region: 'confirm',
  },
  {
    label: 'tabGroupRename（TabGroupRenameModal，2026-11-30）',
    overlay: { kind: 'tabGroupRename', name: '前端' },
    title: '重命名分组',
    region: 'tab-group-rename',
  },
  {
    label: 'confirmMergeGroup（走 ConfirmModal 的那一支，2026-11-30）',
    overlay: { kind: 'confirmMergeGroup', from: '前端', to: '后端', draft: '后端' },
    title: '合并到「后端」？',
    region: 'confirm',
  },
  {
    label: 'confirmDeleteGroup（走 ConfirmModal 的那一支，2026-11-30）',
    overlay: { kind: 'confirmDeleteGroup', name: '前端' },
    title: '删除分组「前端」？',
    region: 'confirm',
  },
];

describe('ModalHost 的 overlay 路由', () => {
  beforeEach(() => {
    useAppStore.setState({ overlay: null });
  });

  for (const item of ROUTE_CASES) {
    it(`${item.label} → 渲染出对应弹窗`, () => {
      useAppStore.setState({ overlay: item.overlay });
      render(<ModalHost />);

      expect(screen.getByText(item.title)).toBeInTheDocument();
      // 外壳的 `data-region` 必须如实转发（`ModalShell` 的 `region` 属性）
      expect(document.querySelector('.modal')?.getAttribute('data-region')).toBe(item.region);
      // 三个区块一个都不能少：外壳被搬坏的第一症状就是少一层
      expect(document.querySelector('.modal-h')).not.toBeNull();
      expect(document.querySelector('.modal-b')).not.toBeNull();
      expect(document.querySelector('.modal-f')).not.toBeNull();
    });
  }

  it('overlay 为 null 时什么都不渲染', () => {
    render(<ModalHost />);
    expect(document.querySelector('.modal-host')).toBeNull();
  });
});
