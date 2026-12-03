import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHOW_THINKING_CONTENT_STORAGE_KEY,
  persistThinkingDisplay,
} from '@/lib/show-thinking-content';
import type { ThinkingDisplayMode } from '@/lib/show-thinking-content';
import type { TurnBlock } from './turn-timeline';

vi.mock('./Markdown', () => ({
  Markdown: ({ children }: { children: string }) => <span>{children}</span>,
}));

vi.mock('./ExecutedActionsCard', () => ({
  ToolsFlow: ({
    actions,
    defaultExpanded,
  }: {
    actions: Array<{ tool: string }>;
    defaultExpanded?: boolean;
  }) => (
    <div data-testid="tools-flow" data-expanded={defaultExpanded ? 'true' : 'false'}>
      {actions.map((action) => action.tool).join(',')}
    </div>
  ),
}));

const { TurnProcessGroup, THINKING_PEEK_HEIGHT } = await import('./TurnProcessGroup');

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.removeItem(SHOW_THINKING_CONTENT_STORAGE_KEY);
});

const tool = (name: string, running = false): TurnBlock => ({
  type: 'tools',
  actions: [{ tool: name, arguments: {}, ...(running ? {} : { result: { success: true } }) }],
});

const blocks: TurnBlock[] = [
  { type: 'reasoning', content: '先读配置' },
  tool('csv_get_config'),
  { type: 'reasoning', content: '再查天气' },
  tool('web_fetch'),
  { type: 'text', content: '本地 CSV 配置' },
];

function processToggle() {
  return screen.getByTestId('turn-process-toggle');
}

function renderGroup(overrides: {
  blocks?: TurnBlock[];
  isStreaming?: boolean;
  startedAtMs?: number;
  durationMs?: number;
  thinkingDisplay?: ThinkingDisplayMode;
  showThinkingContent?: boolean;
} = {}) {
  return render(
    <TurnProcessGroup
      blocks={overrides.blocks ?? blocks}
      isStreaming={overrides.isStreaming ?? false}
      startedAtMs={overrides.startedAtMs}
      durationMs={overrides.durationMs}
      thinkingDisplay={overrides.thinkingDisplay}
      showThinkingContent={overrides.showThinkingContent}
      agents={[]}
      chats={[]}
      emptyFallback={<div>empty</div>}
      renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
    />,
  );
}

