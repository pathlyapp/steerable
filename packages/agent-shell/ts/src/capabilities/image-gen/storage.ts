import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { extensionFromMimeType, type GeneratedImageFile } from './types.js';

export const MAX_IMAGE_GEN_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_GEN_COUNT = 4;
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 120_000;
export const DEFAULT_IMAGE_URL_DOWNLOAD_TIMEOUT_MS = 60_000;

export function validateImageEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Image generation endpoint URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid image generation endpoint URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed image generation URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Extract pixel dimensions from PNG / JPEG / WebP buffers without native deps.
 */
export function probeImageDimensions(
  bytes: Buffer,
  mimeType: string,
): { width: number | null; height: number | null } {
  const lower = mimeType.toLowerCase();
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return {
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    };
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 30 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width, height };
    }
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      return {
        width: bytes.readUInt16LE(26) & 0x3fff,
        height: bytes.readUInt16LE(28) & 0x3fff,
      };
    }
  }
  // JPEG: scan SOF0/SOF1/SOF2 markers
  if (
    (lower.includes('jpeg') || lower.includes('jpg') || (bytes[0] === 0xff && bytes[1] === 0xd8)) &&
    bytes.length >= 4
  ) {
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = bytes.readUInt16BE(offset + 2);
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 9 <= bytes.length) {
          return {
            height: bytes.readUInt16BE(offset + 5),
            width: bytes.readUInt16BE(offset + 7),
          };
        }
        break;
      }
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  return { width: null, height: null };
}

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Image payload exceeds size limit (${declared} > ${maxBytes} bytes)`);
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Image payload exceeds size limit (${buf.byteLength} > ${maxBytes} bytes)`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Image payload exceeds size limit (${total} > ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

export async function downloadBoundedImageUrl(
  rawUrl: string,
  options: {
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
  },
): Promise<{ bytes: Buffer; mimeType: string }> {
  const safeUrl = validateImageEndpointUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_URL_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_IMAGE_GEN_BYTES;
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('Image download timed out')), timeoutMs);
  try {
    const response = await options.fetchImpl(safeUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Failed to download generated image (HTTP ${response.status})`);
    }
    const bytes = await readBoundedResponseBytes(response, maxBytes);
    const contentType = response.headers.get('content-type')?.split(';')[0].trim();
    const mimeType =
      contentType && contentType.startsWith('image/') ? contentType : 'image/png';
    return { bytes, mimeType };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export function resolveSafeOutputFilePath(options: {
  outputPath?: string;
  projectRoot?: string | null;
  chatId?: string | null;
  userDataDir: string;
  mimeType: string;
  index: number;
  total: number;
}): { absPath: string; relativePath?: string } {
  const ext = extensionFromMimeType(options.mimeType);
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  const suffix = randomBytes(3).toString('hex');

  if (options.outputPath && options.outputPath.trim()) {
    const root = options.projectRoot
      ? path.resolve(options.projectRoot)
      : path.resolve(options.userDataDir, 'generated-images');
    const candidate = path.isAbsolute(options.outputPath)
      ? path.resolve(options.outputPath)
      : path.resolve(root, options.outputPath);
    const rel = path.relative(root, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `Refusing to write generated image outside allowed root: ${options.outputPath}`,
      );
    }
    if (options.total === 1) {
      const hasExt = path.extname(candidate).length > 0;
      const finalAbs = hasExt ? candidate : `${candidate}.${ext}`;
      const finalRel = options.projectRoot
        ? path.relative(path.resolve(options.projectRoot), finalAbs)
        : undefined;
      return { absPath: finalAbs, relativePath: finalRel };
    }
    const parsed = path.parse(candidate);
    const finalAbs = path.join(
      parsed.dir,
      `${parsed.name}-${options.index + 1}${parsed.ext || `.${ext}`}`,
    );
    const finalRel = options.projectRoot
      ? path.relative(path.resolve(options.projectRoot), finalAbs)
      : undefined;
    return { absPath: finalAbs, relativePath: finalRel };
  }

  const fileName =
    options.total > 1
      ? `${stamp}-${suffix}-${options.index + 1}.${ext}`
      : `${stamp}-${suffix}.${ext}`;

  if (options.projectRoot) {
    const root = path.resolve(options.projectRoot);
    const absPath = path.join(root, '.steerable', 'generated', fileName);
    return {
      absPath,
      relativePath: path.relative(root, absPath),
    };
  }

  const safeChat = (options.chatId || 'general').replace(/[^a-zA-Z0-9_-]/g, '_');
  const absPath = path.join(options.userDataDir, 'generated-images', safeChat, fileName);
  return { absPath };
}

export async function writeGeneratedImageAtomic(options: {
  bytes: Buffer;
  mimeType: string;
  absPath: string;
  relativePath?: string;
}): Promise<GeneratedImageFile> {
  if (options.bytes.byteLength > MAX_IMAGE_GEN_BYTES) {
    throw new Error(
      `Generated image exceeds size limit (${options.bytes.byteLength} > ${MAX_IMAGE_GEN_BYTES} bytes)`,
    );
  }
  const dir = path.dirname(options.absPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${options.absPath}.tmp.${randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmpPath, options.bytes);
    await fs.rename(tmpPath, options.absPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  const { width, height } = probeImageDimensions(options.bytes, options.mimeType);
  return {
    path: options.absPath,
    ...(options.relativePath ? { relativePath: options.relativePath } : {}),
    mimeType: options.mimeType,
    width,
    height,
    bytes: options.bytes.byteLength,
  };
}
