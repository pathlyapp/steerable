/**
 * LSP base-protocol framing (`Content-Length`-delimited JSON-RPC 2.0 over stdio).
 *
 * Bounds both header and message body byte lengths so a malformed or runaway
 * language server process cannot exhaust host memory.
 */

const HEADER_SEPARATOR = '\r\n\r\n';

/** Maximum allowed byte size of an LSP header block before `\r\n\r\n`. */
export const MAX_LSP_HEADER_BYTES = 64 * 1024;

/** Default maximum allowed byte size of a single JSON-RPC body (8 MiB). */
export const DEFAULT_MAX_LSP_MESSAGE_BYTES = 8 * 1024 * 1024;

export type LspProtocolErrorCode =
  | 'LSP_HEADER_TOO_LARGE'
  | 'LSP_MESSAGE_TOO_LARGE'
  | 'LSP_INVALID_HEADER'
  | 'LSP_INVALID_JSON';

export class LspProtocolError extends Error {
  readonly code: LspProtocolErrorCode;

  constructor(code: LspProtocolErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LspProtocolError';
    this.code = code;
  }
}

/**
 * Encodes a JSON-RPC message into a `Content-Length`-framed UTF-8 buffer.
 */
export function encodeLspMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.byteLength}${HEADER_SEPARATOR}`, 'ascii');
  return Buffer.concat([header, body]);
}

function parseContentLength(headerText: string): number {
  for (const rawLine of headerText.split('\r\n')) {
    const colon = rawLine.indexOf(':');
    if (colon < 0) continue;
    const key = rawLine.slice(0, colon).trim().toLowerCase();
    if (key !== 'content-length') continue;
    const value = Number(rawLine.slice(colon + 1).trim());
    if (!Number.isInteger(value) || value < 0) {
      throw new LspProtocolError(
        'LSP_INVALID_HEADER',
        `Invalid Content-Length header in LSP stream: ${JSON.stringify(rawLine)}`,
      );
    }
    return value;
  }
  throw new LspProtocolError(
    'LSP_INVALID_HEADER',
    `Missing Content-Length header in LSP stream: ${JSON.stringify(headerText)}`,
  );
}

/**
 * Streaming decoder for `Content-Length`-framed LSP messages.
 */
export class LspMessageDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxMessageBytes: number;

  constructor(maxMessageBytes: number = DEFAULT_MAX_LSP_MESSAGE_BYTES) {
    this.maxMessageBytes = maxMessageBytes;
  }

  /**
   * Feeds a raw stdout byte chunk and returns all complete JSON-RPC messages.
   */
  push(chunk: Buffer): unknown[] {
    if (chunk.byteLength === 0) return [];
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];

    for (;;) {
      const separatorIdx = this.buffer.indexOf(HEADER_SEPARATOR);
      if (separatorIdx < 0) {
        if (this.buffer.byteLength > MAX_LSP_HEADER_BYTES) {
          this.buffer = Buffer.alloc(0);
          throw new LspProtocolError(
            'LSP_HEADER_TOO_LARGE',
            `LSP header exceeded ${MAX_LSP_HEADER_BYTES} bytes without terminator`,
          );
        }
        break;
      }
      if (separatorIdx > MAX_LSP_HEADER_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new LspProtocolError(
          'LSP_HEADER_TOO_LARGE',
          `LSP header exceeded ${MAX_LSP_HEADER_BYTES} bytes`,
        );
      }

      const headerText = this.buffer.toString('ascii', 0, separatorIdx);
      const contentLength = parseContentLength(headerText);
      if (contentLength > this.maxMessageBytes) {
        this.buffer = Buffer.alloc(0);
        throw new LspProtocolError(
          'LSP_MESSAGE_TOO_LARGE',
          `LSP message length ${contentLength} exceeds ${this.maxMessageBytes} bytes`,
        );
      }

      const bodyStart = separatorIdx + HEADER_SEPARATOR.length;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.byteLength < bodyEnd) {
        break;
      }

      const bodyText = this.buffer.toString('utf8', bodyStart, bodyEnd);
      this.buffer = this.buffer.subarray(bodyEnd);
      try {
        messages.push(JSON.parse(bodyText));
      } catch (err) {
        throw new LspProtocolError(
          'LSP_INVALID_JSON',
          `LSP message body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }

    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