describe('TurnProcessGroup', () => {
  it('puts work and thinking chevrons before the title (Codex style)', () => {
    renderGroup({
      isStreaming: true,
      thinkingDisplay: 'full',
      blocks: blocks.slice(0, 1),
    });
    const work = processToggle();
    expect(work.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(work.lastElementChild?.tagName.toLowerCase()).toBe('span');
    const think = screen.getByTestId('turn-thinking').querySelector('button');
    expect(think?.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(think?.lastElementChild?.tagName.toLowerCase()).toBe('span');
  });

  it('collapses think+tool process after a finished summary, leaving the answer visible', () => {
    renderGroup({ isStreaming: false });

    const toggle = processToggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Thought 2 times · 2 tool calls');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.queryByTestId('tools-flow')).toBeNull();
    expect(screen.getByTestId('answer').textContent).toBe('本地 CSV 配置');
  });

  it('folds completed historical steps behind a summary while streaming and expands them on click', () => {
    const view = renderGroup({
      isStreaming: true,
      blocks: [
        ...blocks.slice(0, 4),
        tool('local_run_snippet', true),
      ],
      showThinkingContent: false,
    });

    expect(processToggle().textContent).toBe('Working');
    expect(processToggle().getAttribute('aria-expanded')).toBe('true');
    const historyFold = screen.getByTestId('turn-history-fold');
    expect(historyFold.getAttribute('aria-expanded')).toBe('false');
    expect(historyFold.textContent).toBe('Completed 2 steps');
    // Only the currently running task is directly visible while historical steps stay folded
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_run_snippet',
    ]);
    expect(screen.queryByTestId('turn-thinking')).toBeNull();

    // Expanding the history fold reveals the completed thinking folds and settled tools
    fireEvent.click(historyFold);
    expect(historyFold.getAttribute('aria-expanded')).toBe('true');
    const folds = screen.getAllByTestId('turn-thinking');
    expect(folds).toHaveLength(2);
    expect(folds[0].querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(folds[1].querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'csv_get_config',
      'web_fetch',
      'local_run_snippet',
    ]);
    expect(screen.queryByTestId('answer')).toBeNull();

    view.rerender(
      <TurnProcessGroup
        blocks={blocks}
        isStreaming={false}
        showThinkingContent={false}
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );

    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(processToggle().textContent).toContain('Thought 2 times · 2 tool calls');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.getByTestId('answer').textContent).toBe('本地 CSV 配置');
  });

  it('splits a single tools block while streaming so settled tasks fold and only active tasks show', () => {
    renderGroup({
      isStreaming: true,
      blocks: [
        {
          type: 'tools',
          actions: [
            {
              tool: 'local_exec_shell',
              arguments: { command: 'ls -la /tmp' },
              approval: { kind: 'allow_once' },
              result: { success: true },
            },
            {
              tool: 'local_exec_shell',
              arguments: { command: 'python3 -c "import pptx"' },
              approval: { kind: 'allow_for_session', cached: true },
              result: { success: true },
            },
            {
              tool: 'local_run_snippet',
              arguments: { code: 'build_deck()' },
            },
          ],
        },
      ],
    });

    const historyFold = screen.getByTestId('turn-history-fold');
    expect(historyFold.textContent).toBe('Completed 2 steps');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_run_snippet',
    ]);

    fireEvent.click(historyFold);
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_exec_shell,local_exec_shell',
      'local_run_snippet',
    ]);
  });

  it('hides thinking body while streaming when mode is hidden', () => {
    renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 4),
      thinkingDisplay: 'hidden',
    });

    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.queryByText('再查天气')).toBeNull();
    expect(screen.queryByTestId('tools-flow')).toBeNull();
  });

  it('keeps the work line as 工作中 when thinking is hidden', () => {
    renderGroup({
      isStreaming: true,
      thinkingDisplay: 'hidden',
      startedAtMs: Date.parse('2026-09-08T12:00:00.000Z'),
      blocks: [{ type: 'reasoning', content: '先读配置先读配置先读配置先读配置' }],
    });

    expect(processToggle().textContent).toBe('Working');
    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.queryByText('先读配置先读配置先读配置先读配置')).toBeNull();
  });

  it('shows live thinking time on the 思考 fold', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:00:00.000Z'));
    renderGroup({
      isStreaming: true,
      thinkingDisplay: 'full',
      blocks: [{ type: 'reasoning', content: '先读配置先读配置先读配置先读配置' }],
    });
    expect(processToggle().textContent).toBe('Working');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    const fold = screen.getByTestId('turn-thinking').querySelector('button');
    expect(fold?.textContent).toContain('Thinking');
    expect(fold?.textContent).toContain('1s');
    expect(fold?.textContent).not.toMatch(/tok\/s/);
  });

  it('shows a fixed 5-line thinking peek only on the live round, folding prior completed steps, then folds work', () => {
    const view = renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 3),
      thinkingDisplay: 'peek',
    });

    const historyFold = screen.getByTestId('turn-history-fold');
    expect(historyFold.textContent).toBe('Completed 1 step');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.queryByTestId('tools-flow')).toBeNull();

    const folds = screen.getAllByTestId('turn-thinking');
    expect(folds).toHaveLength(1);
    expect(folds[0].querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
    const peek = screen.getByTestId('thinking-peek');
    expect(peek.getAttribute('data-peek-lines')).toBe('5');
    expect(peek.style.height).toBe('');
    expect(peek.style.maxHeight).toBe(THINKING_PEEK_HEIGHT);
    expect(peek.textContent).toContain('再查天气');

    view.rerender(
      <TurnProcessGroup
        blocks={blocks}
        isStreaming={false}
        thinkingDisplay="peek"
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );

    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.queryByText('再查天气')).toBeNull();
    expect(screen.getByTestId('answer').textContent).toBe('本地 CSV 配置');
  });

  it('collapses the thinking body once that round finishes', () => {
    const view = renderGroup({
      isStreaming: true,
      thinkingDisplay: 'peek',
      blocks: [{ type: 'reasoning', content: '先读配置' }],
    });
    expect(screen.getByTestId('thinking-peek').textContent).toContain('先读配置');

    view.rerender(
      <TurnProcessGroup
        blocks={[{ type: 'reasoning', content: '先读配置' }, tool('local_run_snippet', true)]}
        isStreaming
        thinkingDisplay="peek"
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );

    const fold = screen.getByTestId('turn-thinking');
    expect(fold.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.getByTestId('tools-flow').textContent).toBe('local_run_snippet');
  });

  it('renders HTML-like reasoning as plain text in the peek', () => {
    renderGroup({
      isStreaming: true,
      blocks: [{ type: 'reasoning', content: '比较 a < b 再调用 <tool>' }],
      thinkingDisplay: 'peek',
    });
    const peek = screen.getByTestId('thinking-peek');
    expect(peek.textContent).toContain('比较 a < b 再调用 <tool>');
    expect(peek.style.height).toBe('');
    expect(peek.style.maxHeight).toBe(THINKING_PEEK_HEIGHT);
  });

  it('folds the work row after the summary even when 完整显示 is on', () => {
    const view = renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 4),
      thinkingDisplay: 'full',
    });

    expect(processToggle().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 1 step');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual(['web_fetch']);

    view.rerender(
      <TurnProcessGroup
        blocks={blocks}
        isStreaming={false}
        thinkingDisplay="full"
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );

    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.getByTestId('answer').textContent).toBe('本地 CSV 配置');
  });

  it('collapses work after finish even if the row was toggled during the stream', async () => {
    const view = renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 4),
      thinkingDisplay: 'full',
    });
    fireEvent.click(processToggle());
    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(processToggle());
    expect(processToggle().getAttribute('aria-expanded')).toBe('true');

    view.rerender(
      <TurnProcessGroup
        blocks={blocks}
        isStreaming={false}
        thinkingDisplay="full"
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );

    await waitFor(() =>
      expect(processToggle().getAttribute('aria-expanded')).toBe('false'),
    );
  });

  it('follows the settings switch without a prop override', async () => {
    persistThinkingDisplay('hidden');
    renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 1),
    });
    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('先读配置')).toBeNull();
    persistThinkingDisplay('peek');
    await waitFor(() =>
      expect(processToggle().getAttribute('aria-expanded')).toBe('true'),
    );
    expect(screen.getByText('先读配置')).toBeTruthy();
    expect(screen.getByTestId('thinking-peek')).toBeTruthy();
  });

  it('keeps intermediate commentary text directly visible while folding prior tool/thinking steps (Codex style)', () => {
    renderGroup({
      isStreaming: true,
      thinkingDisplay: 'full',
      blocks: [
        { type: 'reasoning', content: '先想一下' },
        { type: 'text', content: '我先检查一下环境里可用的 PPT 生成能力。' },
        {
          type: 'tools',
          actions: [
            { id: 'c1', tool: 'local_exec', arguments: { cmd: 'which python3' }, result: 'ok' },
            { id: 'c2', tool: 'local_exec', arguments: { cmd: 'pip list' }, result: 'ok' },
          ],
        },
        { type: 'reasoning', content: '再写脚本' },
      ],
    });

    // Commentary text stays directly visible without opening `turn-history-fold`.
    expect(screen.getByTestId('turn-response').textContent).toContain(
      '我先检查一下环境里可用的 PPT 生成能力。',
    );
    // Settled tools after the commentary fold behind `Completed 2 steps`, while live thinking stays open.
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 2 steps');
    const thinking = screen.getAllByTestId('turn-thinking');
    expect(thinking).toHaveLength(2);
    expect(thinking[0]!.textContent).not.toContain('先想一下');
    expect(thinking[1]!.textContent).toContain('再写脚本');
    expect(screen.queryByTestId('tools-flow')).toBeNull();
    expect(screen.queryByTestId('answer')).toBeNull();

    fireEvent.click(screen.getByTestId('turn-history-fold'));
    expect(screen.getByTestId('tools-flow').textContent).toContain('local_exec');
  });

  it('lets the current stage 思考 block collapse without hiding current stage 回应', () => {
    renderGroup({
      isStreaming: true,
      thinkingDisplay: 'full',
      blocks: [
        { type: 'reasoning', content: '先想一下' },
        { type: 'text', content: '我先搜工具' },
      ],
    });

    const foldToggle = screen.getByTestId('turn-thinking').querySelector('button');
    expect(foldToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('turn-response').textContent).toContain('我先搜工具');
  });

  it('promotes only the last text to 结论 after the stream ends, folding earlier commentary behind Worked for Xs and showing it immediately on expand', () => {
    renderGroup({
      isStreaming: false,
      thinkingDisplay: 'full',
      blocks: [
        { type: 'reasoning', content: '先想一下' },
        { type: 'text', content: '我先搜工具' },
        { type: 'reasoning', content: '再写脚本' },
        { type: 'text', content: 'PPT 已生成' },
      ],
    });

    // Collapsed finished view shows only the final conclusion.
    expect(screen.getByTestId('answer').textContent).toBe('PPT 已生成');
    expect(screen.queryByTestId('turn-response')).toBeNull();

    // Expanding `Worked for Xs` immediately shows intermediate commentary without a second fold click.
    fireEvent.click(processToggle());
    expect(screen.getByTestId('turn-response').textContent).toContain('我先搜工具');
    expect(screen.queryByText('PPT 已生成')?.closest('[data-testid="turn-response"]')).toBeNull();
  });

  it('peek fold shows 5 lines when expanded and hides when collapsed', () => {
    renderGroup({ isStreaming: false, thinkingDisplay: 'peek' });
    fireEvent.click(processToggle());
    const fold = screen.getByTestId('turn-thinking').querySelector('button');
    expect(fold?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(fold!);
    expect(fold?.getAttribute('aria-expanded')).toBe('true');
    const peek = screen.getByTestId('thinking-peek');
    expect(peek.getAttribute('data-peek-lines')).toBe('5');
    expect(peek.style.height).toBe('');
    expect(peek.style.maxHeight).toBe(THINKING_PEEK_HEIGHT);
    expect(peek.textContent).toContain('再查天气');
    fireEvent.click(fold!);
    expect(fold?.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('再查天气')).toBeNull();
  });

  it('shows only the latest stage + history fold when disclosure is clicked after finish, and expands all on second click', () => {
    renderGroup({ isStreaming: false });
    fireEvent.click(processToggle());
    expect(processToggle().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 1 step');
    expect(screen.getAllByTestId('turn-thinking')).toHaveLength(1);
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual(['web_fetch']);

    const stageThinkBtn = screen.getByTestId('turn-thinking').querySelector('button')!;
    expect(stageThinkBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(stageThinkBtn);
    expect(stageThinkBtn.getAttribute('aria-expanded')).toBe('true');
    const peek = screen.getByTestId('turn-thinking').querySelector('[data-testid="thinking-peek"]');
    expect(peek?.getAttribute('data-peek-lines')).toBe('5');
    expect((peek as HTMLElement).style.maxHeight).toBe(THINKING_PEEK_HEIGHT);
    expect(peek?.textContent).toContain('再查天气');
    fireEvent.click(stageThinkBtn);
    expect(stageThinkBtn.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(screen.getByTestId('turn-history-fold'));
    expect(screen.getAllByTestId('turn-thinking')).toHaveLength(2);
    expect(screen.getAllByTestId('tools-flow')).toHaveLength(2);
  });

  it('hides thinking body and shows only the latest tool when the setting is 隐藏, folding earlier tools', () => {
    renderGroup({ isStreaming: false, thinkingDisplay: 'hidden' });
    expect(processToggle().textContent).toBe('2 tool calls');
    fireEvent.click(processToggle());
    expect(screen.queryByTestId('turn-thinking')).toBeNull();
    expect(screen.queryByTestId('thinking-peek')).toBeNull();
    expect(screen.queryByText('先读配置')).toBeNull();
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 1 step');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual(['web_fetch']);

    fireEvent.click(screen.getByTestId('turn-history-fold'));
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'csv_get_config',
      'web_fetch',
    ]);
  });

  it('omits the work disclosure after finish when thinking is hidden and no tools or narration exist', () => {
    renderGroup({
      isStreaming: false,
      thinkingDisplay: 'hidden',
      blocks: [
        { type: 'reasoning', content: '先想一下' },
        { type: 'text', content: '直接回答。' },
      ],
    });
    expect(screen.queryByTestId('turn-process-toggle')).toBeNull();
    expect(screen.getByTestId('answer').textContent).toBe('直接回答。');
  });

  it('folds a tools-only turn when the setting is off', () => {
    renderGroup({
      isStreaming: false,
      blocks: [tool('csv_get_config')],
      showThinkingContent: false,
    });
    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('tools-flow')).toBeNull();
    expect(processToggle().textContent).toContain('1 tool calls');
  });

  it('folds a finished tools-only turn even when 完整显示 is on', () => {
    renderGroup({
      isStreaming: false,
      blocks: [tool('csv_get_config')],
      showThinkingContent: true,
    });
    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('tools-flow')).toBeNull();
    expect(processToggle().textContent).toContain('1 tool calls');
  });

  it('keeps the work line as 工作中 while a tool is running', () => {
    renderGroup({
      isStreaming: true,
      blocks: [{ type: 'reasoning', content: '先读配置' }, tool('local_run_snippet', true)],
      showThinkingContent: false,
    });
    expect(processToggle().textContent).toBe('Working');
    const fold = screen.getByTestId('turn-thinking');
    expect(fold.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    expect(fold.textContent).not.toContain('先读配置');
    expect(screen.getByTestId('tools-flow').textContent).toBe('local_run_snippet');
  });

  it('puts live thinking time on the 思考 fold, not the work line', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:00:00.000Z'));
    renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 1),
      startedAtMs: Date.parse('2026-09-08T12:00:00.000Z'),
      thinkingDisplay: 'full',
    });
    expect(processToggle().textContent).toBe('Working');
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(processToggle().textContent).toBe('Working');
    expect(screen.getByTestId('turn-thinking').querySelector('button')?.textContent).toContain('12s');
  });

  it('keeps thinking duration on the 思考 fold after the turn finishes', () => {
    renderGroup({
      isStreaming: false,
      thinkingDisplay: 'full',
      blocks: [
        { type: 'reasoning', content: '先读配置', durationMs: 8000 },
        { type: 'text', content: '本地 CSV 配置' },
      ],
    });
    fireEvent.click(processToggle());
    expect(screen.getByTestId('turn-thinking').querySelector('button')?.textContent).toBe(
      'Thought for 8s',
    );
  });

  it('appends worked duration after the turn finishes', () => {
    renderGroup({ isStreaming: false, durationMs: 83_000 });
    expect(processToggle().textContent).toContain('Worked for 1m 23s');
  });

  it('omits worked duration for sub-second finished turns', () => {
    renderGroup({ isStreaming: false, durationMs: 400 });
    const label = processToggle().textContent ?? '';
    expect(label).toContain('Thought 2 times · 2 tool calls');
    expect(label).not.toContain('Worked');
  });

  it('freezes live elapsed when the stream ends before durationMs lands', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-08T12:00:12.000Z'));
    const startedAtMs = Date.parse('2026-09-08T12:00:00.000Z');
    const view = renderGroup({
      isStreaming: true,
      blocks: blocks.slice(0, 4),
      startedAtMs,
      showThinkingContent: false,
    });
    view.rerender(
      <TurnProcessGroup
        blocks={blocks}
        isStreaming={false}
        showThinkingContent={false}
        agents={[]}
        chats={[]}
        emptyFallback={<div>empty</div>}
        renderAnswer={(block) => <div data-testid="answer">{block.content}</div>}
      />,
    );
    expect(processToggle().textContent).toContain('Worked for 12s');
  });

  it('promotes final answer above a trailing all-completed todo_write while keeping in-progress todo text in process', () => {
    const allCompletedTodo: TurnBlock = {
      type: 'tools',
      actions: [
        {
          tool: 'todo_write',
          arguments: {
            todos: [
              { id: '1', content: '编写脚本', status: 'completed' },
              { id: '2', content: '交付文件', status: 'completed' },
            ],
          },
          result: { success: true },
        },
      ],
    };
    renderGroup({
      isStreaming: false,
      durationMs: 10_000,
      blocks: [
        { type: 'reasoning', content: '检查完毕', sealed: true },
        { type: 'text', content: 'PPT 做好了，共 11 页。' },
        allCompletedTodo,
      ],
    });
    expect(processToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('answer').textContent).toBe('PPT 做好了，共 11 页。');

    cleanup();
    const inProgressTodo: TurnBlock = {
      type: 'tools',
      actions: [
        {
          tool: 'todo_write',
          arguments: {
            todos: [
              { id: '1', content: '编写脚本', status: 'completed' },
              { id: '2', content: '渲染预览', status: 'in_progress' },
            ],
          },
          result: { success: true },
        },
      ],
    };
    renderGroup({
      isStreaming: false,
      durationMs: 10_000,
      blocks: [
        { type: 'text', content: '现在渲染预览，检查排版。' },
        inProgressTodo,
      ],
    });
    expect(screen.queryByTestId('answer')).toBeNull();
  });

  it('shows only the latest stage on first expand, and folds routine/image rounds inside history on second expand', () => {
    renderGroup({
      isStreaming: false,
      durationMs: 25_000,
      blocks: [
        { type: 'reasoning', content: '检查环境 1', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'local_exec_shell',
              arguments: { command: 'ls /Applications' },
              approval: { kind: 'allow_for_session', cached: true },
              result: { success: true },
            },
          ],
        },
        { type: 'reasoning', content: '检查环境 2', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'local_exec_shell',
              arguments: { command: 'python3 -V' },
              approval: { kind: 'allow_for_session', cached: true },
              result: { success: true },
            },
          ],
        },
        { type: 'reasoning', content: '探测 libreoffice', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'local_exec_shell',
              arguments: { command: 'which soffice' },
              result: { success: false, data: { exitCode: 1, stdout: '', stderr: '' } },
            },
          ],
        },
        { type: 'reasoning', content: '看第 1 页', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'view_image',
              arguments: { path: '/tmp/slide01.png' },
              result: { success: true },
            },
          ],
        },
        { type: 'reasoning', content: '看第 2 页', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'view_image',
              arguments: { path: '/tmp/slide02.png' },
              result: { success: true },
            },
          ],
        },
        { type: 'reasoning', content: '收尾更新', sealed: true },
        {
          type: 'tools',
          actions: [
            {
              tool: 'todo_write',
              arguments: {
                todos: [{ id: '1', content: '完成', status: 'completed' }],
              },
              result: { success: true },
            },
          ],
        },
        { type: 'text', content: '已完成。' },
      ],
    });

    // Self-healed probe failure is hidden on the succeeded turn's top-level summary
    expect(processToggle().textContent).toBe('Worked for 25s');

    fireEvent.click(processToggle());
    expect(screen.getByTestId('turn-history-fold').textContent).toBe(
      'Completed 5 steps · ran commands, viewed images',
    );
    // Only the latest stage (收尾更新 + single todo_write) is directly visible
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'todo_write',
    ]);
    expect(screen.getAllByTestId('turn-thinking')).toHaveLength(1);

    // Expanding history reveals grouped routine/image folds alongside the failed probe
    fireEvent.click(screen.getByTestId('turn-history-fold'));
    const roundFolds = screen.getAllByTestId('turn-rounds-fold');
    expect(roundFolds.map((el) => el.textContent)).toEqual([
      'Explored files · ran 1 command',
      'Viewed 2 images',
    ]);
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_exec_shell',
      'todo_write',
    ]);

    fireEvent.click(roundFolds[0]!);
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_exec_shell',
      'local_exec_shell',
      'local_exec_shell',
      'todo_write',
    ]);
  });

  it('displays only the latest single tool in a multi-tool stage while prioritizing running ask_user', () => {
    renderGroup({
      isStreaming: true,
      blocks: [
        { type: 'reasoning', content: '批量处理' },
        { type: 'text', content: '先检查三个文件' },
        {
          type: 'tools',
          actions: [
            { tool: 'local_read_file', arguments: { path: 'a.ts' }, result: { success: true } },
            { tool: 'local_read_file', arguments: { path: 'b.ts' }, result: { success: true } },
            { tool: 'local_edit_file', arguments: { path: 'c.ts' }, result: { success: true } },
          ],
        },
      ],
    });
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 2 steps');
    expect(screen.getByTestId('turn-response').textContent).toContain('先检查三个文件');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_edit_file',
    ]);

    cleanup();
    renderGroup({
      isStreaming: true,
      blocks: [
        {
          type: 'tools',
          actions: [
            { tool: 'ask_user', arguments: { questions: [] } },
            { tool: 'local_read_file', arguments: { path: 'a.ts' }, result: { success: true } },
          ],
        },
      ],
    });
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 1 step');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'ask_user',
    ]);

    cleanup();
    // 同一批工具同时含实质文件动作与收尾 todo_write 时，焦点保留实质工具而非被 todo_write 抢走
    renderGroup({
      isStreaming: true,
      blocks: [
        {
          type: 'tools',
          actions: [
            {
              tool: 'local_write_file',
              arguments: { path: 'build_dufu_ppt.py' },
              result: { success: true },
            },
            {
              tool: 'todo_write',
              arguments: {
                todos: [{ id: '1', content: '编写脚本', status: 'completed' }],
              },
              result: { success: true },
            },
          ],
        },
      ],
    });
    expect(screen.getByTestId('turn-history-fold').textContent).toBe('Completed 1 step');
    expect(screen.getAllByTestId('tools-flow').map((el) => el.textContent)).toEqual([
      'local_write_file',
    ]);
  });
});
