/**
 * Speech Recognition / Audio Transcription Service (`CapabilityKind = 'asr'`).
 *
 * Supports OpenAI-compatible multipart `/v1/audio/transcriptions` (Whisper /
 * GPT-4o-transcribe / DashScope / Groq) and Google Gemini native multimodal
 * `generateContent` audio transcription.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { AsrProtocol, LlmConnection } from '../../storage/llm-settings.js';
import { validateImageEndpointUrl } from '../image-gen/storage.js';
import type {
  AsrAudioInput,
  AsrProtocolAdapter,
  AsrProtocolAdapterRequest,
  AsrProtocolAdapterResponse,
  AsrSegment,
  AsrTestResult,
  AsrTranscribeRequest,
  AsrTranscribeResult,
  ResolvedAsrProtocol,
} from './types.js';

export const DEFAULT_ASR_TIMEOUT_MS = 90_000;
export const MAX_ASR_AUDIO_BYTES = 25 * 1024 * 1024;

const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function audioMimeTypeFromExtension(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return AUDIO_MIME_BY_EXT[ext] ?? null;
}

export async function loadAsrAudioFile(absPath: string): Promise<AsrAudioInput> {
  const mimeType = audioMimeTypeFromExtension(absPath);
  if (!mimeType) {
    throw new Error(
      `Unsupported audio extension "${path.extname(absPath)}"; supported: ${Object.keys(AUDIO_MIME_BY_EXT).join(', ')}`,
    );
  }
  const st = await fs.stat(absPath);
  if (!st.isFile()) {
    throw new Error(`Audio path is not a regular file: ${absPath}`);
  }
  if (st.size === 0) {
    throw new Error(`Audio file is empty: ${absPath}`);
  }
  if (st.size > MAX_ASR_AUDIO_BYTES) {
    throw new Error(
      `Audio file exceeds 25 MiB limit (${st.size} > ${MAX_ASR_AUDIO_BYTES} bytes)`,
    );
  }
  const bytes = await fs.readFile(absPath);
  return {
    bytes,
    fileName: path.basename(absPath),
    mimeType,
  };
}

/** Synthesize a valid 100ms 8kHz 16-bit mono PCM silent WAV file for `testConnection`. */
export function makeSilentWavBuffer(sampleRate = 8000, durationMs = 100): Buffer {
  const numSamples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(1, 22); // NumChannels = 1
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // ByteRate
  buf.writeUInt16LE(2, 32); // BlockAlign
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function parseEndpointHostname(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function resolveAsrProtocol(
  connection: Pick<LlmConnection, 'provider' | 'baseUrl'>,
  _model: string,
  requested?: AsrProtocol,
): ResolvedAsrProtocol {
  if (requested && requested !== 'auto') {
    return requested;
  }
  const host = parseEndpointHostname(connection.baseUrl);
  if (connection.provider === 'google' || host === 'generativelanguage.googleapis.com') {
    return 'gemini-audio';
  }
  return 'openai-audio-transcriptions';
}

const openAiAsrAdapter: AsrProtocolAdapter = {
  protocol: 'openai-audio-transcriptions',
  async transcribe(req: AsrProtocolAdapterRequest): Promise<AsrProtocolAdapterResponse> {
    const base = validateImageEndpointUrl(req.connection.baseUrl || 'https://api.openai.com/v1');
    const endpoint = base.endsWith('/audio/transcriptions')
      ? base
      : base.endsWith('/v1') || /\/v\d+$/.test(base)
        ? `${base}/audio/transcriptions`
        : `${base}/v1/audio/transcriptions`;
    const headers: Record<string, string> = {};
    if (req.connection.apiKey) {
      headers.Authorization = `Bearer ${req.connection.apiKey}`;
    }

    const form = new FormData();
    const audioBytes = new Uint8Array(req.audio.bytes);
    form.append(
      'file',
      new Blob([audioBytes], { type: req.audio.mimeType }),
      req.audio.fileName,
    );
    form.append('model', req.model);
    form.append('response_format', 'json');
    if (req.language) {
      form.append('language', req.language);
    }
    if (req.prompt) {
      form.append('prompt', req.prompt);
    }

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: req.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`OpenAI ASR API HTTP ${response.status}: ${errText.slice(0, 240)}`);
    }

    const rawText = await response.text();
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (isRecord(parsed) && typeof parsed.text === 'string') {
        const segments: AsrSegment[] | undefined = Array.isArray(parsed.segments)
          ? parsed.segments
              .filter(isRecord)
              .map((seg) => ({
                startSeconds: typeof seg.start === 'number' ? seg.start : 0,
                endSeconds: typeof seg.end === 'number' ? seg.end : 0,
                text: typeof seg.text === 'string' ? seg.text : '',
              }))
          : undefined;
        return {
          text: parsed.text.trim(),
          ...(typeof parsed.language === 'string' ? { language: parsed.language } : {}),
          ...(typeof parsed.duration === 'number' ? { durationSeconds: parsed.duration } : {}),
          ...(segments && segments.length > 0 ? { segments } : {}),
        };
      }
    } catch {
      // Plain-text response fallback
    }
    return { text: rawText.trim() };
  },
};

