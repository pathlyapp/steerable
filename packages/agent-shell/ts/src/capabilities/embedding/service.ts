/**
 * Text Embedding Service (`CapabilityKind = 'embedding'`).
 *
 * Supports OpenAI-compatible `/v1/embeddings`, Google Gemini native
 * `batchEmbedContents`, and local Ollama `/api/embed`.
 */

import type { EmbeddingProtocol, LlmConnection } from '../../storage/llm-settings.js';
import { validateImageEndpointUrl } from '../image-gen/storage.js';
import type {
  EmbeddingAdapterRequest,
  EmbeddingAdapterResponse,
  EmbeddingProtocolAdapter,
  EmbeddingRequest,
  EmbeddingResult,
  EmbeddingTestResult,
  ResolvedEmbeddingProtocol,
} from './types.js';

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;
export const MAX_EMBEDDING_BATCH_SIZE = 64;
export const MAX_EMBEDDING_INPUT_CHARS = 32_768;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseVector(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Embedding response contained an empty or non-array vector');
  }
  const vec: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw new Error('Embedding vector contained a non-finite number');
    }
    vec.push(item);
  }
  return vec;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    throw new Error(`Vector dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function tryParseEndpointUrl(rawUrl?: string): URL | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function resolveEmbeddingProtocol(
  connection: Pick<LlmConnection, 'provider' | 'baseUrl'>,
  _model: string,
  requested?: EmbeddingProtocol,
): ResolvedEmbeddingProtocol {
  if (requested && requested !== 'auto') {
    return requested;
  }
  const parsed = tryParseEndpointUrl(connection.baseUrl);
  const host = parsed?.hostname.toLowerCase() ?? '';
  if (connection.provider === 'google' || host === 'generativelanguage.googleapis.com') {
    return 'gemini-embeddings';
  }
  if (connection.provider === 'ollama' || parsed?.port === '11434') {
    return 'ollama-embeddings';
  }
  return 'openai-embeddings';
}

const openAiEmbeddingsAdapter: EmbeddingProtocolAdapter = {
  protocol: 'openai-embeddings',
  async embed(req: EmbeddingAdapterRequest): Promise<EmbeddingAdapterResponse> {
    const base = validateImageEndpointUrl(req.connection.baseUrl || 'https://api.openai.com/v1');
    const endpoint = base.endsWith('/embeddings')
      ? base
      : base.endsWith('/v1') || /\/v\d+$/.test(base)
        ? `${base}/embeddings`
        : `${base}/v1/embeddings`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers.Authorization = `Bearer ${req.connection.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: req.model,
      input: [...req.inputs],
    };
    if (req.dimensions && req.dimensions > 0) {
      body.dimensions = req.dimensions;
    }

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`OpenAI embeddings API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    if (rows.length !== req.inputs.length) {
      throw new Error(
        `OpenAI embeddings count mismatch (expected ${req.inputs.length}, got ${rows.length})`,
      );
    }
    const sorted = [...rows].sort((a, b) => {
      const ia = isRecord(a) && typeof a.index === 'number' ? a.index : 0;
      const ib = isRecord(b) && typeof b.index === 'number' ? b.index : 0;
      return ia - ib;
    });
    const vectors = sorted.map((row) => parseVector(isRecord(row) ? row.embedding : null));
    const usageObj = isRecord(payload) && isRecord(payload.usage) ? payload.usage : null;
    const usage =
      usageObj && typeof usageObj.prompt_tokens === 'number'
        ? {
            promptTokens: usageObj.prompt_tokens,
            totalTokens:
              typeof usageObj.total_tokens === 'number'
                ? usageObj.total_tokens
                : usageObj.prompt_tokens,
          }
        : undefined;
    return { vectors, ...(usage ? { usage } : {}) };
  },
};

const geminiEmbeddingsAdapter: EmbeddingProtocolAdapter = {
  protocol: 'gemini-embeddings',
  async embed(req: EmbeddingAdapterRequest): Promise<EmbeddingAdapterResponse> {
    const rawBase = validateImageEndpointUrl(
      req.connection.baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
    );
    const modelResource = req.model.startsWith('models/') ? req.model : `models/${req.model}`;
    const endpoint = `${rawBase}/${modelResource}:batchEmbedContents`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers['x-goog-api-key'] = req.connection.apiKey;
    }

    const requests = req.inputs.map((text) => ({
      model: modelResource,
      content: { parts: [{ text }] },
      ...(req.dimensions && req.dimensions > 0
        ? { outputDimensionality: req.dimensions }
        : {}),
    }));

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requests }),
      signal: req.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Gemini embeddings API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const rows = isRecord(payload) && Array.isArray(payload.embeddings) ? payload.embeddings : [];
    if (rows.length !== req.inputs.length) {
      throw new Error(
        `Gemini embeddings count mismatch (expected ${req.inputs.length}, got ${rows.length})`,
      );
    }
    const vectors = rows.map((row) => parseVector(isRecord(row) ? row.values : null));
    return { vectors };
  },
};

const ollamaEmbeddingsAdapter: EmbeddingProtocolAdapter = {
  protocol: 'ollama-embeddings',
  async embed(req: EmbeddingAdapterRequest): Promise<EmbeddingAdapterResponse> {
    const rawBase = validateImageEndpointUrl(req.connection.baseUrl || 'http://127.0.0.1:11434');
    const base = rawBase.replace(/\/v1$/, '');
    const endpoint = base.endsWith('/api/embed') ? base : `${base}/api/embed`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers.Authorization = `Bearer ${req.connection.apiKey}`;
    }

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: req.model,
        input: [...req.inputs],
      }),
      signal: req.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Ollama embeddings API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const rows = isRecord(payload) && Array.isArray(payload.embeddings) ? payload.embeddings : [];
    if (rows.length !== req.inputs.length) {
      throw new Error(
        `Ollama embeddings count mismatch (expected ${req.inputs.length}, got ${rows.length})`,
      );
    }
    const vectors = rows.map((row) => parseVector(row));
    return { vectors };
  },
};

const BUILTIN_EMBEDDING_ADAPTERS: ReadonlyMap<
  ResolvedEmbeddingProtocol,
  EmbeddingProtocolAdapter
> = new Map([
  ['openai-embeddings', openAiEmbeddingsAdapter],
  ['gemini-embeddings', geminiEmbeddingsAdapter],
  ['ollama-embeddings', ollamaEmbeddingsAdapter],
]);

export class EmbeddingService {
  private readonly fetchImpl: typeof fetch;
  private readonly adapters: Map<ResolvedEmbeddingProtocol, EmbeddingProtocolAdapter>;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    adapters?: readonly EmbeddingProtocolAdapter[];
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.adapters = new Map(BUILTIN_EMBEDDING_ADAPTERS);
    for (const adapter of options?.adapters ?? []) {
      this.adapters.set(adapter.protocol, adapter);
    }
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResult> {
    if (request.inputs.length === 0) {
      throw new Error('At least 1 text input is required for embedding');
    }
    if (request.inputs.length > MAX_EMBEDDING_BATCH_SIZE) {
      throw new Error(
        `Embedding batch size exceeds limit (${request.inputs.length} > ${MAX_EMBEDDING_BATCH_SIZE})`,
      );
    }
    const sanitizedInputs = request.inputs.map((text) => {
      const trimmed = text.slice(0, MAX_EMBEDDING_INPUT_CHARS);
      if (!trimmed.trim()) {
        throw new Error('Embedding input strings must be non-empty');
      }
      return trimmed;
    });

    const startedAt = Date.now();
    const protocol = resolveEmbeddingProtocol(
      request.connection,
      request.model,
      request.protocol,
    );
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      throw new Error(`Unsupported embedding protocol: ${protocol}`);
    }

    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error('Embedding request timed out')), timeoutMs);
    const onParentAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const result = await adapter.embed({
        connection: request.connection,
        model: request.model,
        inputs: sanitizedInputs,
        dimensions: request.dimensions,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      const dimensions = result.vectors[0]?.length ?? 0;
      return {
        ok: true,
        vectors: result.vectors,
        dimensions,
        model: request.model,
        connectionId: request.connection.id,
        protocol,
        durationMs: Date.now() - startedAt,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  async testConnection(options: {
    connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
    model: string;
    protocol?: EmbeddingProtocol;
    dimensions?: number;
    timeoutMs?: number;
  }): Promise<EmbeddingTestResult> {
    const startedAt = Date.now();
    const protocol = resolveEmbeddingProtocol(
      options.connection,
      options.model,
      options.protocol,
    );
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      return {
        ok: false,
        protocol,
        durationMs: Date.now() - startedAt,
        error: `Unsupported embedding protocol: ${protocol}`,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Embedding test timed out')),
      options.timeoutMs ?? 20_000,
    );
    try {
      const res = await adapter.embed({
        connection: options.connection,
        model: options.model,
        inputs: ['steerable capability health check'],
        dimensions: options.dimensions,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        protocol,
        durationMs: Date.now() - startedAt,
        dimensions: res.vectors[0]?.length ?? 0,
      };
    } catch (err) {
      return {
        ok: false,
        protocol,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const defaultEmbeddingService = new EmbeddingService();
