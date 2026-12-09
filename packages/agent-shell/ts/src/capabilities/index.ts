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
