/**
 * 失败卡片：主提示按错误类别选择、不出现英文异常名；技术原因与追踪编号
 * 只在「详情」里；按钮由调用方决定能不能用。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnFailureCard, buildDiagnostics } from './TurnFailureCard';
import { failurePresentation, readFailureDetail } from './turn-failure';

afterEach(cleanup);

const TRANSPORT = {
  kind: 'transport' as const,
  proxy: 'http://127.0.0.1:7890',
  attempts: 5,
};

const RAW =
  'openai_compat: transport error: ConnectError <- EndOfStream <- SSLEOFError: [SSL: UNEXPECTED_EOF_WHILE_READING]';

describe('失败卡片的提示', () => {
  it('网络失败给出可执行的下一步，并把已完成的步数写进说明', () => {
    const p = failurePresentation(TRANSPORT, { completedSteps: 8 });
    expect(p.title).toBe("Can't reach the model service right now");
    expect(p.body).toContain('8');
    expect(p.primary).toEqual({ kind: 'retry' });
    expect(p.secondary).toEqual([{ kind: 'network-diagnostics' }]);
  });

  it('没有已完成步骤时不提「已完成的 0 步」', () => {
    expect(failurePresentation(TRANSPORT, { completedSteps: 0 }).body).not.toContain('0');
  });

  it('认证失败的主按钮是打开模型设置，继续降为次按钮', () => {
    const p = failurePresentation({ kind: 'auth' });
    expect(p.primary).toEqual({ kind: 'open-model-settings' });
    expect(p.secondary).toEqual([{ kind: 'retry' }]);
  });

  it('对话过长的主按钮是一键压缩并继续，新建对话与继续作为次按钮（Phase 10 R3）', () => {
    const p = failurePresentation({ kind: 'context_overflow' });
    expect(p.primary).toEqual({ kind: 'compact-and-retry' });
    expect(p.secondary).toEqual([{ kind: 'new-chat' }, { kind: 'retry' }]);
  });

  it('系统授权失败不提供继续/重试按钮，并明确说明历史会话与导出仍可访问（Phase 10 R8）', () => {
    const p = failurePresentation({ kind: 'license' });
    expect(p.classified).toBe(true);
    expect(p.primary).toEqual({ kind: 'open-license-settings' });
    expect(p.secondary).toEqual([]);
    expect(p.body).toContain('exports remain fully accessible');
  });

  it('没有类别时退回通用文案并标记为未分类', () => {
    const p = failurePresentation(undefined);
    expect(p.title).toBe('Reply failed');
    expect(p.classified).toBe(false);
  });

  it('重试次数写进说明，次数为 1 时不写', () => {
    expect(failurePresentation({ kind: 'transport', attempts: 5 }).body).toContain('4');
    expect(failurePresentation({ kind: 'transport', attempts: 1 }).body).not.toContain('Retried');
  });

  it('canContinue 为 false 时不再引导点击不存在的 Continue 按钮', () => {
    expect(
      failurePresentation({ kind: 'auth' }, { canContinue: false }).body,
    ).toBe('Check the API key in settings.');
    expect(
      failurePresentation(TRANSPORT, { completedSteps: 8, canContinue: false }).body,
    ).not.toContain('Continue');
    expect(
      failurePresentation({ kind: 'invalid_request' }, { canContinue: false }).body,
    ).toBe('Open Details to view or copy diagnostic info.');
    expect(
      failurePresentation(undefined, { canContinue: false }).body,
    ).toBe('Open Details to view or copy diagnostic info.');
  });
});

describe('失败卡片', () => {
  it('主提示里没有英文异常名', () => {
    render(<TurnFailureCard detail={TRANSPORT} reason={RAW} completedSteps={8} />);
    const card = screen.getByTestId('turn-failure');
    expect(card.textContent).not.toContain('SSLEOFError');
    expect(card.textContent).not.toContain('ConnectError');
    expect(card.textContent).not.toContain('7890');
  });

  it('详情里能看到具体原因、连接方式和追踪编号', () => {
    render(
      <TurnFailureCard detail={TRANSPORT} reason={RAW} traceId="trace_0d5e" />,
    );
    expect(screen.queryByTestId('turn-failure-details')).toBeNull();

    fireEvent.click(screen.getByText('Details'));

    const details = screen.getByTestId('turn-failure-details');
    expect(details.textContent).toContain('SSLEOFError');
    expect(details.textContent).toContain('127.0.0.1:7890');
    expect(details.textContent).toContain('trace_0d5e');
    expect(details.textContent).toContain('5 attempts');
  });

  it('未分类的失败在详情里显示原始原因', () => {
    render(<TurnFailureCard reason="some weird failure" traceId="t1" />);
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByTestId('turn-failure-details').textContent).toContain(
      'some weird failure',
    );
  });

  it('只画调用方能执行的动作', () => {
    render(
      <TurnFailureCard
        detail={TRANSPORT}
        reason={RAW}
        action={(a) => (a.kind === 'retry' ? { onClick: () => {} } : null)}
      />,
    );
    expect(screen.getByText('Continue')).toBeTruthy();
    expect(screen.queryByText('Network diagnostics')).toBeNull();
  });

  it('不可用的动作显示为禁用并带原因', () => {
    render(
      <TurnFailureCard
        detail={TRANSPORT}
        reason={RAW}
        action={() => ({ onClick: () => {}, disabled: true, hint: 'busy' })}
      />,
    );
    const retry = screen.getByText('Continue') as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute('title')).toBe('busy');
  });

  it('一个动作都不可用时卡片仍然可读，不提示点击 Continue，详情照常可展开', () => {
    const { rerender } = render(<TurnFailureCard detail={TRANSPORT} reason={RAW} />);
    expect(screen.getByText("Can't reach the model service right now")).toBeTruthy();
    expect(screen.getByTestId('turn-failure').textContent).not.toContain('select Continue');
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByTestId('turn-failure-details')).toBeTruthy();

    rerender(<TurnFailureCard detail={{ kind: 'auth' }} reason="401" />);
    expect(screen.getByText('Check the API key in settings.')).toBeTruthy();
    expect(screen.getByTestId('turn-failure').textContent).not.toContain('select Continue');
  });
});

describe('复制诊断信息', () => {
  it('内容有类别、原因、连接方式与追踪编号', () => {
    const text = buildDiagnostics({
      detail: TRANSPORT,
      reason: RAW,
      traceId: 'trace_0d5e',
    });
    expect(text).toContain('Network');
    expect(text).toContain('SSLEOFError');
    expect(text).toContain('127.0.0.1:7890');
    expect(text).toContain('trace_0d5e');
  });

  it('复制后按钮显示已复制', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    // jsdom 的 navigator 上 clipboard 只有 getter，必须用 defineProperty 覆盖。
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    render(<TurnFailureCard detail={TRANSPORT} reason={RAW} traceId="t1" />);
    fireEvent.click(screen.getByText('Details'));
    fireEvent.click(screen.getByText('Copy diagnostic info'));
    expect(writeText).toHaveBeenCalledOnce();
    expect(await screen.findByText('Copied')).toBeTruthy();
    for (const [text] of writeText.mock.calls) {
      expect(text).not.toContain('sk-');
    }
  });
});

describe('readFailureDetail', () => {
  it('读出后端写入的类别与细节', () => {
    expect(readFailureDetail({ errorKind: 'transport', proxy: 'http://p:1', attempts: 3 })).toEqual({
      kind: 'transport',
      proxy: 'http://p:1',
      attempts: 3,
    });
  });

  it('没有类别时返回 undefined，旧记录按未分类处理', () => {
    expect(readFailureDetail({ proxy: 'http://p:1' })).toBeUndefined();
    expect(readFailureDetail(null)).toBeUndefined();
    expect(readFailureDetail('transport')).toBeUndefined();
  });

  it('未知类别不猜测', () => {
    expect(readFailureDetail({ errorKind: 'brand-new-kind' })).toBeUndefined();
  });

  it('类型不对的字段被丢弃而不是透传', () => {
    expect(readFailureDetail({ errorKind: 'transport', attempts: '3', proxy: 42 })).toEqual({
      kind: 'transport',
    });
  });

  it('T-UI-R4-01 & T-UI-R5-01..03: 空回合诊断抽屉展示分类、模型、回合、重试次数与证据布尔值，支持键盘 Esc 关闭并还原焦点', async () => {
    const emptyDetail = readFailureDetail({
      errorKind: 'empty_model_turn',
      provider: 'anthropic',
      model: 'claude-sonnet',
      round: 2,
      originalRound: 1,
      retryCount: 2,
      finishReason: 'stop',
      evidence: {
        responseReceived: true,
        finalTextPresent: false,
        reasoningPresent: true,
        rawToolCallsPresent: false,
        normalizedToolCallsPresent: false,
        finishReason: 'stop',
      },
    });
    expect(emptyDetail?.kind).toBe('empty_model_turn');

    render(
      <TurnFailureCard
        detail={emptyDetail}
        reason="no tool calls and no final response"
        traceId="trace_p26_ui"
        action={(a) =>
          a.kind === 'retry'
            ? { onClick: () => {}, disabled: true, busy: true, hint: 'retrying' }
            : null
        }
      />,
    );

    const card = screen.getByTestId('turn-failure');
    expect(card.getAttribute('role')).toBe('status');
    expect(screen.getByText('The model returned no actionable response')).toBeTruthy();

    const retryBtn = screen.getByText('Continue') as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(true);
    expect(retryBtn.getAttribute('aria-busy')).toBe('true');

    const trigger = screen.getByText('Details') as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByTestId('turn-failure-details');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('Empty model turn');
    expect(dialog.textContent).toContain('anthropic / claude-sonnet');
    expect(dialog.textContent).toContain('1');
    expect(dialog.textContent).toContain('2');
    expect(dialog.textContent).toContain('trace_p26_ui');
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });
    await Promise.resolve();
    expect(screen.queryByTestId('turn-failure-details')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('工具调用标准化丢失显示专门诊断说明，认证/网络/工具错误使用 role=alert', () => {
    const normDetail = readFailureDetail({
      errorKind: 'provider_tool_call_normalization',
      evidence: {
        rawToolCallsPresent: true,
        normalizedToolCallsPresent: false,
      },
    });
    const { rerender } = render(
      <TurnFailureCard
        detail={normDetail}
        reason="provider emitted raw tool call that normalized to empty"
      />,
    );
    expect(screen.getByTestId('turn-failure').getAttribute('role')).toBe('status');
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByTestId('turn-failure-details').textContent).toContain(
      'Raw received, dropped during normalization',
    );

    rerender(<TurnFailureCard detail={{ kind: 'auth' }} reason="401" />);
    expect(screen.getByTestId('turn-failure').getAttribute('role')).toBe('alert');
  });
});
