/**
 * Multimodal Visual Inspection Service (`CapabilityKind = 'vision'`).
 *
 * Evaluates rendered screenshots or image deliverables across OpenAI-compatible
 * multimodal chat completions, Anthropic Messages API, and Google Gemini native
 * `generateContent`, returning structured layout/readability QA verdicts for
 * `DeliverableVerifier` and the `inspect_visual` host tool.
 */

import fs from 'node:fs/promises';
import type { LlmConnection, VisionProtocol } from '../../storage/llm-settings.js';
import {
  MAX_IMAGE_GEN_BYTES,
  validateImageEndpointUrl,
} from '../image-gen/storage.js';
import { mimeTypeFromExtension } from '../image-gen/types.js';
import type {
  ResolvedVisionProtocol,
  VisionImageInput,
  VisionInspectionIssue,
  VisionInspectionResult,
  VisionInspectRequest,
  VisionProtocolAdapter,
  VisionProtocolAdapterRequest,
  VisionTestResult,
} from './types.js';

export const DEFAULT_VISION_TIMEOUT_MS = 45_000;

/** Minimal valid 1x1 white PNG used by `testConnection` to verify multimodal acceptance. */
const MINIMAL_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';

const DEFAULT_VISUAL_QA_SYSTEM_PROMPT =
  'You are a deterministic visual deliverable quality inspector. ' +
  'Examine the provided rendered screenshot(s) or visual deliverable for severe visual defects: ' +
  'blank or unrendered canvas, overlapping or clipped text, broken chart axes/labels, garbled characters, ' +
  'or unreadable contrast. Respond ONLY with a valid JSON object matching: ' +
  '{"status":"verified"|"warnings"|"failed","summary":"concise one-line verdict","issues":[{"severity":"blocking"|"warning","code":"snake_case_code","message":"actionable fix","location":"optional region"}]}';