const geminiAsrAdapter: AsrProtocolAdapter = {
  protocol: 'gemini-audio',
  async transcribe(req: AsrProtocolAdapterRequest): Promise<AsrProtocolAdapterResponse> {
    const rawBase = validateImageEndpointUrl(
      req.connection.baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
    );
    const modelResource = req.model.startsWith('models/') ? req.model : `models/${req.model}`;
    const endpoint = `${rawBase}/${modelResource}:generateContent`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers['x-goog-api-key'] = req.connection.apiKey;
    }

    const instruction = [
      'Transcribe the provided audio accurately verbatim.',
      req.language ? `Expected language: ${req.language}.` : '',
      req.prompt ? `Context/vocabulary hint: ${req.prompt}` : '',
      'Return only the transcript text with no surrounding commentary.',
    ]
      .filter(Boolean)
      .join(' ');

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                inline_data: {
                  mime_type: req.audio.mimeType,
                  data: req.audio.bytes.toString('base64'),
                },
              },
              { text: instruction },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
      signal: req.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Gemini ASR API HTTP ${response.status}: ${errText.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const candidates =
      isRecord(payload) && Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = candidates[0];
    const parts =
      isRecord(first) && isRecord(first.content) && Array.isArray(first.content.parts)
        ? first.content.parts
        : [];
    const text = parts
      .map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    return {
      text,
      ...(req.language ? { language: req.language } : {}),
    };
  },
};

const BUILTIN_ASR_ADAPTERS: ReadonlyMap<ResolvedAsrProtocol, AsrProtocolAdapter> = new Map([
  ['openai-audio-transcriptions', openAiAsrAdapter],
  ['gemini-audio', geminiAsrAdapter],
]);

export class AsrService {
  private readonly fetchImpl: typeof fetch;
  private readonly adapters: Map<ResolvedAsrProtocol, AsrProtocolAdapter>;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    adapters?: readonly AsrProtocolAdapter[];
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.adapters = new Map(BUILTIN_ASR_ADAPTERS);
    for (const adapter of options?.adapters ?? []) {
      this.adapters.set(adapter.protocol, adapter);
    }
  }

  async transcribe(request: AsrTranscribeRequest): Promise<AsrTranscribeResult> {
    if (request.audio.bytes.byteLength === 0) {
      throw new Error('ASR audio buffer is empty');
    }
    if (request.audio.bytes.byteLength > MAX_ASR_AUDIO_BYTES) {
      throw new Error(
        `ASR audio payload exceeds 25 MiB limit (${request.audio.bytes.byteLength} bytes)`,
      );
    }
    const startedAt = Date.now();
    const protocol = resolveAsrProtocol(
      request.connection,
      request.model,
      request.protocol,
    );
    const adapter = this.adapters.get(protocol);
    if (!adapter) {
      throw new Error(`Unsupported ASR protocol: ${protocol}`);
    }

    const controller = new AbortController();
    const timeoutMs = request.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error('ASR transcription timed out')), timeoutMs);
    const onParentAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const result = await adapter.transcribe({
        connection: request.connection,
        model: request.model,
        audio: request.audio,
        language: request.language,
        prompt: request.prompt,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        text: result.text,
        ...(result.language ? { language: result.language } : {}),
        ...(result.durationSeconds !== undefined
          ? { durationSeconds: result.durationSeconds }
          : {}),
        ...(result.segments ? { segments: result.segments } : {}),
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

  async testConnection(options: {
    connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
    model: string;
    protocol?: AsrProtocol;
    language?: string;
    timeoutMs?: number;
  }): Promise<AsrTestResult> {
    const startedAt = Date.now();
    const protocol = resolveAsrProtocol(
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
        error: `Unsupported ASR protocol: ${protocol}`,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('ASR test timed out')),
      options.timeoutMs ?? 25_000,
    );
    try {
      const res = await adapter.transcribe({
        connection: options.connection,
        model: options.model,
        audio: {
          bytes: makeSilentWavBuffer(),
          fileName: 'probe.wav',
          mimeType: 'audio/wav',
        },
        language: options.language,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
      });
      return {
        ok: true,
        protocol,
        durationMs: Date.now() - startedAt,
        text: res.text,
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

export const defaultAsrService = new AsrService();
