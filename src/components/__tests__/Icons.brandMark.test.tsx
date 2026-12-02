// @vitest-environment jsdom
/**
 * 品牌标记的「图形语言」契约（2026-11-28 · 图标方案 A）。
 *
 * 与应用图标（`prototype/app-icon.svg`）一致：三个节点**统一实心**；
 * 主干 #4c8dff（= lane-0 蓝）、分支 #2fbf87（= lane-1 绿），节点跟随所在泳道。
 *
 * jsdom 量不出「16px 下清不清楚」，只能把结构与颜色钉住：
 * 三颗都是实心（没有 stroke / 没有中心点）、两条 path 颜色正确且够粗、
 * 节点压在连线之上；`mono` 时全部退回 currentColor。
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { IconMark } from '../Icons';

const TRUNK = '#4c8dff';
const BRANCH = '#2fbf87';

function parts(mono = false): {
  svg: SVGSVGElement;
  circles: SVGCircleElement[];
  paths: SVGPathElement[];
} {
  const { container } = render(<IconMark mono={mono} />);
  const svg = container.querySelector('svg');
  expect(svg).not.toBeNull();
  return {
    svg: svg as SVGSVGElement,
    circles: [...(svg as SVGSVGElement).querySelectorAll('circle')],
    paths: [...(svg as SVGSVGElement).querySelectorAll('path')],
  };
}

describe('品牌标记 · 三个实心节点', () => {
  it('viewBox 仍是 20×20（标题栏按 16px 渲染，比例不重排）', () => {
    expect(parts().svg.getAttribute('viewBox')).toBe('0 0 20 20');
  });

  it('三颗节点全部实心：有 fill、无 stroke、半径一致', () => {
    const { circles } = parts();
    expect(circles).toHaveLength(3);
    for (const node of circles) {
      expect(node.getAttribute('fill')).not.toBeNull();
      expect(node.getAttribute('fill')).not.toBe('none');
      expect(node.getAttribute('stroke')).toBeNull();
      expect(Number(node.getAttribute('r'))).toBeGreaterThanOrEqual(2);
    }
    expectSameRadii(circles);
  });

  it('颜色按泳道分：左侧两颗跟主干蓝，右侧一颗跟分支绿', () => {
    const { circles } = parts();
    expect(circles.map((node) => node.getAttribute('fill'))).toEqual([
      TRUNK,
      TRUNK,
      BRANCH,
    ]);
  });

  it('连线两条：主干蓝、分支绿，同粗细且都 ≥1.2（16px 不糊）', () => {
    const { paths } = parts();
    expect(paths).toHaveLength(2);
    const [main, branch] = paths;
    // 坐标沿用 16px 光学版；谁挪了节点位置就会和圆错位
    expect(main?.getAttribute('d')).toBe('M6.5 8.15v3.55');
    expect(branch?.getAttribute('d')).toBe('M6.5 6h5.3a1.6 1.6 0 0 1 1.6 1.6');
    expect(main?.getAttribute('stroke')).toBe(TRUNK);
    expect(branch?.getAttribute('stroke')).toBe(BRANCH);
    for (const path of paths) {
      expect(Number(path.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(1.2);
      expect(path.getAttribute('stroke-linecap')).toBe('round');
    }
    expect(main?.getAttribute('stroke-width')).toBe(branch?.getAttribute('stroke-width'));
  });

  it('节点压在连线之上（第一个 circle 排在两条 path 之后）', () => {
    const { svg, paths } = parts();
    const children = [...svg.children];
    const lastPath = children.indexOf(paths[1] as SVGPathElement);
    const firstCircle = children.findIndex((node) => node.tagName.toLowerCase() === 'circle');
    expect(firstCircle).toBeGreaterThan(lastPath);
  });

  it('mono：整块字标跟 currentColor（浅底场景），不再带品牌色', () => {
    const { circles, paths } = parts(true);
    for (const path of paths) {
      expect(path.getAttribute('stroke')).toBe('currentColor');
    }
    for (const node of circles) {
      expect(node.getAttribute('fill')).toBe('currentColor');
    }
  });

  it('mono 不会泄漏到 <svg> 上（React 不该报未知属性）', () => {
    const { svg } = parts(true);
    const leaked = [...svg.attributes].some((attr) => attr.name.toLowerCase() === 'mono');
    expect(leaked).toBe(false);
  });
});

/** 三颗实心节点必须同一半径，否则 16px 下会一颗大一顆小。 */
function expectSameRadii(circles: SVGCircleElement[]): void {
  const radii = circles.map((node) => Number(node.getAttribute('r')));
  expect(new Set(radii).size).toBe(1);
}
