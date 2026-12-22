export {
  BUILTIN_CAPABILITY_DESCRIPTORS,
  CapabilityRegistry,
  defaultCapabilityRegistry,
  type CapabilityDescriptor,
} from './registry.js';
export { ImageGenService, resolveImageGenProtocol } from './image-gen/service.js';
export {
  executeGenerateImageTool,
  GENERATE_IMAGE_TOOL_NAME,
  GENERATE_IMAGE_TOOL_SCHEMA,
  type ExecuteGenerateImageOptions,
} from './image-gen/tool.js';
export {
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  MAX_IMAGE_GEN_BYTES,
  MAX_IMAGE_GEN_COUNT,
  probeImageDimensions,
  resolveSafeOutputFilePath,
  validateImageEndpointUrl,
} from './image-gen/storage.js';
export type {
  GeneratedImageFile,
  ImageGenAdapter,
  ImageGenAdapterRequest,
  ImageGenAdapterResponse,
  ImageGenRawImage,
  ImageGenRequest,
  ImageGenResult,
  ImageGenTestResult,
  ReferenceImageInput,
  ResolvedImageGenProtocol,
} from './image-gen/types.js';
export {
  DEFAULT_VISION_TIMEOUT_MS,
  defaultVisionInspectService,
  loadVisionImageFile,
  parseVisionVerdictJson,
  resolveVisionProtocol,
  VisionInspectService,
} from './vision/service.js';
export {
  executeInspectVisualTool,
  INSPECT_VISUAL_TOOL_NAME,
  INSPECT_VISUAL_TOOL_SCHEMA,
  type ExecuteInspectVisualOptions,
} from './vision/tool.js';
export type {
  ResolvedVisionProtocol,
  VisionImageInput,
  VisionInspectionIssue,
  VisionInspectionResult,
  VisionInspectRequest,
  VisionProtocolAdapter,
  VisionProtocolAdapterRequest,
  VisionTestResult,
} from './vision/types.js';
export {
  cosineSimilarity,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  defaultEmbeddingService,
  EmbeddingService,
  MAX_EMBEDDING_BATCH_SIZE,
  MAX_EMBEDDING_INPUT_CHARS,
  resolveEmbeddingProtocol,
} from './embedding/service.js';
export {
  EMBED_TEXT_TOOL_NAME,
  EMBED_TEXT_TOOL_SCHEMA,
  executeEmbedTextTool,
  type ExecuteEmbedTextOptions,
} from './embedding/tool.js';
export type {
  EmbeddingAdapterRequest,
  EmbeddingAdapterResponse,
  EmbeddingProtocolAdapter,
  EmbeddingRequest,
  EmbeddingResult,
  EmbeddingTestResult,
  EmbeddingUsage,
  ResolvedEmbeddingProtocol,
} from './embedding/types.js';
export {
  AsrService,
  audioMimeTypeFromExtension,
  DEFAULT_ASR_TIMEOUT_MS,
  defaultAsrService,
  loadAsrAudioFile,
  makeSilentWavBuffer,
  MAX_ASR_AUDIO_BYTES,
  resolveAsrProtocol,
} from './asr/service.js';
export {
  executeTranscribeAudioTool,
  TRANSCRIBE_AUDIO_TOOL_NAME,
  TRANSCRIBE_AUDIO_TOOL_SCHEMA,
  type ExecuteTranscribeAudioOptions,
} from './asr/tool.js';
export type {
  AsrAudioInput,
  AsrProtocolAdapter,
  AsrProtocolAdapterRequest,
  AsrProtocolAdapterResponse,
  AsrSegment,
  AsrTestResult,
  AsrTranscribeRequest,
  AsrTranscribeResult,
  ResolvedAsrProtocol,
} from './asr/types.js';
export {
  DEFAULT_TTS_TIMEOUT_MS,
  defaultTtsService,
  MAX_TTS_INPUT_CHARS,
  MAX_TTS_OUTPUT_BYTES,
  resolveSafeAudioOutputPath,
  resolveTtsProtocol,
  ttsMimeTypeForFormat,
  TtsService,
} from './tts/service.js';
export {
  executeSynthesizeSpeechTool,
  SYNTHESIZE_SPEECH_TOOL_NAME,
  SYNTHESIZE_SPEECH_TOOL_SCHEMA,
  type ExecuteSynthesizeSpeechOptions,
} from './tts/tool.js';
export type {
  ResolvedTtsProtocol,
  TtsProtocolAdapter,
  TtsProtocolAdapterRequest,
  TtsProtocolAdapterResponse,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsTestResult,
} from './tts/types.js';
