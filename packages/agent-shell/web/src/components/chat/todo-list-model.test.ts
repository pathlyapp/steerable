import { describe, expect, it } from 'vitest';
import type { ExecutedAction } from './ExecutedActionsCard';
import {
  extractTodosFromAction,
  latestTodosFromActions,
  parseTodosPayload,
  resolveLatestSessionTodos,
  resolveTurnTodos,
  shouldShowTurnTodoStrip,
  summarizeTodoWriteAction,
} from './todo-list-model';

const TODOS = [
  { id: 'a', content: '调研仓库', status: 'completed' as const },
  { id: 'b', content: '写补丁', status: 'in_progress' as const },
  { id: 'c', content: '跑测试', status: 'pending' as const },
];

describe('parseTodosPayload', () => {
  it('reads a bare todos array and the sidecar envelope', () => {
    expect(parseTodosPayload({ todos: TODOS })?.map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(
      parseTodosPayload({
        success: true,
        data: { value: { todos: TODOS, summary: { total: 3 } } },
      })?.map((t) => t.status),
    ).toEqual(['completed', 'in_progress', 'pending']);
  });

  it('parses a resultPreview JSON string', () => {
    const todos = parseTodosPayload(JSON.stringify({ todos: TODOS }));
    expect(todos?.[1].content).toBe('写补丁');
  });

  it('rejects a malformed item instead of half-rendering', () => {
    expect(
      parseTodosPayload({
        todos: [{ id: 'a', content: 'x', status: 'done' }],
      }),
    ).toBeNull();
  });
});

describe('extractTodosFromAction', () => {
  it('prefers the result list, then falls back to in-flight arguments', () => {
    expect(
      extractTodosFromAction({
        tool: 'todo_write',
        arguments: { todos: TODOS },
        result: { todos: [{ ...TODOS[0], status: 'completed' }] },
      })?.[0].status,
    ).toBe('completed');

    expect(
      extractTodosFromAction({
        tool: 'todo_write',
        arguments: { todos: TODOS },
      })?.map((t) => t.id),
    ).toEqual(['a', 'b', 'c']);
  });

  it('ignores other tools', () => {
    expect(
      extractTodosFromAction({
        tool: 'local_read_file',
        arguments: { todos: TODOS },
      }),
    ).toBeNull();
  });
});

describe('summarizeTodoWriteAction', () => {
  it('names the in-progress item', () => {
    expect(summarizeTodoWriteAction('todo_write', { todos: TODOS }, undefined)).toBe(
      'Task list 1/3 · 写补丁',
    );
  });

  it('marks an all-completed list', () => {
    const done = TODOS.map((t) => ({ ...t, status: 'completed' as const }));
    expect(summarizeTodoWriteAction('todo_write', { todos: done }, undefined)).toBe(
      'Task list 3/3 done',
    );
  });
});

describe('latestTodosFromActions / resolveLatestSessionTodos', () => {
  it('takes the last todo_write rewrite', () => {
    const actions: ExecutedAction[] = [
      { tool: 'todo_write', arguments: { todos: TODOS } },
      {
        tool: 'todo_write',
        arguments: {
          todos: TODOS.map((t) => ({ ...t, status: 'completed' as const })),
        },
      },
    ];
    expect(latestTodosFromActions(actions)?.every((t) => t.status === 'completed')).toBe(
      true,
    );
  });

  it('prefers the live turn over older messages', () => {
    const todos = resolveLatestSessionTodos({
      messages: [{ id: 'm1' }, { id: 'm2' }],
      executedActionsByMessageId: {
        m1: [
          {
            tool: 'todo_write',
            arguments: { todos: [{ id: 'old', content: '旧清单', status: 'pending' }] },
          },
        ],
      },
      currentTurnActions: [{ tool: 'todo_write', arguments: { todos: TODOS } }],
    });
    expect(todos?.map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('walks historical messages newest-first when the live turn has no list', () => {
    const todos = resolveLatestSessionTodos({
      messages: [{ id: 'm1' }, { id: 'm2' }],
      executedActionsByMessageId: {
        m1: [
          {
            tool: 'todo_write',
            arguments: { todos: [{ id: 'old', content: '旧清单', status: 'pending' }] },
          },
        ],
        m2: [{ tool: 'todo_write', arguments: { todos: TODOS } }],
      },
    });
    expect(todos?.map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('resolveTurnTodos / shouldShowTurnTodoStrip', () => {
  it('scopes todos strictly to the given turn and never leaks from earlier turns', () => {
    const turn2Todos = resolveTurnTodos({
      assistantMessageIds: ['a2'],
      executedActionsByMessageId: {
        a1: [{ tool: 'todo_write', arguments: { todos: TODOS } }],
      },
      isLatestTurn: false,
    });
    expect(turn2Todos).toBeNull();
  });

  it('prefers live currentTurnActions while streaming and falls back to persisted turn actions', () => {
    const live = resolveTurnTodos({
      assistantMessageIds: ['a1'],
      executedActionsByMessageId: {
        a1: [
          {
            tool: 'todo_write',
            arguments: { todos: [{ id: 'old', content: '旧步骤', status: 'in_progress' }] },
          },
        ],
      },
      currentTurnActions: [{ tool: 'todo_write', arguments: { todos: TODOS } }],
      isLatestTurn: true,
    });
    expect(live?.map((item) => item.id)).toEqual(['a', 'b', 'c']);

    const settled = resolveTurnTodos({
      assistantMessageIds: ['a1', 'a2'],
      executedActionsByMessageId: {
        a1: [
          {
            tool: 'todo_write',
            arguments: { todos: [{ id: 'old', content: '旧步骤', status: 'in_progress' }] },
          },
        ],
        a2: [{ tool: 'todo_write', arguments: { todos: TODOS } }],
      },
      isLatestTurn: false,
    });
    expect(settled?.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('shows strip only on the latest turn while incomplete or streaming, and hides once all-completed turn settles', () => {
    const done = TODOS.map((t) => ({ ...t, status: 'completed' as const }));
    expect(shouldShowTurnTodoStrip(TODOS, { isLatestTurn: false, isTurnStreaming: false })).toBe(
      false,
    );
    expect(shouldShowTurnTodoStrip(TODOS, { isLatestTurn: true, isTurnStreaming: false })).toBe(
      true,
    );
    expect(shouldShowTurnTodoStrip(done, { isLatestTurn: true, isTurnStreaming: true })).toBe(
      true,
    );
    expect(shouldShowTurnTodoStrip(done, { isLatestTurn: true, isTurnStreaming: false })).toBe(
      false,
    );
  });
});
