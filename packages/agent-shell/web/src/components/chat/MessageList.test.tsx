import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@steerable/agent-protocol';
import {
  peekConversationPreview,
  resetConversationPreviewForTests,
} from '@/layouts/conversation-preview';
import { MessageList } from './MessageList';

describe('MessageList 回合吸顶结构 (Turn-based Sticky Grouping)', () => {
  it('正确将消息划分到各轮 conversation-turn 中，且用户消息容器具备 sticky 类', () => {
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: '第一轮问题',
        createdAt: '2026-09-29T06:00:00.000Z',
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '第一轮回复内容',
        createdAt: '2026-09-29T06:00:05.000Z',
      },
      {
        id: 'u2',
        role: 'user',
        content: '第二轮问题 1',
        createdAt: '2026-09-29T06:01:00.000Z',
      },
      {
        id: 'u3',
        role: 'user',
        content: '第二轮追加问题 2',
        createdAt: '2026-09-29T06:01:02.000Z',
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '第二轮回复内容',
        createdAt: '2026-09-29T06:01:10.000Z',
      },
    ];

    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );

    const turnElements = container.querySelectorAll<HTMLElement>('.conversation-turn');
    expect(turnElements).toHaveLength(2);

    expect(turnElements[0].getAttribute('data-conversation-turn')).toBe('turn-u1');
    expect(turnElements[1].getAttribute('data-conversation-turn')).toBe('turn-u2');

    const stickyHeaders = container.querySelectorAll<HTMLElement>('.sticky.top-0');
    expect(stickyHeaders).toHaveLength(2);

    // 第 1 轮内只有 1 个独立 user message
    const userMsg1 = turnElements[0].querySelector('[data-message-id="u1"]');
    expect(userMsg1).not.toBeNull();
    expect(turnElements[0].textContent).toContain('第一轮问题');
    expect(turnElements[0].textContent).toContain('第一轮回复内容');

    // 第 2 轮内是 2 个 user message 构成的 user-group
    const userGroup2 = turnElements[1].querySelector('[data-message-role="user-group"]');
    expect(userGroup2).not.toBeNull();
    expect(turnElements[1].textContent).toContain('第二轮问题 1');
    expect(turnElements[1].textContent).toContain('第二轮追加问题 2');
    expect(turnElements[1].textContent).toContain('第二轮回复内容');
  });

  it('没有用户消息时（如系统提示/开局助理消息），依然正常渲染', () => {
    const messages: ChatMessage[] = [
      {
        id: 'a0',
        role: 'assistant',
        content: '你好，我是智能助手。',
        createdAt: '2026-09-29T05:59:00.000Z',
      },
    ];

    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );

    const turnElements = container.querySelectorAll<HTMLElement>('.conversation-turn');
    expect(turnElements).toHaveLength(1);
    expect(turnElements[0].getAttribute('data-conversation-turn')).toBe('turn-head-a0');
    expect(turnElements[0].querySelector('.sticky.top-0')).toBeNull();
    expect(turnElements[0].textContent).toContain('你好，我是智能助手。');
  });

  it('隐藏内部 goal/loop 唤醒，只显示正常的助手回复', () => {
    const messages: ChatMessage[] = [
      {
        id: 'u-goal',
        role: 'user',
        content: '<objective>do not show</objective>',
        createdAt: '2026-09-29T06:00:00.000Z',
        messageMetadata: JSON.stringify({
          internal: true,
          trigger: 'goal',
          sourceId: 'goal-1',
        }),
      },
      {
        id: 'a-goal',
        role: 'assistant',
        content: '继续执行',
        createdAt: '2026-09-29T06:00:01.000Z',
      },
    ];
    const { queryByTestId, queryByText } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(queryByTestId('internal-turn-goal')).toBeNull();
    expect(queryByText(/do not show/)).toBeNull();
    expect(queryByText('继续执行')).not.toBeNull();
  });

  it('停在底部时把最近一份可预览产物交给右侧', () => {
    resetConversationPreviewForTests();
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: '做一份介绍',
        createdAt: '2026-09-29T06:00:00.000Z',
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '好了',
        createdAt: '2026-09-29T06:00:05.000Z',
      },
    ];
    render(
      <MessageList
        chatId="chat-1"
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        turnFilesByMessageId={{
          a1: [
            { path: '/work/build.py', kind: 'created' },
            { path: '/work/deck.pptx', kind: 'created', category: 'deliverable' },
          ],
        }}
      />,
    );
    expect(peekConversationPreview('chat-1')).toEqual({
      chatId: 'chat-1',
      messageId: 'a1',
      path: '/work/deck.pptx',
    });
    resetConversationPreviewForTests();
  });
});

