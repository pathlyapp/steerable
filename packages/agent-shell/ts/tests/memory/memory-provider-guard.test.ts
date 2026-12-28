import { describe, expect, it, vi } from 'vitest';

import { scrubEgressText } from '../../src/memory/egress-scrubber.js';
import {
  ExternalMemoryProviderLimitError,
  isTrivialPrompt,
  MemoryProviderRegistry,
  type ExternalMemoryProvider,
  type MemorySessionRef,
} from '../../src/memory/provider.js';
import { StuckCallGate } from '../../src/memory/stuck-call-gate.js';

const SESSION: MemorySessionRef = {
  chatId: 'chat-1',
  workspaceId: 'ws-1',
  userId: 'alice',
  tenantId: 't1',
};

function makeProvider(
  id: string,
  overrides: Partial<ExternalMemoryProvider> = {},
): ExternalMemoryProvider {
  return {
    id,
    displayName: id,
    initialize: vi.fn(async () => {}),
    prefetch: vi.fn(async () => `recall from ${id}`),
    syncTurn: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('Phase 32 R6: External MemoryProvider Registry, Trivial Gate, Egress Scrubbing & StuckCallGate', () => {
  it('T-R6-01: allows at most one active external MemoryProvider', async () => {
    const registry = new MemoryProviderRegistry();
    const p1 = makeProvider('honcho');
    const p2 = makeProvider('mem0');

    await registry.registerExternal(p1);
    expect(registry.getActiveProvider()?.id).toBe('honcho');

    await expect(registry.registerExternal(p2)).rejects.toThrow(
      ExternalMemoryProviderLimitError,
    );

    await registry.unregisterExternal();
    await registry.registerExternal(p2);
    expect(registry.getActiveProvider()?.id).toBe('mem0');
  });

  it('T-R6-02: isTrivialPrompt skips prefetch for empty, slash commands, and short phatic replies', async () => {
    for (const trivial of ['', '   ', '/compact', '/help', 'ok', 'OK!', 'yes', '好的', '继续', '谢谢！']) {
      expect(isTrivialPrompt(trivial)).toBe(true);
    }
    for (const real of ['How does compaction work?', '帮我排查 Postgres 连接池超时', 'ok, now refactor store.ts']) {
      expect(isTrivialPrompt(real)).toBe(false);
    }

    const prefetchSpy = vi.fn(async () => 'memory');
    const registry = new MemoryProviderRegistry();
    await registry.registerExternal(makeProvider('p1', { prefetch: prefetchSpy }));

    expect(await registry.prefetch('好的', SESSION)).toBeNull();
    expect(await registry.prefetch('/compact', SESSION)).toBeNull();
    expect(prefetchSpy).not.toHaveBeenCalled();

    expect(await registry.prefetch('Check postgres pool config', SESSION)).toBe('memory');
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
  });

  it('T-R6-03: egress scrubber strips API keys, private keys, Vault secrets, and sensitive URL query params without mutating local input', async () => {
    const vaultSecret = 'SUPER_SECRET_VAULT_VALUE_999';
    const raw = [
      'Use key sk-abcdefghijklmnopqrstuvwxyz123456',
      'Signed URL: https://s3.example.com/file.tar?X-Amz-Signature=deadbeef123&api_key=mysecret&page=2',
      `Vault token: ${vaultSecret}`,
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const scrubbed = scrubEgressText(raw, { vaultSecrets: [vaultSecret] });
    expect(scrubbed).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    expect(scrubbed).not.toContain('deadbeef123');
    expect(scrubbed).not.toContain('mysecret');
    expect(scrubbed).not.toContain(vaultSecret);
    expect(scrubbed).not.toContain('MIIEowIBAAKCAQEA');
    // Non-sensitive query param is preserved
    expect(scrubbed).toContain('page=2');

    // End-to-end verification through MemoryProviderRegistry.syncTurn
    const seen: string[] = [];
    const registry = new MemoryProviderRegistry({
      getVaultSecrets: () => [vaultSecret],
    });
    await registry.registerExternal(
      makeProvider('ext', {
        syncTurn: async (turn) => {
          seen.push(turn.userText, turn.assistantText);
        },
      }),
    );

    const localTurn = {
      session: SESSION,
      userText: `Fetch https://api.example.com/v1?token=secret_tok_123&q=hello`,
      assistantText: `Using ${vaultSecret}`,
    };
    await registry.syncTurn(localTurn);
    expect(seen[0]).not.toContain('secret_tok_123');
    expect(seen[1]).not.toContain(vaultSecret);
    // Original local payload remains untouched
    expect(localTurn.userText).toContain('secret_tok_123');
    expect(localTurn.assistantText).toContain(vaultSecret);
  });

  it('T-R6-04: StuckCallGate fails open on stall, trips after 4 stalls, probes after 60s, and enforces maxInFlight=16', async () => {
    let fakeNow = 100_000;
    const gate = new StuckCallGate({
      stallTimeoutMs: 15,
      tripThreshold: 4,
      probeIntervalMs: 60_000,
      maxInFlight: 16,
      nowMs: () => fakeNow,
    });

    const resolvers: Array<() => void> = [];
    const hanging = () =>
      new Promise<string>((resolve) => {
        resolvers.push(() => resolve('late'));
      });

    // 4 consecutive stalls trip the circuit open
    for (let i = 0; i < 4; i += 1) {
      const r = await gate.run(hanging);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe('stalled');
    }
    expect(gate.state).toBe('open');
    expect(gate.consecutiveStalls).toBe(4);

    // Immediate call is rejected by open circuit without invoking fn
    const blockedSpy = vi.fn(async () => 'should not run');
    const blocked = await gate.run(blockedSpy);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe('circuit_open');
    expect(blockedSpy).not.toHaveBeenCalled();

    // Advance 60s -> single probe succeeds and closes the circuit
    fakeNow += 60_001;
    const recovered = await gate.run(async () => 'healthy');
    expect(recovered).toEqual({ ok: true, value: 'healthy' });
    expect(gate.state).toBe('closed');
    expect(gate.consecutiveStalls).toBe(0);

    // Release earlier hanging promises so inFlight returns to 0
    for (const r of resolvers) r();
    await new Promise((r) => setTimeout(r, 10));
    expect(gate.inFlight).toBe(0);

    // Verify maxInFlight=16 hard cap
    const capResolvers: Array<() => void> = [];
    const capGate = new StuckCallGate({
      stallTimeoutMs: 5_000,
      maxInFlight: 16,
    });
    const pending = Array.from({ length: 16 }, () =>
      capGate.run(
        () =>
          new Promise<void>((resolve) => {
            capResolvers.push(resolve);
          }),
      ),
    );
    const overflow = await capGate.run(async () => '17th');
    expect(overflow).toEqual({ ok: false, reason: 'max_in_flight' });

    for (const r of capResolvers) r();
    await Promise.all(pending);
  });
});
