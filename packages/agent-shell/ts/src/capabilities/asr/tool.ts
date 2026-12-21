import {
  canonicalPathInside,
  expandFencePath,
  resolveFencePath,
} from '../../fence-path.js';
import { buildProjectRootViolation } from '../../local-executor.js';
import {
  resolveAsrBinding,
  type LlmSettingsDocument,
} from '../../storage/llm-settings.js';
import type { ToolSchema } from '../../tool-router.js';
import { AsrService, loadAsrAudioFile } from './service.js';

export const TRANSCRIBE_AUDIO_TOOL_NAME = 'transcribe_audio';

export const TRANSCRIBE_AUDIO_TOOL_SCHEMA: ToolSchema = {
  name: TRANSCRIBE_AUDIO_TOOL_NAME,
  description:
    'Transcribe a local audio file (.wav, .mp3, .m4a, .mp4, .ogg, .opus, .flac, .webm, .aac; up to 25 MiB) ' +
    'into text using the configured Speech Recognition (ASR) capability slot.',
  mode: 'read',
  exposure: 'deferred',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Local file path of the audio recording to transcribe.',
      },
      language: {
        type: 'string',
        description: 'Optional ISO-639-1 language code hint (e.g. "zh", "en").',
      },
      prompt: {
        type: 'string',
        description: 'Optional domain terms or speaker glossary hint.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
};

export interface ExecuteTranscribeAudioOptions {
  readonly document: LlmSettingsDocument | null | undefined;
  readonly service: AsrService;
  readonly projectRoot?: string | null;
  readonly additionalReadRoots?: readonly string[] | null;
  readonly signal?: AbortSignal;
}

export async function executeTranscribeAudioTool(
  args: Record<string, unknown>,
  options: ExecuteTranscribeAudioOptions,
): Promise<Record<string, unknown>> {
  const resolved = resolveAsrBinding(options.document);
  if (!resolved) {
    return {
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'asr',
      error:
        'Speech recognition (ASR) capability is not configured. Enable the asr capability slot in Settings -> Model services.',
    };
  }

  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!rawPath) {
    return {
      success: false,
      error: 'path (local audio file path) is required for transcribe_audio',
      needsFollowup: true,
    };
  }

  const projectRoot = options.projectRoot?.trim() ? expandFencePath(options.projectRoot) : null;
  const allowedExtras = (options.additionalReadRoots ?? []).map((r) => expandFencePath(r));
  const absPath = resolveFencePath(rawPath, projectRoot);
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

  let audio;
  try {
    audio = await loadAsrAudioFile(absPath);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      needsFollowup: true,
    };
  }

  try {
    const result = await options.service.transcribe({
      connection: resolved.connection,
      model: resolved.binding.model,
      protocol: resolved.binding.protocol,
      audio,
      language:
        (typeof args.language === 'string' && args.language.trim()
          ? args.language.trim()
          : undefined) ?? resolved.binding.language,
      prompt: typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.trim() : undefined,
      signal: options.signal,
    });
    return {
      success: true,
      path: absPath,
      ...result,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      needsFollowup: true,
    };
  }
}
