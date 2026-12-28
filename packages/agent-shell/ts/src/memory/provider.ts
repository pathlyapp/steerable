/**
 * Pluggable External MemoryProvider interface, single-provider registry,
 * trivial-prompt prefetch gate, mandatory egress scrubbing, and StuckCallGate
 * circuit-breaker isolation (Phase 32 R6).
 */
import { scrubEgressText } from './egress-scrubber.js';
import { StuckCallGate, type StuckCallGateOptions } from './stuck-call-gate.js';

export interface MemorySessionRef {
  readonly chatId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly tenantId: string;
}

export interface ScrubbedTurnPayload {
  readonly session: MemorySessionRef;
  readonly userText: string;
  readonly assistantText: string;
}

export interface ScrubbedMessage {
  readonly role: string;
  readonly content: string;
}

export interface ExternalMemoryProvider {
  readonly id: string;
  readonly displayName: string;
  initialize(): Promise<void>;
  systemPromptBlock?(): string | null;
  prefetch(query: string, session: MemorySessionRef): Promise<string | null>;
  syncTurn(turn: ScrubbedTurnPayload): Promise<void>;
  onPreCompress?(messages: ReadonlyArray<ScrubbedMessage>, session: MemorySessionRef): Promise<void>;
  onSessionEnd?(session: MemorySessionRef): Promise<void>;
  shutdown(): Promise<void>;
}

const TRIVIAL_PROMPT_RE =
  /^(?:ok|okay|k|yes|yep|yeah|no|nope|sure|thanks|thank\s+you|thx|ty|continue|go\s+on|next|done|got\s+it|lgtm|好的|好|行|嗯|收到|继续|谢谢|感谢|明白|知道了|可以|没问题)[!！.。?？~]*$/i;

/**
 * Returns true for empty inputs, slash commands, or short phatic/acknowledgement
 * messages where external memory prefetch adds latency without semantic value.
 */
export function isTrivialPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return true;
  if (trimmed.length <= 24 && TRIVIAL_PROMPT_RE.test(trimmed)) return true;
  return false;
}

export class ExternalMemoryProviderLimitError extends Error {
  readonly code = 'EXTERNAL_MEMORY_PROVIDER_LIMIT_EXCEEDED';
  constructor(activeId: string, incomingId: string) {
    super(
      `Only one external MemoryProvider may be active at a time (active: "${activeId}", rejected: "${incomingId}").`,
    );
    this.name = 'ExternalMemoryProviderLimitError';
  }
}

export class MemoryProviderRegistry {
  private active: ExternalMemoryProvider | null = null;
  readonly gate: StuckCallGate;
  private vaultSecretSupplier: () => ReadonlyArray<string>;

  constructor(options: {
    readonly gateOptions?: StuckCallGateOptions;
    readonly getVaultSecrets?: () => ReadonlyArray<string>;
  } = {}) {
    this.gate = new StuckCallGate(options.gateOptions);
    this.vaultSecretSupplier = options.getVaultSecrets ?? (() => []);
  }

  getActiveProvider(): ExternalMemoryProvider | null {
    return this.active;
  }

  async registerExternal(provider: ExternalMemoryProvider): Promise<void> {
    if (this.active && this.active.id !== provider.id) {
      throw new ExternalMemoryProviderLimitError(this.active.id, provider.id);
    }
    await provider.initialize();
    this.active = provider;
  }

  async unregisterExternal(): Promise<void> {
    if (!this.active) return;
    const prev = this.active;
    this.active = null;
    await prev.shutdown();
  }

  /**
   * Prefetch external memory context with trivial-prompt gating, mandatory
   * egress scrubbing, and StuckCallGate fail-open protection.
   */
  async prefetch(query: string, session: MemorySessionRef): Promise<string | null> {
    if (!this.active || isTrivialPrompt(query)) return null;
    const scrubbedQuery = scrubEgressText(query, {
      vaultSecrets: this.vaultSecretSupplier(),
    });
    const provider = this.active;
    const res = await this.gate.run(() => provider.prefetch(scrubbedQuery, session));
    return res.ok ? res.value : null;
  }

  async syncTurn(turn: ScrubbedTurnPayload): Promise<boolean> {
    if (!this.active) return false;
    const vaultSecrets = this.vaultSecretSupplier();
    const scrubbedTurn: ScrubbedTurnPayload = {
      session: turn.session,
      userText: scrubEgressText(turn.userText, { vaultSecrets }),
      assistantText: scrubEgressText(turn.assistantText, { vaultSecrets }),
    };
    const provider = this.active;
    const res = await this.gate.run(() => provider.syncTurn(scrubbedTurn));
    return res.ok;
  }

  async onPreCompress(
    messages: ReadonlyArray<ScrubbedMessage>,
    session: MemorySessionRef,
  ): Promise<boolean> {
    if (!this.active?.onPreCompress) return false;
    const vaultSecrets = this.vaultSecretSupplier();
    const scrubbed = messages.map((m) => ({
      role: m.role,
      content: scrubEgressText(m.content, { vaultSecrets }),
    }));
    const fn = this.active.onPreCompress.bind(this.active);
    const res = await this.gate.run(() => fn(scrubbed, session));
    return res.ok;
  }
}