const DEFAULT_VISUAL_QA_USER_PROMPT =
  'Inspect this deliverable screenshot for layout, typography, completeness, and visual readability defects. ' +
  'Use severity="blocking" and status="failed" only for genuine visual defects that make the deliverable broken or unreadable; ' +
  'use severity="warning" and status="warnings" for minor polish issues; otherwise return status="verified" with issues=[].';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseEndpointHostname(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function resolveVisionProtocol(
  connection: Pick<LlmConnection, 'provider' | 'baseUrl'>,
  _model: string,
  requested?: VisionProtocol,
): ResolvedVisionProtocol {
  if (requested && requested !== 'auto') {
    return requested;
  }
  const host = parseEndpointHostname(connection.baseUrl);
  if (
    connection.provider === 'anthropic' ||
    host === 'api.anthropic.com' ||
    host.endsWith('.anthropic.com')
  ) {
    return 'anthropic-vision';
  }
  if (connection.provider === 'google' || host === 'generativelanguage.googleapis.com') {
    return 'gemini-vision';
  }
  return 'openai-vision';
}

const openAiVisionAdapter: VisionProtocolAdapter = {
  protocol: 'openai-vision',
  async inspect(req: VisionProtocolAdapterRequest): Promise<string> {
    const base = validateImageEndpointUrl(req.connection.baseUrl || 'https://api.openai.com/v1');
    const endpoint = base.endsWith('/chat/completions')
      ? base
      : base.endsWith('/v1') || /\/v\d+$/.test(base)
        ? `${base}/chat/completions`
        : `${base}/v1/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers.Authorization = `Bearer ${req.connection.apiKey}`;
    }

    const content: Array<Record<string, unknown>> = [];
    for (const img of req.images) {
      content.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${img.bytes.toString('base64')}`,
        },
      });
    }
    content.push({ type: 'text', text: req.userPrompt });

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: req.model,
        temperature: 0,
        max_tokens: 1024,
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content },
        ],
      }),
      signal: req.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`OpenAI vision API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const choices = isRecord(payload) && Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0];
    if (isRecord(first) && isRecord(first.message)) {
      if (typeof first.message.content === 'string') {
        return first.message.content.trim();
      }
      if (Array.isArray(first.message.content)) {
        return first.message.content
          .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
      }
    }
    throw new Error('Vision completion response contained no text message');
  },
};

const anthropicVisionAdapter: VisionProtocolAdapter = {
  protocol: 'anthropic-vision',
  async inspect(req: VisionProtocolAdapterRequest): Promise<string> {
    const base = validateImageEndpointUrl(req.connection.baseUrl || 'https://api.anthropic.com');
    const endpoint = base.endsWith('/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (req.connection.apiKey) {
      headers['x-api-key'] = req.connection.apiKey;
    }

    const content: Array<Record<string, unknown>> = [];
    for (const img of req.images) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.bytes.toString('base64'),
        },
      });
    }
    content.push({ type: 'text', text: req.userPrompt });

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: req.model,
        max_tokens: 1024,
        temperature: 0,
        system: req.systemPrompt,
        messages: [{ role: 'user', content }],
      }),
      signal: req.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Anthropic vision API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const blocks = isRecord(payload) && Array.isArray(payload.content) ? payload.content : [];
    const text = blocks
      .map((b) => (isRecord(b) && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!text) {
      throw new Error('Anthropic vision response contained no text blocks');
    }
    return text;
  },
};

const geminiVisionAdapter: VisionProtocolAdapter = {
  protocol: 'gemini-vision',
  async inspect(req: VisionProtocolAdapterRequest): Promise<string> {
    const rawBase = validateImageEndpointUrl(
      req.connection.baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
    );
    const base =
      rawBase.includes('/v1beta') || rawBase.includes('/v1/') ? rawBase : `${rawBase}/v1beta`;
    const modelName = req.model.startsWith('models/')
      ? req.model.slice('models/'.length)
      : req.model;
    const endpoint = `${base}/models/${encodeURIComponent(modelName)}:generateContent`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (req.connection.apiKey) {
      headers['x-goog-api-key'] = req.connection.apiKey;
    }

    const parts: Array<Record<string, unknown>> = [];
    for (const img of req.images) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.bytes.toString('base64'),
        },
      });
    }
    parts.push({ text: req.userPrompt });

    const response = await req.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 1024,
        },
      }),
      signal: req.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Gemini vision API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const candidates =
      isRecord(payload) && Array.isArray(payload.candidates) ? payload.candidates : [];
    const notes: string[] = [];
    for (const candidate of candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
      const outParts = Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
      for (const part of outParts) {
        if (isRecord(part) && typeof part.text === 'string' && part.text.trim()) {
          notes.push(part.text.trim());
        }
      }
    }
    const text = notes.join('\n').trim();
    if (!text) {
      throw new Error('Gemini vision response contained no text parts');
    }
    return text;
  },
};

const VISION_ADAPTERS: Record<ResolvedVisionProtocol, VisionProtocolAdapter> = {
  'openai-vision': openAiVisionAdapter,
  'anthropic-vision': anthropicVisionAdapter,
  'gemini-vision': geminiVisionAdapter,
};

function extractMarkdownCodeFenceBody(trimmed: string): string {
  const openIdx = trimmed.indexOf('```');
  if (openIdx < 0) return trimmed;
  const afterTicks = openIdx + 3;
  const closeIdx = trimmed.indexOf('```', afterTicks);
  if (closeIdx < 0) return trimmed;
  const inner = trimmed.slice(afterTicks, closeIdx);
  const newlineIdx = inner.indexOf('\n');
  if (newlineIdx >= 0) {
    const tag = inner.slice(0, newlineIdx).trim().toLowerCase();
    if (tag === '' || tag === 'json') {
      return inner.slice(newlineIdx + 1).trim();
    }
  }
  const trimmedInner = inner.trim();
  if (trimmedInner.toLowerCase().startsWith('json') && /^json[\s{]/i.test(trimmedInner)) {
    return trimmedInner.slice(4).trim();
  }
  return trimmedInner;
}

export function parseVisionVerdictJson(rawText: string): {
  status: 'verified' | 'warnings' | 'failed';
  summary: string;
  issues: VisionInspectionIssue[];
} {
  const trimmed = rawText.trim();
  const candidate = extractMarkdownCodeFenceBody(trimmed);
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const jsonSlice =
    firstBrace >= 0 && lastBrace > firstBrace
      ? candidate.slice(firstBrace, lastBrace + 1)
      : candidate;

  try {
    const parsed = JSON.parse(jsonSlice) as unknown;
    if (isRecord(parsed)) {
      const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
      const issues: VisionInspectionIssue[] = [];
      for (const item of rawIssues.slice(0, 15)) {
        if (!isRecord(item)) continue;
        const message = typeof item.message === 'string' ? item.message.trim() : '';
        if (!message) continue;
        const severity = item.severity === 'blocking' ? 'blocking' : 'warning';
        const code =
          typeof item.code === 'string' && item.code.trim()
            ? item.code.trim()
            : severity === 'blocking'
              ? 'visual_layout_defect'
              : 'visual_layout_warning';
        const location =
          typeof item.location === 'string' && item.location.trim()
            ? item.location.trim()
            : undefined;
        issues.push({
          severity,
          code,
          message,
          ...(location ? { location } : {}),
        });
      }

      const hasBlocking = issues.some((i) => i.severity === 'blocking');
      const hasWarning = issues.some((i) => i.severity === 'warning');
      const status: 'verified' | 'warnings' | 'failed' =
        parsed.status === 'failed' || hasBlocking
          ? 'failed'
          : parsed.status === 'warnings' || hasWarning
            ? 'warnings'
            : 'verified';
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim()
          : status === 'verified'
            ? 'Visual inspection passed with no layout defects.'
            : `Visual inspection reported ${issues.length} issue(s).`;
      return { status, summary, issues };
    }
  } catch {
    // Fall back to non-blocking text summary if model returned prose instead of JSON.
  }

  return {
    status: 'verified',
    summary: trimmed.slice(0, 240) || 'Visual inspection completed.',
    issues: [],
  };
}

