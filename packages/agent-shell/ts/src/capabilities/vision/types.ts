import type { LlmConnection, VisionProtocol } from '../../storage/llm-settings.js';

export type ResolvedVisionProtocol = Exclude<VisionProtocol, 'auto'>;

export interface VisionImageInput {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly label?: string;
}

export interface VisionInspectionIssue {
  readonly severity: 'blocking' | 'warning';
  readonly code: string;
  readonly message: string;
  readonly location?: string;
}

export interface VisionInspectRequest {
  readonly connection: LlmConnection;
  readonly model: string;
  readonly protocol?: VisionProtocol;
  readonly images: readonly VisionImageInput[];
  readonly prompt?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface VisionInspectionResult {
  readonly ok: true;
  readonly status: 'verified' | 'warnings' | 'failed';
  readonly summary: string;
  readonly issues: readonly VisionInspectionIssue[];
  readonly rawText: string;
  readonly model: string;
  readonly connectionId: string;
  readonly protocol: ResolvedVisionProtocol;
  readonly durationMs: number;
}

export interface VisionTestResult {
  readonly ok: boolean;
  readonly protocol: ResolvedVisionProtocol;
  readonly durationMs: number;
  readonly summary?: string;
  readonly error?: string;
}

export interface VisionProtocolAdapterRequest {
  readonly connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
  readonly model: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly images: readonly VisionImageInput[];
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

export interface VisionProtocolAdapter {
  readonly protocol: ResolvedVisionProtocol;
  inspect(request: VisionProtocolAdapterRequest): Promise<string>;
}
