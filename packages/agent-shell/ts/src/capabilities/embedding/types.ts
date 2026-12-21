import type { EmbeddingProtocol, LlmConnection } from '../../storage/llm-settings.js';

export type ResolvedEmbeddingProtocol = Exclude<EmbeddingProtocol, 'auto'>;

export interface EmbeddingRequest {
  readonly connection: LlmConnection;
  readonly model: string;
  readonly protocol?: EmbeddingProtocol;
  readonly inputs: readonly string[];
  readonly dimensions?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface EmbeddingUsage {
  readonly promptTokens: number;
  readonly totalTokens: number;
}

export interface EmbeddingResult {
  readonly ok: true;
  readonly vectors: readonly (readonly number[])[];
  readonly dimensions: number;
  readonly model: string;
  readonly connectionId: string;
  readonly protocol: ResolvedEmbeddingProtocol;
  readonly durationMs: number;
  readonly usage?: EmbeddingUsage;
}

export interface EmbeddingTestResult {
  readonly ok: boolean;
  readonly protocol: ResolvedEmbeddingProtocol;
  readonly durationMs: number;
  readonly dimensions?: number;
  readonly error?: string;
}

export interface EmbeddingAdapterRequest {
  readonly connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
  readonly model: string;
  readonly inputs: readonly string[];
  readonly dimensions?: number;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

export interface EmbeddingAdapterResponse {
  readonly vectors: readonly (readonly number[])[];
  readonly usage?: EmbeddingUsage;
}

export interface EmbeddingProtocolAdapter {
  readonly protocol: ResolvedEmbeddingProtocol;
  embed(request: EmbeddingAdapterRequest): Promise<EmbeddingAdapterResponse>;
}
