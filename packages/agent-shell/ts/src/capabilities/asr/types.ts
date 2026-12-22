import type { AsrProtocol, LlmConnection } from '../../storage/llm-settings.js';

export type ResolvedAsrProtocol = Exclude<AsrProtocol, 'auto'>;

export interface AsrSegment {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly text: string;
}

export interface AsrAudioInput {
  readonly bytes: Buffer;
  readonly fileName: string;
  readonly mimeType: string;
}

export interface AsrTranscribeRequest {
  readonly connection: LlmConnection;
  readonly model: string;
  readonly protocol?: AsrProtocol;
  readonly audio: AsrAudioInput;
  readonly language?: string;
  readonly prompt?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AsrTranscribeResult {
  readonly ok: true;
  readonly text: string;
  readonly language?: string;
  readonly durationSeconds?: number;
  readonly segments?: readonly AsrSegment[];
  readonly model: string;
  readonly connectionId: string;
  readonly protocol: ResolvedAsrProtocol;
  readonly durationMs: number;
}

export interface AsrTestResult {
  readonly ok: boolean;
  readonly protocol: ResolvedAsrProtocol;
  readonly durationMs: number;
  readonly text?: string;
  readonly error?: string;
}

export interface AsrProtocolAdapterRequest {
  readonly connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
  readonly model: string;
  readonly audio: AsrAudioInput;
  readonly language?: string;
  readonly prompt?: string;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

export interface AsrProtocolAdapterResponse {
  readonly text: string;
  readonly language?: string;
  readonly durationSeconds?: number;
  readonly segments?: readonly AsrSegment[];
}

export interface AsrProtocolAdapter {
  readonly protocol: ResolvedAsrProtocol;
  transcribe(request: AsrProtocolAdapterRequest): Promise<AsrProtocolAdapterResponse>;
}
