import fs from 'node:fs/promises';
import path from 'node:path';
import type { ImageGenProtocol, LlmConnection } from '../../storage/llm-settings.js';
import { geminiNativeImageAdapter } from './adapters/gemini-native.js';
import { openAiChatImageAdapter } from './adapters/openai-chat-image.js';
import { openAiImagesAdapter } from './adapters/openai-images.js';
import {
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  MAX_IMAGE_GEN_BYTES,
  MAX_IMAGE_GEN_COUNT,
  probeImageDimensions,
  resolveSafeOutputFilePath,
  writeGeneratedImageAtomic,
} from './storage.js';
import {
  mimeTypeFromExtension,
  type GeneratedImageFile,
  type ImageGenAdapter,
  type ImageGenRequest,
  type ImageGenResult,
  type ImageGenTestResult,
  type ReferenceImageInput,
  type ResolvedImageGenProtocol,
} from './types.js';

const ADAPTERS: Record<ResolvedImageGenProtocol, ImageGenAdapter> = {
  'openai-images': openAiImagesAdapter,
  'gemini-native': geminiNativeImageAdapter,
  'openai-chat-image': openAiChatImageAdapter,
};

export function resolveImageGenProtocol(
  connection: Pick<LlmConnection, 'provider' | 'baseUrl'>,
  model: string,
  requested?: ImageGenProtocol,
): ResolvedImageGenProtocol {
  if (requested && requested !== 'auto') {
    return requested;
  }
  if (
    connection.provider === 'google' ||
    (connection.baseUrl && connection.baseUrl.toLowerCase().includes('generativelanguage.googleapis.com'))
  ) {
    return 'gemini-native';
  }
  const lowerModel = model.toLowerCase();
  if (
    lowerModel.includes('gemini') &&
    (lowerModel.includes('image') || lowerModel.includes('flash'))
  ) {
    return 'openai-chat-image';
  }
  return 'openai-images';
}

export class ImageGenService {
  private readonly fetchImpl: typeof fetch;
  private readonly adapters: Record<ResolvedImageGenProtocol, ImageGenAdapter>;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    adapters?: Partial<Record<ResolvedImageGenProtocol, ImageGenAdapter>>;
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.adapters = { ...ADAPTERS, ...options?.adapters };
  }

  private async loadReferenceImages(
    paths: readonly string[] | undefined,
    projectRoot?: string | null,
  ): Promise<ReferenceImageInput[]> {
    if (!paths || paths.length === 0) return [];
    const results: ReferenceImageInput[] = [];
    for (const rawPath of paths.slice(0, 4)) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      const absPath =
        path.isAbsolute(trimmed) || !projectRoot
          ? path.resolve(trimmed)
          : path.resolve(projectRoot, trimmed);
      const bytes = await fs.readFile(absPath);
      if (bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
        throw new Error(`Reference image exceeds size limit: ${trimmed}`);
      }
      results.push({
        path: absPath,
        mimeType: mimeTypeFromExtension(absPath),
        bytes,
      });
    }
    return results;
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
      () => controller.abort(new Error(`Image generation timed out after ${timeoutMs}ms`)),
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

  async generate(request: ImageGenRequest): Promise<ImageGenResult> {
    const prompt = request.prompt.trim();
    if (!prompt) {
      throw new Error('Image generation prompt cannot be empty');
    }
    const protocol = resolveImageGenProtocol(request.connection, request.model, request.protocol);
    const adapter = this.adapters[protocol];
    const count = Math.max(1, Math.min(MAX_IMAGE_GEN_COUNT, Math.floor(request.count ?? 1)));
    const timeoutMs = request.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;
    const referenceImages = await this.loadReferenceImages(
      request.referenceImagePaths,
      request.projectRoot,
    );

    const startedAt = Date.now();
    const { signal, cleanup } = this.withTimeoutSignal(timeoutMs, request.signal);
    try {
      const raw = await adapter.generate({
        connection: request.connection,
        model: request.model,
        prompt,
        count,
        aspectRatio: request.aspectRatio,
        size: request.size,
        quality: request.quality,
        outputFormat: request.outputFormat,
        referenceImages,
        signal,
        timeoutMs,
        fetchImpl: this.fetchImpl,
      });

      if (signal.aborted) {
        throw new Error('Image generation was cancelled');
      }

      const files: GeneratedImageFile[] = [];
      const total = Math.min(raw.images.length, MAX_IMAGE_GEN_COUNT);
      for (let i = 0; i < total; i += 1) {
        const img = raw.images[i];
        const target = resolveSafeOutputFilePath({
          outputPath: request.outputPath,
          projectRoot: request.projectRoot,
          chatId: request.chatId,
          userDataDir: request.userDataDir,
          mimeType: img.mimeType,
          index: i,
          total,
        });
        const written = await writeGeneratedImageAtomic({
          bytes: img.bytes,
          mimeType: img.mimeType,
          absPath: target.absPath,
          relativePath: target.relativePath,
        });
        files.push(written);
      }

      return {
        ok: true,
        model: request.model,
        connectionId: request.connection.id,
        protocol,
        durationMs: Date.now() - startedAt,
        images: files,
        ...(raw.revisedPrompt ? { revisedPrompt: raw.revisedPrompt } : {}),
      };
    } finally {
      cleanup();
    }
  }

  async testConnection(options: {
    connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
    model: string;
    protocol?: ImageGenProtocol;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<ImageGenTestResult> {
    const protocol = resolveImageGenProtocol(options.connection, options.model, options.protocol);
    const adapter = this.adapters[protocol];
    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs ?? 45_000;
    const { signal, cleanup } = this.withTimeoutSignal(timeoutMs, options.signal);
    try {
      const raw = await adapter.generate({
        connection: options.connection,
        model: options.model,
        prompt: 'A minimal geometric blue cube on a clean white background',
        count: 1,
        aspectRatio: '1:1',
        quality: 'standard',
        referenceImages: [],
        signal,
        timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      const first = raw.images[0];
      const { width, height } = probeImageDimensions(first.bytes, first.mimeType);
      return {
        ok: true,
        protocol,
        durationMs: Date.now() - startedAt,
        width,
        height,
        mimeType: first.mimeType,
        previewDataUrl: `data:${first.mimeType};base64,${first.bytes.toString('base64')}`,
        ...(raw.revisedPrompt ? { revisedPrompt: raw.revisedPrompt } : {}),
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
