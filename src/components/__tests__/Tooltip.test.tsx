// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { tip, TooltipLayer } from '../Tooltip';

describe('Tooltip 自检', () => {
  it('fireEvent.mouseOver 能弹出气泡', async () => {
    render(
      <>
        <button type="button" {...tip('提示文案')}>
          按钮
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('提示文案');
    }, { timeout: 2000 });
  });

  it('disabled 按钮上也能弹出', async () => {
    render(
      <>
        <button type="button" disabled {...tip('禁用原因')}>
          禁用按钮
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('禁用按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('禁用原因');
    }, { timeout: 2000 });
  });

  it('对象形式渲染 title / desc / cmd 三层', async () => {
    render(
      <>
        <button
          type="button"
          {...tip({ title: '强制推送', desc: '用本地覆盖远端', cmd: 'git push --force-with-lease' })}
        >
          强推
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('强推'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('强制推送');
    }, { timeout: 2000 });

    const bubble = screen.getByRole('tooltip');
    expect(bubble.querySelector('.ti-t')).toHaveTextContent('强制推送');
    expect(bubble.querySelector('.ti-d')).toHaveTextContent('用本地覆盖远端');
    expect(bubble.querySelector('.ti-c')).toHaveTextContent('git push --force-with-lease');
  });

  it('字符串形式只有主行，没有说明行', async () => {
    render(
      <>
        <button type="button" {...tip('纯主行')}>
          简单按钮
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('简单按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('纯主行');
    }, { timeout: 2000 });

    const bubble = screen.getByRole('tooltip');
    expect(bubble.querySelector('.ti-t')).toHaveTextContent('纯主行');
    expect(bubble.querySelector('.ti-d')).toBeNull();
    expect(bubble.querySelector('.ti-c')).toBeNull();
  });

  it('tone: warn 时根节点带 data-tone="warn"', async () => {
    render(
      <>
        <button type="button" {...tip({ title: '丢弃本地改动', tone: 'warn' })}>
          危险操作
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('危险操作'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('丢弃本地改动');
    }, { timeout: 2000 });

    expect(screen.getByRole('tooltip').getAttribute('data-tone')).toBe('warn');
  });

  it('when 返回 false 时不弹（连排期都不排）', async () => {
    render(
      <>
        <button type="button" {...tip('不该弹', { when: () => false })}>
          条件按钮
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('条件按钮'));
    // 延迟 480ms；多等一倍，真有 timer 的话此时早该弹了
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('when 拿到的是触发元素本身，返回 true 就照常弹', async () => {
    const seen: HTMLElement[] = [];
    render(
      <>
        <button
          type="button"
          {...tip('条件成立', {
            when: (el) => {
              seen.push(el);
              return true;
            },
          })}
        >
          条件按钮
        </button>
        <TooltipLayer />
      </>,
    );
    const button = screen.getByText('条件按钮');
    fireEvent.mouseOver(button);
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('条件成立');
    }, { timeout: 2000 });
    expect(seen).toContain(button);
  });

  it('wide 只会给气泡加 `data-wide`，不改变三段结构', async () => {
    render(
      <>
        <button type="button" {...tip({ title: '一整段提交信息', wide: true })}>
          宽气泡
        </button>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('宽气泡'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('一整段提交信息');
    }, { timeout: 2000 });
    const bubble = screen.getByRole('tooltip');
    expect(bubble.getAttribute('data-wide')).toBe('');
    expect(bubble.querySelector('.ti-d')).toBeNull();
  });

  it('window 级 pointerdown 能收掉气泡（元素上不再自带 onPointerDown）', async () => {
    const props = tip('点掉我');
    // 结构性保证：TipProps 不再注入 onPointerDown，元素自己的拖拽 handler 不会被 spread 覆盖
    expect(Object.keys(props)).not.toContain('onPointerDown');

    render(
      <>
        <button type="button" {...props}>
          可点按钮
        </button>
        <div data-testid="blank">空白处</div>
        <TooltipLayer />
      </>,
    );
    fireEvent.mouseOver(screen.getByText('可点按钮'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('点掉我');
    }, { timeout: 2000 });

    // 点在**别的**元素上也要收：这正是旧实现（元素级 onPointerDown）做不到的那一半
    fireEvent.pointerDown(screen.getByTestId('blank'));
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });
});
