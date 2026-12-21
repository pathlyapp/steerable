import type {
  LlmConnection,
  TtsOutputFormat,
  TtsProtocol,
} from '../../storage/llm-settings.js';

export type ResolvedTtsProtocol = Exclude<TtsProtocol, 'auto'>;

export interface TtsSynthesizeRequest {
  readonly connection: LlmConnection;
  readonly model: string;
  readonly protocol?: TtsProtocol;
  readonly text: string;
  readonly voice?: string;
  readonly outputFormat?: TtsOutputFormat;
  readonly speed?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface TtsSynthesizeResult {
  readonly ok: true;
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly format: TtsOutputFormat;
  readonly voice: string;
  readonly model: string;
  readonly connectionId: string;
  readonly protocol: ResolvedTtsProtocol;
  readonly durationMs: number;
}

export interface TtsTestResult {
  readonly ok: boolean;
  readonly protocol: ResolvedTtsProtocol;
  readonly durationMs: number;
  readonly sizeBytes?: number;
  readonly mimeType?: string;
  readonly error?: string;
}

export interface TtsProtocolAdapterRequest {
  readonly connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
  readonly model: string;
  readonly text: string;
  readonly voice: string;
  readonly outputFormat: TtsOutputFormat;
  readonly speed?: number;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

export interface TtsProtocolAdapterResponse {
  readonly bytes: Buffer;
  readonly mimeType: string;
}

export interface TtsProtocolAdapter {
  readonly protocol: ResolvedTtsProtocol;
  synthesize(request: TtsProtocolAdapterRequest): Promise<TtsProtocolAdapterResponse>;
}
