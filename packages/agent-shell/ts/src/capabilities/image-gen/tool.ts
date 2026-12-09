import type { ToolSchema } from '../../tool-router.js';
import {
  resolveImageGenBinding,
  type ImageGenAspectRatio,
  type ImageGenQuality,
  type LlmSettingsDocument,
} from '../../storage/llm-settings.js';
import { ImageGenService } from './service.js';

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image';

export const GENERATE_IMAGE_TOOL_SCHEMA: ToolSchema = {
  name: GENERATE_IMAGE_TOOL_NAME,
  description:
    'Generate or edit images using the configured image generation model and save them to disk. ' +
    'Pass reference_images (local image paths) to edit or transform existing images. ' +
    'Saved files are automatically attached to the turn deliverables.',
  mode: 'local',
  exposure: 'direct',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Detailed visual description of the image to generate or edit.',
      },
      reference_images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional local file paths to reference images for image-to-image editing.',
      },
      aspect_ratio: {
        type: 'string',
        enum: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4'],
        description: 'Optional target aspect ratio. Defaults to the user setting.',
      },
      size: {
        type: 'string',
        description: 'Optional explicit pixel size (e.g. "1024x1024").',
      },
      quality: {
        type: 'string',
        enum: ['auto', 'standard', 'high'],
        description: 'Optional image quality.',
      },
      count: {
        type: 'number',
        description: 'Number of images to generate (1-4, default 1).',
      },
      output_path: {
        type: 'string',
        description:
          'Optional output path inside the project workspace. Defaults to .steerable/generated/.',
      },
    },
    required: ['prompt'],
  },
};

export interface ExecuteGenerateImageOptions {
  document: LlmSettingsDocument | null | undefined;
  service: ImageGenService;
  userDataDir: string;
  projectRoot?: string | null;
  chatId?: string | null;
  signal?: AbortSignal;
}

export async function executeGenerateImageTool(
  args: Record<string, unknown>,
  options: ExecuteGenerateImageOptions,
): Promise<Record<string, unknown>> {
  const resolved = resolveImageGenBinding(options.document);
  if (!resolved) {
    return {
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'image_gen',
      error:
        'Image generation model is not configured. Open Settings -> Model services -> Image generation to configure one.',
    };
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return {
      success: false,
      error: 'prompt is required for generate_image',
    };
  }
  const referenceImagePaths = Array.isArray(args.reference_images)
    ? args.reference_images.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : undefined;
  const aspectRatio =
    typeof args.aspect_ratio === 'string'
      ? (args.aspect_ratio as ImageGenAspectRatio)
      : resolved.binding.defaults?.aspectRatio;
  const size =
    typeof args.size === 'string' && args.size.trim()
      ? args.size.trim()
      : resolved.binding.defaults?.size;
  const quality =
    typeof args.quality === 'string'
      ? (args.quality as ImageGenQuality)
      : resolved.binding.defaults?.quality;
  const count =
    typeof args.count === 'number' && Number.isFinite(args.count)
      ? args.count
      : resolved.binding.defaults?.count ?? 1;
  const outputPath =
    typeof args.output_path === 'string' && args.output_path.trim()
      ? args.output_path.trim()
      : undefined;

  try {
    const result = await options.service.generate({
      connection: resolved.connection,
      model: resolved.binding.model,
      protocol: resolved.binding.protocol,
      prompt,
      count,
      aspectRatio,
      size,
      quality,
      outputFormat: resolved.binding.defaults?.outputFormat,
      referenceImagePaths,
      outputPath,
      projectRoot: options.projectRoot,
      chatId: options.chatId,
      userDataDir: options.userDataDir,
      signal: options.signal,
    });
    const first = result.images[0];
    return {
      success: true,
      ...result,
      ...(first
        ? {
            path: first.path,
            width: first.width,
            height: first.height,
            mimeType: first.mimeType,
          }
        : {}),
      artifacts: result.images.map((img) => ({
        path: img.path,
        purpose: 'output',
        description: prompt.slice(0, 80),
      })),
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
