import path from 'node:path';
import {
  downloadBoundedImageUrl,
  MAX_IMAGE_GEN_BYTES,
  validateImageEndpointUrl,
} from '../storage.js';
import {
  aspectRatioToOpenAiSize,
  type ImageGenAdapter,
  type ImageGenAdapterRequest,
  type ImageGenAdapterResponse,
  type ImageGenRawImage,
} from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveOpenAiImagesBase(baseUrl?: string): string {
  const raw = validateImageEndpointUrl(baseUrl || 'https://api.openai.com/v1');
  if (raw.endsWith('/images/generations')) {
    return raw.slice(0, -'/images/generations'.length);
  }
  if (raw.endsWith('/images/edits')) {
    return raw.slice(0, -'/images/edits'.length);
  }
  return raw;
}

function modelRejectsResponseFormat(model: string): boolean {
  const leaf = model.split('/').pop()?.toLowerCase() ?? '';
  return leaf.startsWith('gpt-image-');
}

function extractApiError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText);
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
      return `HTTP ${status}: ${parsed.error.message}`;
    }
    if (isRecord(parsed) && typeof parsed.message === 'string') {
      return `HTTP ${status}: ${parsed.message}`;
    }
  } catch {
    // Plain text error body
  }
  const snippet = bodyText.trim().slice(0, 240);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

export const openAiImagesAdapter: ImageGenAdapter = {
  protocol: 'openai-images',

  async generate(request: ImageGenAdapterRequest): Promise<ImageGenAdapterResponse> {
    const base = resolveOpenAiImagesBase(request.connection.baseUrl);
    const hasRefs = request.referenceImages.length > 0;
    const endpoint = hasRefs ? `${base}/images/edits` : `${base}/images/generations`;
    const size = request.size || aspectRatioToOpenAiSize(request.aspectRatio);
    const quality =
      request.quality && request.quality !== 'auto' ? request.quality : undefined;

    const headers: Record<string, string> = {};
    if (request.connection.apiKey) {
      headers.Authorization = `Bearer ${request.connection.apiKey}`;
    }

    let body: BodyInit;
    if (hasRefs) {
      const form = new FormData();
      form.append('model', request.model);
      form.append('prompt', request.prompt);
      form.append('n', String(request.count));
      if (size) form.append('size', size);
      if (quality) form.append('quality', quality);
      if (!modelRejectsResponseFormat(request.model)) {
        form.append('response_format', 'b64_json');
      }
      for (const ref of request.referenceImages) {
        const blob = new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType });
        form.append(
          request.referenceImages.length > 1 ? 'image[]' : 'image',
          blob,
          path.basename(ref.path) || 'reference.png',
        );
      }
      body = form;
    } else {
      headers['Content-Type'] = 'application/json';
      const payload: Record<string, unknown> = {
        model: request.model,
        prompt: request.prompt,
        n: request.count,
      };
      if (size) payload.size = size;
      if (quality) payload.quality = quality;
      if (request.outputFormat && modelRejectsResponseFormat(request.model)) {
        payload.output_format = request.outputFormat;
      }
      if (!modelRejectsResponseFormat(request.model)) {
        payload.response_format = 'b64_json';
      }
      body = JSON.stringify(payload);
    }

    const response = await request.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body,
      signal: request.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      const hint =
        response.status === 404
          ? ' (gateway may not expose /images/generations; try switching protocol in Advanced options)'
          : '';
      throw new Error(`${extractApiError(response.status, errorText)}${hint}`);
    }

    const payload = (await response.json()) as unknown;
    if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length === 0) {
      throw new Error('Image API response contained no image entries');
    }

    const defaultMime =
      request.outputFormat === 'jpeg'
        ? 'image/jpeg'
        : request.outputFormat === 'webp'
          ? 'image/webp'
          : 'image/png';

    const images: ImageGenRawImage[] = [];
    let firstRevisedPrompt: string | undefined;

    for (const item of payload.data) {
      if (!isRecord(item)) continue;
      const revisedPrompt =
        typeof item.revised_prompt === 'string' && item.revised_prompt.trim()
          ? item.revised_prompt.trim()
          : undefined;
      if (!firstRevisedPrompt && revisedPrompt) {
        firstRevisedPrompt = revisedPrompt;
      }
      if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
        const bytes = Buffer.from(item.b64_json, 'base64');
        if (bytes.byteLength === 0) continue;
        if (bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
          throw new Error(
            `Generated image exceeds size limit (${bytes.byteLength} > ${MAX_IMAGE_GEN_BYTES} bytes)`,
          );
        }
        images.push({ bytes, mimeType: defaultMime, revisedPrompt });
      } else if (typeof item.url === 'string' && item.url.trim()) {
        const downloaded = await downloadBoundedImageUrl(item.url, {
          fetchImpl: request.fetchImpl,
          signal: request.signal,
          maxBytes: MAX_IMAGE_GEN_BYTES,
        });
        images.push({
          bytes: downloaded.bytes,
          mimeType: downloaded.mimeType,
          revisedPrompt,
        });
      }
    }

    if (images.length === 0) {
      throw new Error('Image API response contained neither b64_json nor downloadable url');
    }

    return {
      images,
      ...(firstRevisedPrompt ? { revisedPrompt: firstRevisedPrompt } : {}),
    };
  },
};
