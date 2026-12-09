import {
  downloadBoundedImageUrl,
  MAX_IMAGE_GEN_BYTES,
  validateImageEndpointUrl,
} from '../storage.js';
import type {
  ImageGenAdapter,
  ImageGenAdapterRequest,
  ImageGenAdapterResponse,
  ImageGenRawImage,
} from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseDataUri(uri: string): { mimeType: string; bytes: Buffer } | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(uri.trim());
  if (!match) return null;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.byteLength === 0) return null;
  if (bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
    throw new Error(
      `Generated image exceeds size limit (${bytes.byteLength} > ${MAX_IMAGE_GEN_BYTES} bytes)`,
    );
  }
  return { mimeType: match[1].toLowerCase(), bytes };
}

function resolveChatCompletionsEndpoint(baseUrl?: string): string {
  const raw = validateImageEndpointUrl(baseUrl || 'https://api.openai.com/v1');
  if (raw.endsWith('/chat/completions')) return raw;
  return `${raw}/chat/completions`;
}

export const openAiChatImageAdapter: ImageGenAdapter = {
  protocol: 'openai-chat-image',

  async generate(request: ImageGenAdapterRequest): Promise<ImageGenAdapterResponse> {
    const endpoint = resolveChatCompletionsEndpoint(request.connection.baseUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (request.connection.apiKey) {
      headers.Authorization = `Bearer ${request.connection.apiKey}`;
    }

    const contentParts: Array<Record<string, unknown>> = [];
    for (const ref of request.referenceImages) {
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${ref.mimeType};base64,${ref.bytes.toString('base64')}`,
        },
      });
    }
    const promptWithAspect =
      request.aspectRatio && request.aspectRatio !== 'auto'
        ? `${request.prompt}\nAspect ratio: ${request.aspectRatio}`
        : request.prompt;
    contentParts.push({ type: 'text', text: promptWithAspect });

    const response = await request.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: request.model,
        modalities: ['image', 'text'],
        messages: [
          {
            role: 'user',
            content:
              request.referenceImages.length > 0 ? contentParts : promptWithAspect,
          },
        ],
      }),
      signal: request.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Chat image API HTTP ${response.status}: ${text.slice(0, 240)}`);
    }

    const payload = (await response.json()) as unknown;
    const choices = isRecord(payload) && Array.isArray(payload.choices) ? payload.choices : [];
    const images: ImageGenRawImage[] = [];
    const textNotes: string[] = [];

    const pushUrlOrData = async (rawUrl: string) => {
      const parsed = parseDataUri(rawUrl);
      if (parsed) {
        images.push(parsed);
        return;
      }
      if (/^https?:\/\//i.test(rawUrl)) {
        const downloaded = await downloadBoundedImageUrl(rawUrl, {
          fetchImpl: request.fetchImpl,
          signal: request.signal,
          maxBytes: MAX_IMAGE_GEN_BYTES,
        });
        images.push(downloaded);
      }
    };

    for (const choice of choices) {
      if (!isRecord(choice) || !isRecord(choice.message)) continue;
      const msg = choice.message;

      // OpenRouter / multimodal chat convention: message.images[]
      if (Array.isArray(msg.images)) {
        for (const imgEntry of msg.images) {
          if (typeof imgEntry === 'string') {
            await pushUrlOrData(imgEntry);
          } else if (isRecord(imgEntry)) {
            const urlObj = isRecord(imgEntry.image_url) ? imgEntry.image_url : imgEntry;
            if (typeof urlObj.url === 'string') {
              await pushUrlOrData(urlObj.url);
            }
          }
        }
      }

      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!isRecord(part)) continue;
          if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
            textNotes.push(part.text.trim());
          } else if (part.type === 'image_url' && isRecord(part.image_url)) {
            if (typeof part.image_url.url === 'string') {
              await pushUrlOrData(part.image_url.url);
            }
          }
        }
      } else if (typeof msg.content === 'string') {
        const dataUriMatches = msg.content.match(
          /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g,
        );
        if (dataUriMatches) {
          for (const match of dataUriMatches) {
            await pushUrlOrData(match);
          }
        } else if (msg.content.trim()) {
          textNotes.push(msg.content.trim());
        }
      }
    }

    if (images.length === 0) {
      throw new Error('Chat completion response contained no generated images');
    }

    return {
      images,
      ...(textNotes.length > 0 ? { revisedPrompt: textNotes.join('\n') } : {}),
    };
  },
};
