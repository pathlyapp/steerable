import type {
  ImageGenAspectRatio,
  ImageGenOutputFormat,
  ImageGenProtocol,
  ImageGenQuality,
  LlmConnection,
} from '../../storage/llm-settings.js';

export type ResolvedImageGenProtocol = Exclude<ImageGenProtocol, 'auto'>;

export interface ReferenceImageInput {
  path: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ImageGenAdapterRequest {
  connection: Pick<LlmConnection, 'provider' | 'baseUrl' | 'apiKey'>;
  model: string;
  prompt: string;
  count: number;
  aspectRatio?: ImageGenAspectRatio;
  size?: string;
  quality?: ImageGenQuality;
  outputFormat?: ImageGenOutputFormat;
  referenceImages: ReferenceImageInput[];
  signal?: AbortSignal;
  timeoutMs: number;
  fetchImpl: typeof fetch;
}

export interface ImageGenRawImage {
  bytes: Buffer;
  mimeType: string;
  revisedPrompt?: string;
}

export interface ImageGenAdapterResponse {
  images: ImageGenRawImage[];
  revisedPrompt?: string;
}

export interface ImageGenAdapter {
  readonly protocol: ResolvedImageGenProtocol;
  generate(request: ImageGenAdapterRequest): Promise<ImageGenAdapterResponse>;
}

export interface ImageGenRequest {
  connection: Pick<LlmConnection, 'id' | 'provider' | 'baseUrl' | 'apiKey'>;
  model: string;
  protocol?: ImageGenProtocol;
  prompt: string;
  count?: number;
  aspectRatio?: ImageGenAspectRatio;
  size?: string;
  quality?: ImageGenQuality;
  outputFormat?: ImageGenOutputFormat;
  referenceImagePaths?: string[];
  outputPath?: string;
  projectRoot?: string | null;
  chatId?: string | null;
  userDataDir: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface GeneratedImageFile {
  path: string;
  relativePath?: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  bytes: number;
}

export interface ImageGenResult {
  ok: true;
  model: string;
  connectionId: string;
  protocol: ResolvedImageGenProtocol;
  durationMs: number;
  images: GeneratedImageFile[];
  revisedPrompt?: string;
}

export interface ImageGenTestResult {
  ok: boolean;
  protocol: ResolvedImageGenProtocol;
  durationMs: number;
  width?: number | null;
  height?: number | null;
  mimeType?: string;
  previewDataUrl?: string;
  revisedPrompt?: string;
  error?: string;
}

export function aspectRatioToOpenAiSize(aspectRatio?: ImageGenAspectRatio): string | undefined {
  switch (aspectRatio) {
    case '1:1':
      return '1024x1024';
    case '16:9':
      return '1536x1024';
    case '9:16':
      return '1024x1536';
    case '4:3':
      return '1536x1024';
    case '3:4':
      return '1024x1536';
    default:
      return undefined;
  }
}

export function mimeTypeFromExtension(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

export function extensionFromMimeType(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';')[0].trim();
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return 'jpg';
  if (normalized === 'image/webp') return 'webp';
  if (normalized === 'image/gif') return 'gif';
  return 'png';
}
