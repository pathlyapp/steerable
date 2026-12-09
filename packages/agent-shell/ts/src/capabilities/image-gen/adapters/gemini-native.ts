import { MAX_IMAGE_GEN_BYTES, validateImageEndpointUrl } from '../storage.js';
import type {
  ImageGenAdapter,
  ImageGenAdapterRequest,
  ImageGenAdapterResponse,
  ImageGenRawImage,
} from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveGeminiBase(baseUrl?: string): string {
  const raw = validateImageEndpointUrl(
    baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
  );
  if (raw.includes('/v1beta') || raw.includes('/v1/')) {
    return raw;
  }
  return `${raw}/v1beta`;
}

export const geminiNativeImageAdapter: ImageGenAdapter = {
  protocol: 'gemini-native',

  async generate(request: ImageGenAdapterRequest): Promise<ImageGenAdapterResponse> {
    const base = resolveGeminiBase(request.connection.baseUrl);
    const modelName = request.model.startsWith('models/')
      ? request.model.slice('models/'.length)
      : request.model;
    const endpoint = `${base}/models/${encodeURIComponent(modelName)}:generateContent`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (request.connection.apiKey) {
      headers['x-goog-api-key'] = request.connection.apiKey;
    }

    const parts: Array<Record<string, unknown>> = [];
    for (const ref of request.referenceImages) {
      parts.push({
        inlineData: {
          mimeType: ref.mimeType,
          data: ref.bytes.toString('base64'),
        },
      });
    }
    parts.push({ text: request.prompt });

    const generationConfig: Record<string, unknown> = {
      responseModalities: ['IMAGE', 'TEXT'],
    };
    if (request.aspectRatio && request.aspectRatio !== 'auto') {
      generationConfig.imageConfig = { aspectRatio: request.aspectRatio };
    }
    if (request.count > 1) {
      generationConfig.candidateCount = request.count;
    }

    const response = await request.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig,
      }),
      signal: request.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Gemini image API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const candidates =
      isRecord(payload) && Array.isArray(payload.candidates) ? payload.candidates : [];

    const images: ImageGenRawImage[] = [];
    const notes: string[] = [];

    for (const candidate of candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
      const outParts = Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
      for (const part of outParts) {
        if (!isRecord(part)) continue;
        if (typeof part.text === 'string' && part.text.trim()) {
          notes.push(part.text.trim());
        }
        const inline = isRecord(part.inlineData)
          ? part.inlineData
          : isRecord(part.inline_data)
            ? part.inline_data
            : null;
        if (!inline) continue;
        const mimeType =
          (typeof inline.mimeType === 'string' ? inline.mimeType : undefined) ??
          (typeof inline.mime_type === 'string' ? inline.mime_type : undefined) ??
          'image/png';
        const data = typeof inline.data === 'string' ? inline.data : '';
        if (!mimeType.startsWith('image/') || !data) continue;
        const bytes = Buffer.from(data, 'base64');
        if (bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
          throw new Error(
            `Generated image exceeds size limit (${bytes.byteLength} > ${MAX_IMAGE_GEN_BYTES} bytes)`,
          );
        }
        if (bytes.byteLength > 0) {
          images.push({ bytes, mimeType });
        }
      }
    }

    if (images.length === 0) {
      throw new Error('Gemini response contained no image parts');
    }

    return {
      images,
      ...(notes.length > 0 ? { revisedPrompt: notes.join('\n') } : {}),
    };
  },
};
