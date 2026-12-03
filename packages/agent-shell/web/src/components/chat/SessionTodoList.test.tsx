import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionTodoList, TurnTodoStrip } from './SessionTodoList';
import {
  resolveLatestSessionTodos,
  shouldShowComposerTodos,
  type SessionTodo,
} from './todo-list-model';

afterEach(cleanup);

const TODOS: SessionTodo[] = [
  { id: 'a', content: '调研仓库', status: 'completed' },
  { id: 'b', content: '写补丁', status: 'in_progress' },
  { id: 'c', content: '跑测试', status: 'pending' },
];

describe('TurnTodoStrip / SessionTodoList', () => {
  it('执行中（含 in_progress）默认单行折叠不自动弹窗遮挡正文，点击展开，支持外击与 Escape 收起', () => {
    render(<TurnTodoStrip todos={TODOS} attachedTop />);
    const header = screen.getByRole('button', { name: /写补丁/ });
    expect(header.className).toContain('rounded-b-agent-lg');
    expect(header.className).not.toContain('border-t ');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(within(header).getByText('写补丁')).toBeTruthy();
    expect(screen.getByTestId('todo-progress').textContent).toBe('2/3');
    expect(screen.queryByTestId('todo-item-c')).toBeNull();

    // 点击展开向下浮层
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('todo-item-a').getAttribute('data-status')).toBe('completed');
    expect(screen.getByTestId('todo-item-a').querySelector('.line-through')).toBeTruthy();
    expect(screen.getByTestId('todo-item-b').getAttribute('data-status')).toBe('in_progress');
    expect(screen.getByTestId('todo-item-c').getAttribute('data-status')).toBe('pending');

    // in_progress 期间按 Escape 立即关闭浮层
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('todo-item-c')).toBeNull();

    // 再次展开后点击外部区域也能收起
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerDown(document.body);
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('全部完成时默认折叠收起，展示 All tasks completed 与 n/n，点击可展开', () => {
    const done = TODOS.map((todo) => ({ ...todo, status: 'completed' as const }));
    render(<SessionTodoList todos={done} />);
    const header = screen.getByRole('button', { name: /All tasks completed/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('todo-progress').textContent).toBe('3/3');
    expect(screen.queryByTestId('todo-item-c')).toBeNull();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('todo-item-c')).toBeTruthy();
  });

  it('T9: tool_start 阶段仅含 arguments 时即实时逐项推进进度 (#24)', () => {
    const step1 = resolveLatestSessionTodos({
      messages: [],
      currentTurnActions: [
        {
          id: 'tc-1',
          tool: 'todo_write',
          mode: 'agent',
          arguments: {
            todos: [
              { id: '1', content: '步骤一', status: 'in_progress' },
              { id: '2', content: '步骤二', status: 'pending' },
              { id: '3', content: '步骤三', status: 'pending' },
              { id: '4', content: '步骤四', status: 'pending' },
            ],
          },
        },
      ],
    })!;
    const { rerender } = render(<SessionTodoList todos={step1} />);
    expect(screen.getByTestId('todo-progress').textContent).toBe('1/4');
    fireEvent.click(screen.getByRole('button', { name: /步骤一/ }));
    expect(screen.getByTestId('todo-item-1').getAttribute('data-status')).toBe('in_progress');

    const step2 = resolveLatestSessionTodos({
      messages: [],
      currentTurnActions: [
        {
          id: 'tc-2',
          tool: 'todo_write',
          mode: 'agent',
          arguments: {
            todos: [
              { id: '1', content: '步骤一', status: 'completed' },
              { id: '2', content: '步骤二', status: 'in_progress' },
              { id: '3', content: '步骤三', status: 'pending' },
              { id: '4', content: '步骤四', status: 'pending' },
            ],
          },
        },
      ],
    })!;
    rerender(<SessionTodoList todos={step2} />);
    expect(screen.getByTestId('todo-progress').textContent).toBe('2/4');
    expect(screen.getByTestId('todo-item-1').getAttribute('data-status')).toBe('completed');
    expect(screen.getByTestId('todo-item-2').getAttribute('data-status')).toBe('in_progress');
  });

  it('shouldShowComposerTodos keeps incomplete or streaming lists and hides finished lists after turn ends', () => {
    const done = TODOS.map((todo) => ({ ...todo, status: 'completed' as const }));
    expect(shouldShowComposerTodos(TODOS, false)).toBe(true);
    expect(shouldShowComposerTodos(done, true)).toBe(true);
    expect(shouldShowComposerTodos(done, false)).toBe(false);
    expect(shouldShowComposerTodos(null, false)).toBe(false);
  });
});