// 「继续」只属于最后一个回合：继续一个更早的失败回合，会在用户后来发的
// 消息之后接上旧任务的输出，前后顺序就乱了。这条对应需求 R2 第 4 条。
describe('MessageList 继续按钮的作用范围（T-CNT-17）', () => {
  const failedAssistant = (id: string, at: string): ChatMessage => ({
    id,
    role: 'assistant',
    content: '',
    createdAt: at,
    messageMetadata: JSON.stringify({
      completionStatus: 'failed',
      completionReason: 'transport error: ConnectError',
    }),
  } as ChatMessage);

  it('只有最后一个回合的失败卡片带「继续」', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '第一个任务', createdAt: '2026-11-05T06:00:00.000Z' },
      failedAssistant('a1', '2026-11-05T06:00:05.000Z'),
      { id: 'u2', role: 'user', content: '换个事情', createdAt: '2026-11-05T06:01:00.000Z' },
      failedAssistant('a2', '2026-11-05T06:01:05.000Z'),
    ];

    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        failureAction={() => ({ onClick: () => {} })}
      />,
    );

    // 两张失败卡片都在，但只有最后一张提供了「继续」。
    expect(container.querySelectorAll('[data-testid="turn-failure"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-action="retry"]')).toHaveLength(1);
  });

  it('用户发了新消息之后，旧失败回合不再有「继续」，重新生成仍在', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '第一个任务', createdAt: '2026-11-05T06:00:00.000Z' },
      failedAssistant('a1', '2026-11-05T06:00:05.000Z'),
      { id: 'u2', role: 'user', content: '换个事情', createdAt: '2026-11-05T06:01:00.000Z' },
    ];

    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        failureAction={() => ({ onClick: () => {} })}
        onRegenerate={async () => {}}
      />,
    );

    expect(container.querySelectorAll('[data-action="retry"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-action="regenerate"]')).toHaveLength(1);
    // 详情入口保留：诊断信息是排查时唯一能拿到的现场。
    expect(container.querySelectorAll('[data-action="details"]')).toHaveLength(1);
  });

  it('T6: 仅最后一条用户消息提供编辑入口，支持修改并重新提交以及 Escape/取消还原 (#25)', async () => {
    const onEditUserMessage = vi.fn();
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '第一条旧消息', createdAt: '2026-11-05T06:00:00.000Z' },
      { id: 'a1', role: 'assistant', content: '第一条回复', createdAt: '2026-11-05T06:00:05.000Z' },
      { id: 'u2', role: 'user', content: '误触回车的半句', createdAt: '2026-11-05T06:01:00.000Z' },
      { id: 'a2', role: 'assistant', content: '半截回复', createdAt: '2026-11-05T06:01:05.000Z' },
    ];

    const { container, getByTestId, queryByTestId } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        onEditUserMessage={onEditUserMessage}
      />,
    );

    const editButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-action="edit-user-message"]',
    );
    expect(editButtons).toHaveLength(1);

    // 打开编辑 → Escape 取消不触发提交
    editButtons[0].click();
    await Promise.resolve();
    const inputAfterOpen = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="edit-user-message-input"]',
    );
    expect(inputAfterOpen).not.toBeNull();
    expect(inputAfterOpen!.value).toBe('误触回车的半句');

    inputAfterOpen!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(queryByTestId('edit-user-message-input')).toBeNull();
    expect(onEditUserMessage).not.toHaveBeenCalled();

    // 再次打开编辑 → 修改内容并点「保存并提交」
    const reopenBtn = container.querySelector<HTMLButtonElement>(
      '[data-action="edit-user-message"]',
    )!;
    reopenBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    const textarea = getByTestId('edit-user-message-input') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    setter?.call(textarea, '补全后的完整问题');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));

    const saveBtn = container.querySelector<HTMLButtonElement>(
      '[data-action="save-edit-user-message"]',
    )!;
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(onEditUserMessage).toHaveBeenCalledWith('u2', '补全后的完整问题');
  });
});

