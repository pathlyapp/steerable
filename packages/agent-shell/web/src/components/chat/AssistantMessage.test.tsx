/**
 * AssistantMessage 时间戳行：分享对话的入口从标题栏挪到最近一条助手回复
 * 时间戳行上的分享、复制、重新生成共用悬停显隐。
 *
 * 回合产物列表：turnFiles 在回合收尾后渲染到回答气泡之下（流式中不渲染）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@steerable/agent-protocol';
import type { LocalChatAgent } from '@/lib/local-api';
import { AssistantMessage } from './AssistantMessage';

vi.mock('@/lib/local-api', () => ({
  openLocalPath: vi.fn(async () => ({ success: true })),
  revealLocalPath: vi.fn(async () => ({ success: true })),
  getLocalFileDownload: vi.fn(async () => ({
    fileName: '报告.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 1024,
    base64: 'QkFTRTY0',
  })),
}));

afterEach(cleanup);

const MESSAGE: ChatMessage = {
  id: 'm1',
  role: 'assistant',
  content: '问好完成。',
  createdAt: '2026-09-13T09:03:00.000Z',
};

describe('AssistantMessage 分享', () => {
  it('没有 onShare 时不画分享按钮', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Share chat screenshot' })).toBeNull();
  });

  it('流式中不画分享按钮', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming
        agents={[]}
        currentAgent={null}
        onShare={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Share chat screenshot' })).toBeNull();
  });

  it('点分享会调用 onShare，成功后提示已复制', async () => {
    const onShare = vi.fn().mockResolvedValue(true);
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        onShare={onShare}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Share chat screenshot' }));
    expect(screen.getByRole('button', { name: 'Share chat screenshot' }).className).toContain(
      'group-hover/message:opacity-100',
    );
    await waitFor(() => expect(onShare).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Share chat screenshot' }).getAttribute('title')).toBe(
        'Screenshot copied to clipboard',
      ),
    );
  });
});

describe('AssistantMessage token 速度', () => {
  it('结束后把模型请求 tok/s 画在时间戳旁边', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        llmSpeed={{
          tokens: 13,
          elapsedMs: 1000,
          live: false,
          closedMs: 1000,
          requestStartedAt: null,
        }}
      />,
    );
    expect(screen.getByTestId('turn-token-speed').textContent).toBe('13 tok/s');
  });

  it('没有用时或几乎没产出时不画速度', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.queryByTestId('turn-token-speed')).toBeNull();
  });
});

describe('AssistantMessage 回合产物列表', () => {
  it('turnFiles 非空且非流式时渲染在回答之下', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        turnFiles={[{ path: '/proj/自我介绍.pptx', kind: 'created', size: 2048 }]}
      />,
    );
    expect(screen.getByText('自我介绍.pptx')).toBeTruthy();
    expect(screen.getByText('Presentation · PPTX')).toBeTruthy();
    expect(screen.getByText('Open with')).toBeTruthy();
  });

  it('流式中不渲染产物列表（数据要等回合收尾）', () => {
    render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming
        agents={[]}
        currentAgent={null}
        turnFiles={[{ path: '/proj/a.md', kind: 'created' }]}
      />,
    );
    expect(screen.queryByText('a.md')).toBeNull();
  });

  it('没有 turnFiles 时不渲染产物卡', () => {
    const { container } = render(
      <AssistantMessage
        message={MESSAGE}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(container.querySelector('[data-turn-files]')).toBeNull();
  });
});

const PARENT: LocalChatAgent = {
  id: 'op',
  slug: 'operator',
  name: '电脑操作员',
  icon: null,
  color: '#111111',
  description: null,
  rolePrompt: null,
  isBuiltin: true,
};

const RESEARCHER: LocalChatAgent = {
  ...PARENT,
  id: 'a1',
  slug: 'researcher',
  name: '调研员',
  color: '#2563eb',
  isBuiltin: false,
};

describe('AssistantMessage 顶栏智能体', () => {
  it('T-TURN-01 单智能体默认会话隐藏重复的 turn-agent-badges，避免每轮顶栏刷屏', () => {
    render(
      <AssistantMessage
        message={{ ...MESSAGE, agentId: PARENT.id }}
        isStreaming={false}
        agents={[PARENT, RESEARCHER]}
        currentAgent={PARENT}
        previousUser={{ content: '本地有什么文件' }}
      />,
    );
    expect(screen.queryByTestId('turn-agent-badges')).toBeNull();
  });

  it('T-RICH-06 已完成回合存在 TurnFilesCard 交付物时，自动静默过程流中重复的 present_files 行', () => {
    render(
      <AssistantMessage
        message={{ ...MESSAGE, agentId: PARENT.id }}
        isStreaming={false}
        agents={[PARENT]}
        currentAgent={PARENT}
        durationMs={5_000}
        timeline={[
          {
            type: 'tools',
            actions: [
              {
                tool: 'local_exec_shell',
                arguments: { command: 'python make_ppt.py' },
                result: { success: true },
              },
              {
                tool: 'present_files',
                arguments: { files: ['/proj/季度汇报.pptx'] },
                result: { success: true },
              },
            ],
          },
          { type: 'text', content: '已生成汇报。' },
        ]}
        turnFiles={[{ path: '/proj/季度汇报.pptx', kind: 'created', size: 4096 }]}
      />,
    );
    expect(screen.getByText('季度汇报.pptx')).toBeTruthy();
    fireEvent.click(screen.getByTestId('turn-process-toggle'));
    expect(screen.getByText('python make_ppt.py')).toBeTruthy();
    expect(screen.queryByText('present_files')).toBeNull();
  });

  it('委派多人时顶栏同时显示父代理和子代理', () => {
    render(
      <AssistantMessage
        message={{ ...MESSAGE, agentId: PARENT.id }}
        isStreaming={false}
        agents={[PARENT, RESEARCHER]}
        currentAgent={PARENT}
        executedActions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'researcher', task: '调研' },
          },
        ]}
        orchestrationChildren={[
          { childId: '0.1', profile: 'explore', status: 'running' },
        ]}
      />,
    );
    const row = screen.getByTestId('turn-agent-badges');
    expect(row.textContent).toContain('电脑操作员');
    expect(row.textContent).toContain('调研员');
    expect(row.textContent).toContain('Explore');
  });

  it('用户 @提及了谁，顶栏就显示谁，不显示内置探索', () => {
    const helper: LocalChatAgent = {
      ...PARENT,
      id: 'h1',
      slug: 'helper',
      name: '智能助手',
      color: '#8b5cf6',
      isBuiltin: false,
    };
    const planner: LocalChatAgent = {
      ...PARENT,
      id: 'p1',
      slug: 'planner',
      name: '日程规划',
      color: '#f59e0b',
      isBuiltin: false,
    };
    render(
      <AssistantMessage
        message={{ ...MESSAGE, agentId: PARENT.id }}
        isStreaming={false}
        agents={[PARENT, helper, planner]}
        currentAgent={PARENT}
        previousUser={{
          content: '@电脑操作员 @智能助手 @日程规划 你们随便做点啥',
        }}
        orchestrationChildren={[{ childId: '0.1', profile: 'explore', status: 'failed' }]}
        executedActions={[
          { tool: 'delegate_subagent', arguments: { subagent_type: 'explore', task: '探环境' } },
        ]}
      />,
    );
    const row = screen.getByTestId('turn-agent-badges');
    expect(row.textContent).toContain('电脑操作员');
    expect(row.textContent).toContain('智能助手');
    expect(row.textContent).toContain('日程规划');
    expect(row.textContent).not.toContain('Explore');
  });
});

// ---------------------------------------------------------------------------
// 失败 / 停止 / 已继续：同一个回合位置上的三种终态
// ---------------------------------------------------------------------------

function metaMessage(metadata: Record<string, unknown>): ChatMessage {
  return {
    id: 'm-fail',
    role: 'assistant',
    content: '',
    createdAt: '2026-11-05T06:00:00.000Z',
    messageMetadata: JSON.stringify(metadata),
  } as ChatMessage;
}

describe('AssistantMessage 失败与停止', () => {
  it('失败的回合：即使没有正文也有「重新生成」（P5-05）', () => {
    render(
      <AssistantMessage
        message={metaMessage({ completionStatus: 'failed', completionReason: 'transport' })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        onRegenerate={async () => {}}
      />,
    );
    expect(screen.getByLabelText('Regenerate')).toBeTruthy();
  });

  it('停止的回合显示中性「已停止」，不是失败卡片', () => {
    render(
      <AssistantMessage
        message={metaMessage({ completionStatus: 'cancelled', completionReason: 'aborted_by_user' })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.getByTestId('turn-stopped')).toBeTruthy();
    expect(screen.queryByTestId('turn-failure')).toBeNull();
    expect(screen.getByText('You stopped this task.')).toBeTruthy();
  });

  it('重新连接时点停止，文案区分开来', () => {
    render(
      <AssistantMessage
        message={metaMessage({
          completionStatus: 'cancelled',
          completionReason: 'aborted_during_retry',
        })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(
      screen.getByText('You stopped this task while it was reconnecting.'),
    ).toBeTruthy();
  });

  it('停止的回合可以继续（P5-04）', () => {
    const onClick = vi.fn();
    render(
      <AssistantMessage
        message={metaMessage({ completionStatus: 'cancelled' })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        failureAction={() => ({ onClick })}
      />,
    );
    fireEvent.click(screen.getByText('Continue'));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('已继续过的失败按错误类别收成一行，展开仍是原卡片（P5-03）', () => {
    const { rerender } = render(
      <AssistantMessage
        message={metaMessage({
          completionStatus: 'failed',
          completionReason: 'transport error: ConnectError',
          failure: { errorKind: 'transport' },
          continuedAt: '2026-11-05T06:05:00.000Z',
        })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.getByTestId('continued-here')).toBeTruthy();
    // 卡片本体默认收起；点开后才是失败卡片。
    expect(screen.queryByTestId('turn-failure')).toBeNull();
    fireEvent.click(screen.getByText('Connection failed here. Continued.'));
    expect(screen.getByTestId('turn-failure')).toBeTruthy();

    rerender(
      <AssistantMessage
        message={metaMessage({
          completionStatus: 'failed',
          completionReason: '401 Unauthorized',
          failure: { errorKind: 'auth' },
          continuedAt: '2026-11-05T06:05:00.000Z',
        })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.getByText('API key rejected here. Continued.')).toBeTruthy();

    rerender(
      <AssistantMessage
        message={metaMessage({
          completionStatus: 'failed',
          completionReason: 'unexpected failure',
          continuedAt: '2026-11-05T06:05:00.000Z',
        })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.getByText('Reply failed here. Continued.')).toBeTruthy();

    rerender(
      <AssistantMessage
        message={metaMessage({
          completionStatus: 'budget_exhausted',
          completionReason: 'maxRounds reached',
          continuedAt: '2026-11-05T06:05:00.000Z',
        })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.getByText('Execution paused here. Continued.')).toBeTruthy();
  });

  it('没有 continuing 标记的失败不收起', () => {
    render(
      <AssistantMessage
        message={metaMessage({ completionStatus: 'failed', completionReason: 'boom' })}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    expect(screen.queryByTestId('continued-here')).toBeNull();
    expect(screen.getByTestId('turn-failure')).toBeTruthy();
  });

  it('T-CMP-04: 流式结束带 [stream error] 前缀但 messageMetadata 已含结构化 failure 时，直接展示真实分类与 traceId 而非 Not classified', () => {
    render(
      <AssistantMessage
        message={{
          ...MESSAGE,
          content: '[stream error] HTTP 413 <html>413 Request Entity Too Large</html>',
          messageMetadata: JSON.stringify({
            completionStatus: 'failed',
            completionReason: 'HTTP 413 Request Entity Too Large',
            traceId: 'trace-413-live',
            failure: {
              kind: 'context_overflow',
              statusCode: 413,
              provider: 'openai_compat',
            },
          }),
        } as ChatMessage}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
      />,
    );
    const card = screen.getByTestId('turn-failure');
    expect(card.getAttribute('data-failure-kind')).toBe('context_overflow');
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    const details = screen.getByTestId('turn-failure-details');
    expect(details.textContent).not.toContain('Not classified');
    expect(details.textContent).toContain('trace-413-live');
  });

  it('T-WEB-05: hideInlineNextSteps 为真时正文整块剥离 [next_steps]，历史消息则保留文本', () => {
    const bodyWithSuggestions =
      '交付物已完成，共 12 页。\n\n[next_steps]\n- 增加演讲逐字稿\n- 导出 PDF 版本\n[/next_steps]';
    const { rerender } = render(
      <AssistantMessage
        message={{ ...MESSAGE, content: bodyWithSuggestions } as ChatMessage}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        hideInlineNextSteps
      />,
    );
    expect(screen.getByText('交付物已完成，共 12 页。')).toBeTruthy();
    expect(screen.queryByText('增加演讲逐字稿')).toBeNull();
    expect(screen.queryByText('导出 PDF 版本')).toBeNull();

    rerender(
      <AssistantMessage
        message={{ ...MESSAGE, content: bodyWithSuggestions } as ChatMessage}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        hideInlineNextSteps={false}
      />,
    );
    expect(screen.getByText('增加演讲逐字稿')).toBeTruthy();
  });

  it('T18-18..19: renders savedMemories notice bar from messageMetadata with summary, Edit deep-link, and Withdraw', async () => {
    const requestMock = vi.fn().mockResolvedValue({ status: 200, data: {} });
    (window as unknown as Record<string, unknown>).steerableHost = {
      localBackend: { request: requestMock },
    };
    const onOpenMemorySettings = vi.fn();
    try {
      const msgWithMemory = {
        ...MESSAGE,
        id: 'msg-mem-1',
        content: 'Got it, I will stick to pnpm in this repository.',
        messageMetadata: JSON.stringify({
          savedMemories: [
            {
              refinementId: 'r_saved_18',
              scope: 'workspace',
              scopeId: '/tmp/proj-alpha',
              summary: 'Always use pnpm in this workspace',
            },
          ],
        }),
      } as ChatMessage;

      render(
        <AssistantMessage
          message={msgWithMemory}
          isStreaming={false}
          agents={[]}
          chatId="chat-18"
          currentAgent={null}
          onOpenMemorySettings={onOpenMemorySettings}
        />,
      );

      expect(screen.getByTestId('assistant-saved-memories')).toBeTruthy();
      expect(screen.getByTestId('memory-notice-summary').textContent).toBe(
        'Always use pnpm in this workspace',
      );

      fireEvent.click(screen.getByTestId('memory-notice-edit'));
      expect(onOpenMemorySettings).toHaveBeenCalledWith({
        scope: 'workspace',
        scopeId: '/tmp/proj-alpha',
      });

      fireEvent.click(screen.getByTestId('memory-notice-withdraw'));
      await screen.findByTestId('memory-notice-withdrawn');
      expect(requestMock).toHaveBeenCalledWith({
        method: 'POST',
        path: '/api/v2/memory/refinements/r_saved_18/withdraw',
        body: {
          chatId: 'chat-18',
          messageId: 'msg-mem-1',
          workspaceId: '/tmp/proj-alpha',
        },
      });
    } finally {
      delete (window as unknown as Record<string, unknown>).steerableHost;
    }
  });

  it('T-UI-R4-02 & T-UI-R4-03: narration 进展文本与 failed / budget_exhausted 卡片并存且不渲染为普通完成样式', () => {
    const onRetry = vi.fn();
    const failedWithNarration = {
      ...MESSAGE,
      id: 'msg-narrate-fail',
      content: 'Scanned 3 files, but no final patch was generated.',
      messageMetadata: JSON.stringify({
        completionStatus: 'failed',
        completionReason: 'no tool calls and no final response',
        traceId: 'trace_narrate_fail',
        failure: { errorKind: 'empty_model_turn', retryCount: 2 },
      }),
    } as ChatMessage;

    const { container, rerender } = render(
      <AssistantMessage
        message={failedWithNarration}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        failureAction={(a) => (a.kind === 'retry' ? { onClick: onRetry } : null)}
      />,
    );
    expect(screen.getByText('Scanned 3 files, but no final patch was generated.')).toBeTruthy();
    expect(container.querySelector('[data-turn-incomplete="true"]')).toBeTruthy();
    expect(screen.getByTestId('turn-failure')).toBeTruthy();
    expect(screen.getByText('The model returned no actionable response')).toBeTruthy();

    const budgetPausedWithNarration = {
      ...MESSAGE,
      id: 'msg-narrate-budget',
      content: 'Completed phase 1 checks before hitting round budget.',
      messageMetadata: JSON.stringify({
        completionStatus: 'budget_exhausted',
        completionReason: 'reached maxRounds=32 runaway guard',
        traceId: 'trace_budget_1',
      }),
    } as ChatMessage;

    rerender(
      <AssistantMessage
        message={budgetPausedWithNarration}
        isStreaming={false}
        agents={[]}
        currentAgent={null}
        failureAction={(a) => (a.kind === 'retry' ? { onClick: onRetry } : null)}
      />,
    );
    expect(
      screen.getByText('Completed phase 1 checks before hitting round budget.'),
    ).toBeTruthy();
    expect(screen.getByTestId('turn-budget-exhausted')).toBeTruthy();
    expect(screen.queryByText('The model returned no actionable response')).toBeNull();
    fireEvent.click(screen.getByText('Continue execution'));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
