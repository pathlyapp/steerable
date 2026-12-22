/**
 * Speech Synthesis Service (`CapabilityKind = 'tts'`).
 *
 * Supports OpenAI-compatible `/v1/audio/speech` endpoints (OpenAI TTS,
 * DashScope / Bailian OpenAI-compatible speech, Azure/vLLM audio endpoints),
 * enforcing output byte bounds and safe output path sandboxing.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LlmConnection,
  TtsOutputFormat,
  TtsProtocol,
} from '../../storage/llm-settings.js';
import {
  readBoundedResponseBytes,
  validateImageEndpointUrl,
} from '../image-gen/storage.js';
import type {
  ResolvedTtsProtocol,
  TtsProtocolAdapter,
  TtsProtocolAdapterRequest,
  TtsProtocolAdapterResponse,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsTestResult,
} from './types.js';

export const DEFAULT_TTS_TIMEOUT_MS = 60_000;
export const MAX_TTS_INPUT_CHARS = 4_096;
export const MAX_TTS_OUTPUT_BYTES = 50 * 1024 * 1024;

const TTS_MIME_BY_FORMAT: Readonly<Record<TtsOutputFormat, string>> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/opus',
  aac: 'audio/aac',
};

export function ttsMimeTypeForFormat(format: TtsOutputFormat): string {
  return TTS_MIME_BY_FORMAT[format] ?? 'audio/mpeg';
}

export function resolveTtsProtocol(
  _connection: Pick<LlmConnection, 'provider' | 'baseUrl'>,
  _model: string,
  requested?: TtsProtocol,
): ResolvedTtsProtocol {
  if (requested && requested !== 'auto') {
    return requested;
  }
  return 'openai-audio-speech';
}

export function resolveSafeAudioOutputPath(options: {
  outputRoot: string;
  requestedPath?: string;
  format: TtsOutputFormat;
}): string {
  const root = path.resolve(options.outputRoot);
  if (options.requestedPath && options.requestedPath.trim()) {
    const raw = options.requestedPath.trim();
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      throw new Error(
        `TTS outputPath "${raw}" escapes allowed output directory "${root}"`,
      );
    }
    return path.extname(candidate) ? candidate : `${candidate}.${options.format}`;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const slug = randomBytes(4).toString('hex');
  return path.join(root, `speech-${stamp}-${slug}.${options.format}`);
}

const openAiSpeechAdapter: TtsProtocolAdapter = {
  protocol: 'openai-audio-speech',
  async synthesize(req: TtsProtocolAdapterRequest): Promise<TtsProtocolAdapterResponse> {
    const base = validateImageEndpointUrl(req.connection.baseUrl || 'https://api.openai.com/v1');
    const endpoint = base.endsWith('/audio/speech')
      ? base
      : base.endsWith('/v1') || /\/v\d+$/.test(base)
        ? `${base}/audio/speech`
        : `${base}/v1/audio/speech`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers.Authorization = `Bearer ${req.connection.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: req.model,
      input: req.text,
      voice: req.voice,
      response_format: req.outputFormat,
    };
    if (req.speed !== undefined && Number.isFinite(req.speed) && req.speed > 0) {
      body.speed = req.speed;
    }

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`OpenAI TTS API HTTP ${response.status}: ${errText.slice(0, 240)}`);
    }

    const bytes = await readBoundedResponseBytes(response, MAX_TTS_OUTPUT_BYTES);
    if (bytes.byteLength === 0) {
      throw new Error('OpenAI TTS API returned empty audio payload');
    }
    const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim();
    const mimeType =
      headerMime && headerMime.startsWith('audio/')
        ? headerMime
        : ttsMimeTypeForFormat(req.outputFormat);
    return { bytes, mimeType };
  },
};

const BUILTIN_TTS_ADAPTERS: ReadonlyMap<ResolvedTtsProtocol, TtsProtocolAdapter> = new Map([
  ['openai-audio-speech', openAiSpeechAdapter],
]);

export class TtsService {
  private readonly fetchImpl: typeof fetch;
  private readonly adapters: Map<ResolvedTtsProtocol, TtsProtocolAdapter>;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    adapters?: readonly TtsProtocolAdapter[];
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.adapters = new Map(BUILTIN_TTS_ADAPTERS);
    for (const adapter of options?.adapters ?? []) {
      this.adapters.set(adapter.protocol, adapter);
    }
  }

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
    const text = request.text.trim();
    if (!text) {
      throw new Error('Non-empty text is required for TTS synthesis');
    }
    if (text.length > MAX_TTS_INPUT_CHARS) {
      throw new Error(
        `TTS input text exceeds ${MAX_TTS_INPUT_CHARS} character limit (${text.length} chars)`,
      );
    }
    const startedAt = Date.now();
    const protocol = resolveTtsProtocol(
      request.connection,
      request.model,
      request.protocol,
    );
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      throw new Error(`Unsupported TTS protocol: ${protocol}`);
    }

    const voice = request.voice?.trim() || 'alloy';
    const format: TtsOutputFormat = request.outputFormat ?? 'mp3';
    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error('TTS synthesis timed out')), timeoutMs);
    const onParentAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const result = await adapter.synthesize({
        connection: request.connection,
        model: request.model,
        text,
        voice,
        outputFormat: format,
        speed: request.speed,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        bytes: result.bytes,
        mimeType: result.mimeType,
        format,
        voice,
        model: request.model,
        connectionId: request.connection.id,
        protocol,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  async synthesizeToFile(
    request: TtsSynthesizeRequest & {
      readonly outputRoot: string;
      readonly outputPath?: string;
    },
  ): Promise<
    Omit<TtsSynthesizeResult, 'bytes'> & {
      readonly path: string;
      readonly sizeBytes: number;
    }
  > {
    const format: TtsOutputFormat = request.outputFormat ?? 'mp3';
    const targetPath = resolveSafeAudioOutputPath({
      outputRoot: request.outputRoot,
      requestedPath: request.outputPath,
      format,
    });
    const res = await this.synthesize({ ...request, outputFormat: format });
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, res.bytes);
    const { bytes, ...meta } = res;
    return {
      ...meta,
      path: targetPath,
      sizeBytes: bytes.byteLength,
    };
  }

  async testConnection(options: {
    connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
    model: string;
    protocol?: TtsProtocol;
    voice?: string;
    outputFormat?: TtsOutputFormat;
    timeoutMs?: number;
  }): Promise<TtsTestResult> {
    const startedAt = Date.now();
    const protocol = resolveTtsProtocol(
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
        error: `Unsupported TTS protocol: ${protocol}`,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('TTS test timed out')),
      options.timeoutMs ?? 25_000,
    );
    try {
      const res = await adapter.synthesize({
        connection: options.connection,
        model: options.model,
        text: 'Audio capability health check.',
        voice: options.voice?.trim() || 'alloy',
        outputFormat: options.outputFormat ?? 'mp3',
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        protocol,
        durationMs: Date.now() - startedAt,
        sizeBytes: res.bytes.byteLength,
        mimeType: res.mimeType,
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

export const defaultTtsService = new TtsService();