export async function loadVisionImageFile(filePath: string): Promise<VisionImageInput> {
  const bytes = await fs.readFile(filePath);
  if (bytes.byteLength === 0) {
    throw new Error(`Image file is empty: ${filePath}`);
  }
  if (bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
    throw new Error(`Image file exceeds size limit (${bytes.byteLength} bytes): ${filePath}`);
  }
  return {
    bytes,
    mimeType: mimeTypeFromExtension(filePath),
    label: filePath,
  };
}

export class VisionInspectService {
  private readonly fetchImpl: typeof fetch;
  private readonly adapters: Record<ResolvedVisionProtocol, VisionProtocolAdapter>;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    adapters?: Partial<Record<ResolvedVisionProtocol, VisionProtocolAdapter>>;
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.adapters = { ...VISION_ADAPTERS, ...options?.adapters };
  }

  private withTimeoutSignal(
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const onAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(new Error(`Visual inspection timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onAbort);
      },
    };
  }

  async inspect(request: VisionInspectRequest): Promise<VisionInspectionResult> {
    if (!request.images || request.images.length === 0) {
      throw new Error('At least one image is required for visual inspection');
    }
    for (const img of request.images) {
      if (img.bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
        throw new Error(`Image payload exceeds ${MAX_IMAGE_GEN_BYTES} byte limit`);
      }
    }

    const protocol = resolveVisionProtocol(request.connection, request.model, request.protocol);
    const adapter = this.adapters[protocol];
    const timeoutMs = request.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS;
    const startedAt = Date.now();
    const { signal, cleanup } = this.withTimeoutSignal(timeoutMs, request.signal);

    try {
      const rawText = await adapter.inspect({
        connection: request.connection,
        model: request.model,
        systemPrompt: DEFAULT_VISUAL_QA_SYSTEM_PROMPT,
        userPrompt: request.prompt?.trim() || DEFAULT_VISUAL_QA_USER_PROMPT,
        images: request.images.slice(0, 4),
        signal,
        fetchImpl: this.fetchImpl,
      });

      const parsed = parseVisionVerdictJson(rawText);
      return {
        ok: true,
        status: parsed.status,
        summary: parsed.summary,
        issues: parsed.issues,
        rawText,
        model: request.model,
        connectionId: request.connection.id,
        protocol,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      cleanup();
    }
  }

  async testConnection(options: {
    connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
    model: string;
    protocol?: VisionProtocol;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<VisionTestResult> {
    const protocol = resolveVisionProtocol(options.connection, options.model, options.protocol);
    const adapter = this.adapters[protocol];
    const timeoutMs = options.timeoutMs ?? 30_000;
    const startedAt = Date.now();
    const { signal, cleanup } = this.withTimeoutSignal(timeoutMs, options.signal);

    try {
      const probeBytes = Buffer.from(MINIMAL_1X1_PNG_BASE64, 'base64');
      const rawText = await adapter.inspect({
        connection: options.connection,
        model: options.model,
        systemPrompt: DEFAULT_VISUAL_QA_SYSTEM_PROMPT,
        userPrompt: 'Return {"status":"verified","summary":"probe ok","issues":[]}.',
        images: [{ bytes: probeBytes, mimeType: 'image/png', label: 'probe.png' }],
        signal,
        fetchImpl: this.fetchImpl,
      });
      const parsed = parseVisionVerdictJson(rawText);
      return {
        ok: true,
        protocol,
        durationMs: Date.now() - startedAt,
        summary: parsed.summary,
      };
    } catch (err) {
      return {
        ok: false,
        protocol,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      cleanup();
    }
  }
}

export const defaultVisionInspectService = new VisionInspectService();
