import { describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_DECISION_KINDS,
  createApprovalBridge,
  type ApprovalPromptRequest,
} from '../../src/sidecar/reverse-approval.js';

function makeBridge(overrides: {
  hasWindow?: boolean;
  broadcast?: (channel: 'approval:request', payload: ApprovalPromptRequest) => void;
}) {
  const sent: ApprovalPromptRequest[] = [];
  const bridge = createApprovalBridge({
    hasWindow: () => overrides.hasWindow ?? true,
    broadcast:
      overrides.broadcast ??
      ((_channel, payload) => {
        sent.push(payload);
      }),
  });
  return { bridge, sent };
}

describe('createApprovalBridge', () => {
  it('prompts the renderer and resolves with its decision', async () => {
    const { bridge, sent } = makeBridge({});

    const pending = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'rm -rf build' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 2,
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].toolName).toBe('local_exec_shell');
    expect(sent[0].mode).toBe('destructive');
    expect(sent[0].requestId).toBeTruthy();
    expect(bridge.pending()).toEqual(sent);

    const ack = bridge.decide({
      requestId: sent[0].requestId,
      kind: 'allow_for_session',
      reason: 'user clicked',
    });
    expect(ack).toEqual({ ok: true });
    expect(bridge.pending()).toEqual([]);

    await expect(pending).resolves.toEqual({
      kind: 'allow_for_session',
      reason: 'user clicked',
    });
  });

  it('does not prompt when the dangerous-command list will block the command', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      blockedCommand: (toolName, args) =>
        toolName === 'local_exec_shell' && args.command === 'sudo reboot' ? '\\bsudo\\s' : null,
    });
    const decision = await bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'sudo reboot' },
      mode: 'destructive',
      category: 'shell',
      round: 0,
    });
    expect(decision).toEqual({ kind: 'allow_once', reason: '' });
    expect(sent).toEqual([]);
    expect(bridge.pending()).toEqual([]);
  });

  it('fails closed (deny_once) when no renderer window exists', async () => {
    const { bridge, sent } = makeBridge({ hasWindow: false });
    const decision = (await bridge.handler({
      toolName: 'local_write_file',
      arguments: {},
      mode: 'safe_write',
      category: 'local_write_file',
      round: 0,
    })) as { kind: string };
    expect(decision.kind).toBe('deny_once');
    expect(sent).toHaveLength(0);
  });

  it('fails closed on a malformed request (no toolName)', async () => {
    const { bridge } = makeBridge({});
    const decision = (await bridge.handler({})) as { kind: string };
    expect(decision.kind).toBe('deny_once');
  });

  it('an invalid decision kind degrades to deny_once', async () => {
    const { bridge, sent } = makeBridge({});
    const pending = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'ls' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 0,
    });
    const ack = bridge.decide({ requestId: sent[0].requestId, kind: 'allow_forever' });
    expect(ack).toEqual({ ok: true });
    const decision = (await pending) as { kind: string; reason: string };
    expect(decision.kind).toBe('deny_once');
    expect(decision.reason).toContain('invalid');
  });

  it('drops decisions for unknown requestIds (late/stale answers)', async () => {
    const { bridge } = makeBridge({});
    expect(bridge.decide({ requestId: 'nope', kind: 'allow_once' })).toEqual({ ok: false });
  });

  it('serializes concurrent prompts FIFO', async () => {
    const { bridge, sent } = makeBridge({});
    const first = bridge.handler({ toolName: 'a', arguments: {}, mode: 'read', category: 'a', round: 0 });
    const second = bridge.handler({ toolName: 'b', arguments: {}, mode: 'read', category: 'b', round: 0 });
    expect(sent).toHaveLength(2);
    bridge.decide({ requestId: sent[0].requestId, kind: 'allow_once' });
    bridge.decide({ requestId: sent[1].requestId, kind: 'deny_once' });
    await expect(first).resolves.toMatchObject({ kind: 'allow_once' });
    await expect(second).resolves.toMatchObject({ kind: 'deny_once' });
  });

  it('stores an allowed egress grant and ignores other decisions', async () => {
    const granted: Array<{ toolName: string; kind: string; reason: string }> = [];
    const sent: ApprovalPromptRequest[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      recordEgressGrant: (prompt, decision) => {
        granted.push({ toolName: prompt.toolName, kind: decision.kind, reason: decision.reason });
      },
    });
    const allow = bridge.handler({
      toolName: 'network_egress',
      arguments: { host: 'registry.example.org', port: 443 },
      mode: 'other',
      category: 'network_egress',
      round: 0,
      chatId: 'chat-1',
    });
    bridge.decide({ requestId: sent[0]?.requestId, kind: 'allow_once', reason: 'unattended' });
    await allow;
    const deny = bridge.handler({
      toolName: 'network_egress',
      arguments: { host: 'no.example', port: 443 },
      mode: 'other',
      category: 'network_egress',
      round: 0,
      chatId: 'chat-1',
    });
    bridge.decide({ requestId: sent[1]?.requestId, kind: 'deny_once', reason: '' });
    await deny;
    const shell = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'ls' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 0,
      chatId: 'chat-1',
    });
    bridge.decide({ requestId: sent[2]?.requestId, kind: 'allow_once', reason: 'unattended' });
    await shell;
    expect(granted).toEqual([
      { toolName: 'network_egress', kind: 'allow_once', reason: 'unattended' },
    ]);
  });

  it('forwards chatId so the card stays on the chat that asked', () => {
    const { bridge, sent } = makeBridge({});
    void bridge.handler({
      toolName: 'present_files',
      arguments: { files: [] },
      mode: 'other',
      category: 'present_files',
      round: 1,
      chatId: 'chat-a',
    });
    expect(sent[0]?.chatId).toBe('chat-a');
    expect(bridge.pending()[0]?.chatId).toBe('chat-a');
  });

  it('adds the category label and an out-of-project shell flag', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const labeled = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      categoryLabel: (toolName, category) => (category === 'browser' ? `label:${toolName}` : undefined),
      outsideWorkspace: async (input) => input.arguments.cwd === '~/Downloads',
    });
    void labeled.handler({
      toolName: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      mode: 'external',
      category: 'browser',
      round: 0,
    });
    void labeled.handler({
      toolName: 'local_exec_shell',
      arguments: { cwd: '~/Downloads' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 0,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent[0]?.categoryLabel).toBe('label:browser_navigate');
    expect(sent[0]?.outsideWorkspace).toBeUndefined();
    expect(sent[1]?.categoryLabel).toBeUndefined();
    expect(sent[1]?.outsideWorkspace).toBe(true);
    expect(sent[1]?.outsideWorkspaceKind).toBeUndefined();
  });

  it('marks a chat workspace cwd so the card does not mention a project source folder', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const labeled = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      outsideWorkspace: async () => 'workspace',
    });
    void labeled.handler({
      toolName: 'local_exec_shell',
      arguments: { cwd: '~/Downloads' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 0,
      chatId: 'chat-loose',
    });
    await Promise.resolve();
    expect(sent[0]?.outsideWorkspace).toBe(true);
    expect(sent[0]?.outsideWorkspaceKind).toBe('workspace');
  });

  it('forwards sandboxEnforced only when the sidecar sends a boolean', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
    });
    void bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'pwd' },
      mode: 'destructive',
      category: 'local_exec_shell',
      round: 0,
      sandboxEnforced: false,
    });
    void bridge.handler({
      toolName: 'local_write_file',
      arguments: { path: '/tmp/a' },
      mode: 'destructive',
      category: 'local_write_file',
      round: 0,
    });
    await Promise.resolve();
    expect(sent[0]?.sandboxEnforced).toBe(false);
    expect(sent[1]?.sandboxEnforced).toBeUndefined();
  });

  it('auto-allows a sandboxed snippet when every package is already installed', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      precheckSnippetPackages: async () => ({ valid: true, missingPackages: [] }),
    });
    const decision = await bridge.handler({
      toolName: 'local_run_snippet',
      arguments: { language: 'python', code: 'print(1)', pipPackages: ['python-docx'] },
      mode: 'destructive',
      category: 'local_run_snippet',
      sandboxEnforced: true,
      round: 0,
    });
    expect(decision).toEqual({
      kind: 'allow_once',
      reason: 'dependencies already installed in workspace sandbox',
    });
    expect(sent).toEqual([]);
  });

  it('still prompts when the snippet sandbox is off or a package is missing', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      precheckSnippetPackages: async () => ({ valid: true, missingPackages: ['pdfplumber'] }),
    });
    const unsandboxed = bridge.handler({
      toolName: 'local_run_snippet',
      arguments: { language: 'python', code: 'print(1)', pipPackages: ['pdfplumber'] },
      mode: 'destructive',
      category: 'local_run_snippet',
      sandboxEnforced: false,
      round: 0,
    });
    await Promise.resolve();
    expect(sent[0]?.missingPackages).toEqual(['pdfplumber']);
    bridge.decide({ requestId: sent[0]?.requestId, kind: 'deny_once' });
    await unsandboxed;

    const missing = bridge.handler({
      toolName: 'local_run_snippet',
      arguments: { language: 'python', code: 'print(1)', pipPackages: ['pdfplumber'] },
      mode: 'destructive',
      category: 'local_run_snippet',
      sandboxEnforced: true,
      round: 0,
    });
    await Promise.resolve();
    expect(sent[1]?.missingPackages).toEqual(['pdfplumber']);
    expect(sent[1]?.sandboxEnforced).toBe(true);
    bridge.decide({ requestId: sent[1]?.requestId, kind: 'allow_once' });
    await expect(missing).resolves.toMatchObject({ kind: 'allow_once' });
  });

  it('denies a remembered grant for a dangerous command', async () => {
    const { bridge, sent } = makeBridge({});
    const pending = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'rm -rf ./dist' },
      mode: 'destructive',
      category: 'local_exec_shell',
      dangerousReason: 'rm -rf',
      round: 0,
    });
    expect(sent[0]?.dangerousReason).toBe('rm -rf');
    bridge.decide({ requestId: sent[0]?.requestId, kind: 'allow_always' });
    const decision = (await pending) as { kind: string; reason: string };
    expect(decision.kind).toBe('deny_once');
    expect(decision.reason).toContain('dangerous command');
  });

  it('grants a folder once and drains a sibling prompt for the same folder', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const granted: string[] = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      resolveSuggestedDirectoryGrant: () => '/tmp/phase20-review',
      grantChatDirectory: (_chatId, directory) => {
        granted.push(directory);
      },
    });
    const first = bridge.handler({
      toolName: 'local_write_file',
      arguments: { path: '/tmp/phase20-review/a.txt' },
      mode: 'safe_write',
      category: 'local_write_file',
      chatId: 'chat-review',
      round: 0,
    });
    const second = bridge.handler({
      toolName: 'local_run_snippet',
      arguments: { cwd: '/tmp/phase20-review' },
      mode: 'destructive',
      category: 'local_run_snippet',
      chatId: 'chat-review',
      round: 0,
    });
    const third = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { cwd: '/tmp/phase20-review' },
      mode: 'destructive',
      category: 'local_exec_shell',
      chatId: 'chat-review',
      round: 0,
    });
    await Promise.resolve();
    expect(sent.map((item) => item.suggestedDirectoryGrant)).toEqual([
      '/tmp/phase20-review',
      '/tmp/phase20-review',
      '/tmp/phase20-review',
    ]);
    const ack = bridge.decide({
      requestId: sent[0]?.requestId,
      kind: 'allow_for_session',
      grantDirectory: '/tmp/phase20-review',
    });
    expect(ack.ok).toBe(true);
    expect(ack.resolvedIds).toEqual([sent[1]?.requestId, sent[2]?.requestId]);
    await expect(first).resolves.toMatchObject({ kind: 'allow_once' });
    await expect(second).resolves.toEqual({
      kind: 'allow_once',
      reason: 'covered by session folder grant',
    });
    await expect(third).resolves.toEqual({
      kind: 'allow_once',
      reason: 'covered by session folder grant',
    });
    expect(bridge.pending()).toEqual([]);
    expect(granted).toEqual(['/tmp/phase20-review']);
  });

  it('drains a sibling prompt that shares a command prefix', async () => {
    const { bridge, sent } = makeBridge({});
    const first = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'gh pr view 1' },
      mode: 'destructive',
      category: 'local_exec_shell',
      suggestedCommandPrefix: ['gh', 'pr'],
      chatId: 'chat-pr',
      round: 0,
    });
    const second = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'gh pr diff 1' },
      mode: 'destructive',
      category: 'local_exec_shell',
      suggestedCommandPrefix: ['gh', 'pr'],
      chatId: 'chat-pr',
      round: 0,
    });
    bridge.decide({
      requestId: sent[0]?.requestId,
      kind: 'allow_once',
      amendment: { decision: 'allow', commandPrefix: ['gh', 'pr'] },
    });
    await expect(first).resolves.toMatchObject({
      kind: 'allow_once',
      amendment: { decision: 'allow', commandPrefix: ['gh', 'pr'] },
    });
    await expect(second).resolves.toEqual({
      kind: 'allow_once',
      reason: 'covered by command prefix rule',
    });
  });

  it('cancels and broadcasts resolution for pending prompts when a chat turn ends', async () => {
    const sent: ApprovalPromptRequest[] = [];
    const resolvedPayloads: Array<{ requestIds: string[] }> = [];
    const bridge = createApprovalBridge({
      hasWindow: () => true,
      broadcast: (_channel, payload) => {
        sent.push(payload);
      },
      broadcastResolved: (payload) => {
        resolvedPayloads.push(payload);
      },
    });
    const deadTurnPrompt = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'gh pr --version' },
      mode: 'other',
      category: 'local_exec_shell',
      chatId: 'chat-cancelled',
      round: 0,
    });
    const otherChatPrompt = bridge.handler({
      toolName: 'local_exec_shell',
      arguments: { command: 'gh pr list' },
      mode: 'other',
      category: 'local_exec_shell',
      chatId: 'chat-alive',
      round: 0,
    });
    expect(bridge.pending()).toHaveLength(2);

    const cancelledIds = bridge.cancelForChat('chat-cancelled');
    expect(cancelledIds).toEqual([sent[0]!.requestId]);
    expect(resolvedPayloads).toEqual([{ requestIds: [sent[0]!.requestId] }]);
    expect(bridge.pending().map((p) => p.chatId)).toEqual(['chat-alive']);
    await expect(deadTurnPrompt).resolves.toEqual({
      kind: 'deny_once',
      reason: 'turn ended before approval decision',
    });

    bridge.decide({ requestId: sent[1]!.requestId, kind: 'deny_once', reason: 'done' });
    await expect(otherChatPrompt).resolves.toMatchObject({ kind: 'deny_once' });
  });

  it('covers exactly the 7 UI-decidable variants', () => {
    expect(APPROVAL_DECISION_KINDS).toEqual([
      'allow_once',
      'allow_for_session',
      'allow_always',
      'deny_once',
      'deny_for_session',
      'deny_always',
      'abort',
    ]);
  });
});
