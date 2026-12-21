import {
  canonicalPathInside,
  expandFencePath,
  resolveFencePath,
} from '../../fence-path.js';
import { buildProjectRootViolation } from '../../local-executor.js';
import {
  resolveVisionBinding,
  type LlmSettingsDocument,
} from '../../storage/llm-settings.js';
import type { ToolSchema } from '../../tool-router.js';
import { loadVisionImageFile, VisionInspectService } from './service.js';
import type { VisionImageInput } from './types.js';

export const INSPECT_VISUAL_TOOL_NAME = 'inspect_visual';

export const INSPECT_VISUAL_TOOL_SCHEMA: ToolSchema = {
  name: INSPECT_VISUAL_TOOL_NAME,
  description:
    'Run multimodal visual quality inspection on 1-4 rendered screenshots or image deliverables ' +
    'using the configured Vision capability slot. Checks for overlapping/clipped text, broken charts, ' +
    'blank canvases, and layout defects.',
  mode: 'read',
  exposure: 'deferred',
  inputSchema: {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: { type: 'string' },
        description: 'Local file paths (1-4) of rendered PNG/JPEG/WebP screenshots or images to inspect.',
      },
      prompt: {
        type: 'string',
        description: 'Optional custom inspection rubric or visual checklist.',
      },
    },
    required: ['paths'],
    additionalProperties: false,
  },
};

export interface ExecuteInspectVisualOptions {
  readonly document: LlmSettingsDocument | null | undefined;
  readonly service: VisionInspectService;
  readonly projectRoot?: string | null;
  readonly additionalReadRoots?: readonly string[] | null;
  readonly signal?: AbortSignal;
}

export async function executeInspectVisualTool(
  args: Record<string, unknown>,
  options: ExecuteInspectVisualOptions,
): Promise<Record<string, unknown>> {
  const resolved = resolveVisionBinding(options.document);
  if (!resolved) {
    return {
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'vision',
      error:
        'Visual inspection capability is not configured. Enable the vision capability slot in Settings -> Model services.',
    };
  }

  const rawPaths = Array.isArray(args.paths)
    ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  if (rawPaths.length === 0) {
    return {
      success: false,
      error: 'paths (non-empty array of local image paths) is required for inspect_visual',
      needsFollowup: true,
    };
  }

  const projectRoot = options.projectRoot?.trim() ? expandFencePath(options.projectRoot) : null;
  const allowedExtras = (options.additionalReadRoots ?? []).map((r) => expandFencePath(r));
  const images: VisionImageInput[] = [];

  for (const rawPath of rawPaths.slice(0, 4)) {
    const absPath = resolveFencePath(rawPath.trim(), projectRoot);
    if (projectRoot) {
      const insideRoot = canonicalPathInside(projectRoot, absPath);
      const insideExtra = allowedExtras.some((extra) => canonicalPathInside(extra, absPath));
      if (!insideRoot && !insideExtra) {
        return {
          success: false,
          error: buildProjectRootViolation(absPath, projectRoot),
          needsFollowup: true,
        };
      }
    }
    try {
      images.push(await loadVisionImageFile(absPath));
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        needsFollowup: true,
      };
    }
  }

  try {
    const result = await options.service.inspect({
      connection: resolved.connection,
      model: resolved.model,
      protocol: resolved.binding.protocol,
      images,
      prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
      signal: options.signal,
    });
    return {
      success: true,
      ...result,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
