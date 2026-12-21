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