describe('MessageList 回合吸顶任务进度条 (TurnTodoStrip)', () => {
  it('在当前最新回合的吸顶单条用户消息与合并用户消息组下方无缝挂载折叠任务条，跨回合或全部完成后自动退场', () => {
    const todoActions = [
      {
        tool: 'todo_write',
        arguments: {
          todos: [
            { id: '1', content: '收集杜甫资料', status: 'completed' },
            { id: '2', content: '生成 PPT 脚本', status: 'in_progress' },
            { id: '3', content: '校验导出排版', status: 'pending' },
          ],
        },
      },
    ];

    const singleTurnMessages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '生成介绍杜甫的ppt', createdAt: '2026-12-01T06:00:00.000Z' },
      { id: 'a1', role: 'assistant', content: '正在制作', createdAt: '2026-12-01T06:00:02.000Z' },
    ];

    const { container, rerender, queryByTestId } = render(
      <MessageList
        messages={singleTurnMessages}
        isStreaming
        agents={[]}
        currentAgent={null}
        currentTurnActions={todoActions}
      />,
    );

    const sticky = container.querySelector('.sticky.top-0.z-20');
    expect(sticky).not.toBeNull();
    const userBubbleCard = container.querySelector('[data-message-id="u1"] > div > div');
    expect(userBubbleCard?.className).toContain('rounded-t-agent-lg');
    expect(userBubbleCard?.className).toContain('rounded-b-none');

    const strip = sticky?.querySelector('[data-testid="session-todo-list"]');
    expect(strip).not.toBeNull();
    const stripButton = strip?.querySelector('button');
    expect(stripButton?.getAttribute('aria-expanded')).toBe('false');
    expect(strip?.textContent).toContain('生成 PPT 脚本');
    expect(strip?.textContent).toContain('2/3');

    // 多条连续用户消息合并组（user-group）同样圆角无缝衔接
    const groupedTurnMessages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '生成介绍杜甫的ppt', createdAt: '2026-12-01T06:00:00.000Z' },
      { id: 'u2', role: 'user', content: '共 10 页深色古风', createdAt: '2026-12-01T06:00:01.000Z' },
      { id: 'a1', role: 'assistant', content: '正在制作', createdAt: '2026-12-01T06:00:02.000Z' },
    ];
    rerender(
      <MessageList
        messages={groupedTurnMessages}
        isStreaming
        agents={[]}
        currentAgent={null}
        currentTurnActions={todoActions}
      />,
    );
    const userGroupCard = container.querySelector('[data-message-role="user-group"] > div > div');
    expect(userGroupCard?.className).toContain('rounded-t-agent-lg');
    expect(userGroupCard?.className).toContain('rounded-b-none');

    // 用户发起新一轮提问（u3）后，上一轮未完成的 todo 不会串到新回合，旧回合也不再悬挂条带
    rerender(
      <MessageList
        messages={[
          ...groupedTurnMessages,
          { id: 'u3', role: 'user', content: '再加一页年表', createdAt: '2026-12-01T06:02:00.000Z' },
        ]}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        executedActionsByMessageId={{ a1: todoActions }}
      />,
    );
    expect(queryByTestId('session-todo-list')).toBeNull();
  });
});
