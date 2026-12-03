import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ComposerStatusStack,
  useExclusiveExpand,
} from './composer-status-stack';
import { SessionOrchestrationFlow } from './SessionOrchestrationFlow';
import type { OrchestrationFlowData } from './orchestration-flow-model';
import { SessionTodoList } from './SessionTodoList';
import type { SessionTodo } from './todo-list-model';

afterEach(cleanup);

const DONE_FLOW: OrchestrationFlowData = {
  nodes: [
    {
      childId: '0.1',
      task: '心算 17+28',
      status: 'completed',
      answer: '45',
      steers: [],
    },
  ],
  totalCount: 1,
  completedCount: 1,
  runningCount: 0,
  failedCount: 0,
  interruptedCount: 0,
  closedCount: 0,
  isAllCompleted: true,
  hasActive: false,
  summaryCopy: '1/1 全部完成',
};

const ACTIVE_FLOW: OrchestrationFlowData = {
  ...DONE_FLOW,
  nodes: [
    {
      childId: '0.1',
      task: '心算 17+28',
      status: 'running',
      steers: [],
    },
  ],
  completedCount: 0,
  runningCount: 1,
  isAllCompleted: false,
  hasActive: true,
  summaryCopy: '0/1 执行中',
};

const ACTIVE_TODOS: SessionTodo[] = [
  { id: 'a', content: '调研仓库', status: 'completed' },
  { id: 'b', content: '写补丁', status: 'in_progress' },
];

function SecondaryExclusivePill() {
  const [desired, setDesired] = useState(false);
  const { expanded, requestOpen } = useExclusiveExpand('todos', desired);
  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          const next = !expanded;
          setDesired(next);
          if (next) requestOpen();
        }}
      >
        Secondary status
      </button>
      {expanded && <div data-testid="secondary-panel">Secondary details</div>}
    </div>
  );
}

describe('ComposerStatusStack', () => {
  it('stacks status pills vertically and keeps useExclusiveExpand panels mutually exclusive', () => {
    render(
      <ComposerStatusStack>
        <SessionOrchestrationFlow flow={DONE_FLOW} />
        <SecondaryExclusivePill />
      </ComposerStatusStack>,
    );
    expect(screen.getByTestId('composer-status-stack').className).toContain('flex-col');

    const flowButton = screen.getByRole('button', { name: /Orchestration ready/ });
    const secondaryButton = screen.getByRole('button', { name: 'Secondary status' });

    fireEvent.click(flowButton);
    expect(flowButton.getAttribute('aria-expanded')).toBe('true');
    expect(secondaryButton.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Multi-agent flow')).toBeTruthy();

    fireEvent.click(secondaryButton);
    expect(secondaryButton.getAttribute('aria-expanded')).toBe('true');
    expect(flowButton.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('secondary-panel')).toBeTruthy();
    expect(screen.queryByText('Multi-agent flow')).toBeNull();
  });

  it('auto-opens orchestration while SessionTodoList stays collapsed by default', () => {
    render(
      <ComposerStatusStack>
        <SessionOrchestrationFlow flow={ACTIVE_FLOW} />
        <SessionTodoList todos={ACTIVE_TODOS} />
      </ComposerStatusStack>,
    );
    expect(
      screen.getByRole('button', { name: /心算 17\+28/ }).getAttribute('aria-expanded'),
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: /写补丁/ }).getAttribute('aria-expanded'),
    ).toBe('false');
    expect(screen.queryByTestId('todo-item-b')).toBeNull();
  });
});
