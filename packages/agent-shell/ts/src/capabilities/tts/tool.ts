import path from 'node:path';
import {
  resolveTtsBinding,
  type LlmSettingsDocument,
  type TtsOutputFormat,
} from '../../storage/llm-settings.js';
import type { ToolSchema } from '../../tool-router.js';
import { MAX_TTS_INPUT_CHARS, TtsService } from './service.js';

export const SYNTHESIZE_SPEECH_TOOL_NAME = 'synthesize_speech';

const VALID_FORMATS: ReadonlySet<string> = new Set(['mp3', 'wav', 'opus', 'aac']);

export const SYNTHESIZE_SPEECH_TOOL_SCHEMA: ToolSchema = {
  name: SYNTHESIZE_SPEECH_TOOL_NAME,
  description:
    'Synthesize spoken audio from text (up to 4,096 chars) using the configured Speech Synthesis (TTS) capability slot ' +
    'and save the audio file (.mp3, .wav, .opus, or .aac) inside the workspace.',
  mode: 'safe_write',
  exposure: 'deferred',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        maxLength: MAX_TTS_INPUT_CHARS,
        description: 'The text to synthesize into spoken audio.',
      },
      outputPath: {
        type: 'string',
        description: 'Optional relative or workspace-contained file path for the generated audio.',
      },
      voice: {
        type: 'string',
        description: 'Optional voice name (e.g. "alloy", "nova", "echo").',
      },
      format: {
        type: 'string',
        enum: ['mp3', 'wav', 'opus', 'aac'],
        description: 'Audio output format (defaults to slot setting or "mp3").',
      },
      speed: {
        type: 'number',
        minimum: 0.25,
        maximum: 4.0,
        description: 'Optional speech playback speed multiplier (0.25 to 4.0).',
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
};

export interface ExecuteSynthesizeSpeechOptions {
  readonly document: LlmSettingsDocument | null | undefined;
  readonly service: TtsService;
  readonly userDataDir: string;
  readonly projectRoot?: string | null;
  readonly chatId?: string;
  readonly signal?: AbortSignal;
}

export async function executeSynthesizeSpeechTool(
  args: Record<string, unknown>,
  options: ExecuteSynthesizeSpeechOptions,
): Promise<Record<string, unknown>> {
  const resolved = resolveTtsBinding(options.document);
  if (!resolved) {
    return {
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'tts',
      error:
        'Speech synthesis (TTS) capability is not configured. Enable the tts capability slot in Settings -> Model services.',
    };
  }

  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (!text) {
    return {
      success: false,
      error: 'text (non-empty string) is required for synthesize_speech',
      needsFollowup: true,
    };
  }

  const safeChatSlug = (options.chatId ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const outputRoot = options.projectRoot?.trim()
    ? options.projectRoot.trim()
    : path.join(options.userDataDir, 'generated-audio', safeChatSlug);
  const format: TtsOutputFormat =
    typeof args.format === 'string' && VALID_FORMATS.has(args.format)
      ? (args.format as TtsOutputFormat)
      : resolved.binding.outputFormat ?? 'mp3';
  const voice =
    (typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : undefined) ??
    resolved.binding.voice;
  const speed =
    typeof args.speed === 'number' && Number.isFinite(args.speed) && args.speed > 0
      ? args.speed
      : undefined;

  try {
    const saved = await options.service.synthesizeToFile({
      connection: resolved.connection,
      model: resolved.binding.model,
      protocol: resolved.binding.protocol,
      text,
      voice,
      outputFormat: format,
      speed,
      outputRoot,
      outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
      signal: options.signal,
    });
    return {
      success: true,
      ...saved,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      needsFollowup: true,
    };
  }
}
