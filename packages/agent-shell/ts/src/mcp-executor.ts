import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
  type StreamableHTTPReconnectionOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { redactSubprocessText } from './env-sanitizer.js';
import { mcpOAuthManager, type McpOAuthConfig } from './mcp-oauth.js';

// In ESM there is no `__filename` global; use the module URL to seed a local
// CommonJS require() so we can `require.resolve()` MCP server packages that
// ship as CJS (npx -y <pkg> targets, e.g. apple-notes-mcp).
const localRequire = createRequire(import.meta.url);

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 单次 MCP 请求（initialize 握手 / listTools / callTool）的超时。
 * SDK 默认 60s 太短：`npx -y <pkg>` 首次运行要从 npm registry 下载包，
 * 国内网络或走代理时 60s 内完不成握手，报 "MCP error -32001: Request
 * timed out"（2026-07-31 用户实测遇到）。放宽到 3 分钟覆盖冷启动下载。
 */
const MCP_REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
export const MAX_MCP_SERVER_TOOLS = 64;
export const MAX_MCP_SERVER_RESOURCES = 128;
export const MAX_MCP_SERVER_PROMPTS = 64;
export const MAX_MCP_RESOURCE_READ_BYTES = 128 * 1024;
const CONNECT_RETRY_DELAYS_MS = [0, 250, 1_000] as const;
const DEFAULT_RECONNECTION: StreamableHTTPReconnectionOptions = {
  initialReconnectionDelay: 500,
  maxReconnectionDelay: 30_000,
  reconnectionDelayGrowFactor: 2,
  maxRetries: 10,
};

/**
 * 给超时类错误追加可操作的排查提示。独立成纯函数便于单测。
 */
export function withMcpTroubleshootHint(message: string): string {
  if (!/timed?\s*out|超时|-32001/i.test(message)) return message;
  return (
    `${message}。若为首次启动该服务：npx/uvx 需要现场下载包，可能较慢——` +
    `可先在终端手动执行一次相同命令预热缓存，或为 npm 配置国内镜像源 ` +
    `(npm config set registry https://registry.npmmirror.com)，之后重试"测试连接"。`
  );
}

const COMMAND_HINTS: Record<string, string> = {
  npx: '请安装 Node.js (https://nodejs.org)',
  node: '请安装 Node.js (https://nodejs.org)',
  uvx: '请安装 uv (https://docs.astral.sh/uv)',
  uv: '请安装 uv (https://docs.astral.sh/uv)',
  python: '请安装 Python (https://python.org)',
  python3: '请安装 Python (https://python.org)',
};

function commandExists(cmd: string): boolean {
  try {
    const which = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(which, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function tryResolveBundled(config: StdioMcpServerConfig): StdioMcpServerConfig | null {
  if (config.command !== 'npx') return null;
  const args = config.args ?? [];
  const yIdx = args.indexOf('-y');
  if (yIdx === -1 || yIdx + 1 >= args.length) return null;
  const pkgName = args[yIdx + 1];
  const extraArgs = args.slice(yIdx + 2);

  try {
    const entryPath = localRequire.resolve(pkgName);
    return {
      transport: 'stdio',
      command: process.execPath,
      args: [entryPath, ...extraArgs],
      env: { ...config.env },
      cwd: config.cwd,
    };
  } catch {
    return null;
  }
}

export interface StdioMcpServerConfig {
  transport: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface StreamableHttpMcpServerConfig {
  transport: 'streamable-http';
  url: string;
  /** Non-sensitive literal headers. Authorization must come from an env reference or OAuth 2.1. */
  headers?: Record<string, string>;
  /** Header name -> environment variable name. */
  headersFromEnv?: Record<string, string>;
  bearerTokenEnvVar?: string;
  reconnect?: Partial<StreamableHTTPReconnectionOptions>;
  oauth?: McpOAuthConfig;
  oauthServerId?: string;
  oauthUserDataDir?: string;
  oauthMasterKey?: Buffer;
}

export type McpServerConfig = StdioMcpServerConfig | StreamableHttpMcpServerConfig;
export type LegacyMcpServerConfig = Omit<StdioMcpServerConfig, 'transport'>;

interface ToolSchema {
  name: string;
  inputSchema?: { properties?: Record<string, { type?: string }> };
}

interface PoolEntry {
  client: Client;
  transport: Transport;
  httpTransport?: StreamableHTTPClientTransport;
  lastUsed: number;
  key: string;
  toolSchemas: Map<string, ToolSchema>;
  /**
   * Count of calls currently in flight on this connection. `evictIdle()`
   * skips any entry with `inflight > 0` — without this, `lastUsed` was
   * stamped when a call *started*, so a single tool call running longer
   * than `IDLE_TIMEOUT_MS` (e.g. a slow MCP server or a long-running task)
   * looked "idle" to the 60s sweep and got `closeEntry()`'d out from under
   * the in-flight request, killing it with a connection-closed error.
   */
  inflight: number;
  listeners: Set<(tools: ListedTool[]) => void>;
  unavailableListeners: Set<(error: string) => void>;
  syncChain: Promise<void>;
}

export interface ListedTool {
  name: string;
  description: string;
  inputSchema?: unknown;
}

export interface ListedMcpResource {
  uri: string;
  name: string;
  title?: string;
  description: string;
  mimeType?: string;
  size?: number;
}

export interface ReadMcpResourceResult {
  success: boolean;
  uri?: string;
  mimeType?: string;
  text?: string;
  bytes?: number;
  truncated?: boolean;
  error?: string;
}

export interface ListedMcpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface ListedMcpPrompt {
  name: string;
  title?: string;
  description: string;
  arguments: ListedMcpPromptArgument[];
}

export interface McpPromptMessageItem {
  role: 'user' | 'assistant';
  text: string;
}

export interface GetMcpPromptResult {
  success: boolean;
  description?: string;
  messages?: McpPromptMessageItem[];
  renderedText?: string;
  truncated?: boolean;
  error?: string;
}

function clipRedactedUtf8(
  rawText: string,
  maxBytes = MAX_MCP_RESOURCE_READ_BYTES,
): { text: string; bytes: number; truncated: boolean } {
  const cap = Number.isFinite(maxBytes)
    ? Math.max(256, Math.min(MAX_MCP_RESOURCE_READ_BYTES, Math.floor(maxBytes)))
    : MAX_MCP_RESOURCE_READ_BYTES;
  const clean = redactSubprocessText(rawText);
  const buf = Buffer.from(clean, 'utf8');
  if (buf.byteLength <= cap) {
    return { text: clean, bytes: buf.byteLength, truncated: false };
  }
  let end = cap;
  // Back off incomplete trailing UTF-8 multibyte sequence so decoding never emits U+FFFD.
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  if (end > 0 && buf[end - 1]! >= 0b1100_0000) {
    const lead = buf[end - 1]!;
    const expectedLen =
      (lead & 0b1111_1000) === 0b1111_0000
        ? 4
        : (lead & 0b1111_0000) === 0b1110_0000
          ? 3
          : 2;
    if (cap - (end - 1) < expectedLen) {
      end -= 1;
    }
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, bytes: end, truncated: true };
}

function isMethodNotFoundError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === -32601) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /-32601|method not found/i.test(msg);
}

export function resolveHttpHeaders(
  config: StreamableHttpMcpServerConfig,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const headers = { ...(config.headers ?? {}) };
  for (const [header, variable] of Object.entries(config.headersFromEnv ?? {})) {
    const value = env[variable];
    if (!value) throw new Error(`MCP header environment variable "${variable}" is not set`);
    headers[header] = value;
  }
  if (config.bearerTokenEnvVar) {
    const token = env[config.bearerTokenEnvVar];
    if (!token) {
      throw new Error(
        `MCP bearer token environment variable "${config.bearerTokenEnvVar}" is not set`,
      );
    }
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

const MAX_INTERNED_MCP_KEYS = 1024;
const internedMcpConfigKeys = new Map<string, string>();
let nextMcpConfigKeySeq = 0;

export function mcpConfigKey(
  rawConfig: McpServerConfig | LegacyMcpServerConfig,
  env: Record<string, string | undefined> = process.env,
): string {
  const config = normalizeExecutorConfig(rawConfig);
  const material = config.transport === 'stdio'
    ? {
        transport: config.transport,
        command: config.command,
        args: config.args ?? [],
        env: config.env ?? {},
        cwd: config.cwd ?? '',
      }
    : {
        transport: config.transport,
        url: config.url,
        headers: resolveHttpHeaders(config, env),
        reconnect: config.reconnect ?? {},
        oauthEnabled: Boolean(config.oauth?.enabled),
        oauthServerId: config.oauthServerId ?? '',
        oauthClientId: config.oauth?.clientId ?? '',
        oauthScope: config.oauth?.scope ?? '',
      };
  const serialized = JSON.stringify(material);
  const existing = internedMcpConfigKeys.get(serialized);
  if (existing) return existing;
  if (internedMcpConfigKeys.size >= MAX_INTERNED_MCP_KEYS) {
    const oldest = internedMcpConfigKeys.keys().next().value;
    if (oldest !== undefined) internedMcpConfigKeys.delete(oldest);
  }
  const assigned = `mcp-conn-${++nextMcpConfigKeySeq}`;
  internedMcpConfigKeys.set(serialized, assigned);
  return assigned;
}

function normalizeExecutorConfig(
  config: McpServerConfig | LegacyMcpServerConfig,
): McpServerConfig {
  return 'transport' in config ? config : { ...config, transport: 'stdio' };
}

/**
 * Pure eviction predicate, split out so it's unit-testable without spinning
 * up a real MCP child process (`McpExecutor` isn't otherwise exported —
 * everything else about it talks to a real stdio transport).
 */
export function shouldEvictMcpConnection(
  entry: { lastUsed: number; inflight: number },
  now: number,
  idleTimeoutMs: number,
): boolean {
  if (entry.inflight > 0) return false;
  return now - entry.lastUsed > idleTimeoutMs;
}

function startupError(config: McpServerConfig, message: string): string {
  const prefix =
    config.transport === 'stdio' ? 'MCP server startup failed' : 'MCP HTTP connection failed';
  return config.transport === 'stdio'
    ? withMcpTroubleshootHint(`${prefix}: ${message}`)
    : `${prefix}: ${message}`;
}

function parseHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid MCP HTTP URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('MCP HTTP URL must use http or https');
  }
  if (url.username || url.password) {
    throw new Error('MCP HTTP URL must not contain credentials');
  }
  return url;
}

function sameOriginFetch(origin: URL): FetchLike {
  return async (input, init) => {
    let current = new URL(String(input), origin);
    const requestOrigin = current.origin;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const response = await fetch(current, { ...init, redirect: 'manual' });
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      const next = new URL(location, current);
      if (next.origin !== requestOrigin) {
        throw new Error(`MCP HTTP redirect crossed origin: ${requestOrigin} -> ${next.origin}`);
      }
      current = next;
    }
    throw new Error('MCP HTTP redirect limit exceeded');
  };
}

async function connectWithRetry(
  create: () => { client: Client; transport: Transport },
): Promise<{ client: Client; transport: Transport }> {
  let lastError: unknown;
  for (const delayMs of CONNECT_RETRY_DELAYS_MS) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const generation = create();
    try {
      await generation.client.connect(generation.transport, {
        timeout: MCP_REQUEST_TIMEOUT_MS,
      });
      return generation;
    } catch (error) {
      lastError = error;
      try {
        await generation.transport.close();
      } catch {
        // Failed negotiation can leave an already-closed transport.
      }
      if (!isRetryableConnectError(error)) break;
    }
  }
  throw lastError;
}

function isRetryableConnectError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) {
    return error.code !== undefined && [408, 429, 500, 502, 503, 504].includes(error.code);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/401|403|unauthorized|forbidden|invalid|protocol|parse|deserialize/i.test(message)) {
    return false;
  }
  return /408|429|500|502|503|504|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|closed/i.test(message);
}

function coerceArgs(args: Record<string, unknown>, schema: ToolSchema | undefined): Record<string, unknown> {
  if (!schema?.inputSchema?.properties) return args;
  const props = schema.inputSchema.properties;
  const out: Record<string, unknown> = { ...args };
  for (const [key, value] of Object.entries(args)) {
    const expected = props[key]?.type;
    if (expected === 'string' && typeof value !== 'string') {
      out[key] = String(value);
    } else if (expected === 'integer' && typeof value === 'string') {
      const n = parseInt(value, 10);
      if (!isNaN(n)) out[key] = n;
    } else if (expected === 'number' && typeof value === 'string') {
      const n = parseFloat(value);
      if (!isNaN(n)) out[key] = n;
    }
  }
  return out;
}

export interface McpExecutorLike {
  executeTool(
    config: McpServerConfig | LegacyMcpServerConfig,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<{ success: boolean; text?: string; error?: string }>;
  listTools(
    config: McpServerConfig | LegacyMcpServerConfig,
    onChanged?: (tools: ListedTool[]) => void,
    onUnavailable?: (error: string) => void,
  ): Promise<{ success: boolean; tools?: ListedTool[]; error?: string }>;
  listResources?(
    config: McpServerConfig | LegacyMcpServerConfig,
  ): Promise<{ success: boolean; resources?: ListedMcpResource[]; error?: string }>;
  readResource?(
    config: McpServerConfig | LegacyMcpServerConfig,
    uri: string,
    options?: { maxBytes?: number },
  ): Promise<ReadMcpResourceResult>;
  listPrompts?(
    config: McpServerConfig | LegacyMcpServerConfig,
  ): Promise<{ success: boolean; prompts?: ListedMcpPrompt[]; error?: string }>;
  getPrompt?(
    config: McpServerConfig | LegacyMcpServerConfig,
    name: string,
    args?: Record<string, string>,
  ): Promise<GetMcpPromptResult>;
  evictConfig?(config: McpServerConfig | LegacyMcpServerConfig): Promise<void>;
}

export class McpExecutor implements McpExecutorLike {
  private pool = new Map<string, PoolEntry>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.cleanupTimer = setInterval(() => this.evictIdle(), 60_000);
  }

  async executeTool(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
    toolName: string,
    toolArgs: Record<string, unknown>
  ): Promise<{ success: boolean; text?: string; error?: string }> {
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: startupError(config, msg),
      };
    }

    entry.inflight += 1;
    try {
      const coerced = coerceArgs(toolArgs, entry.toolSchemas.get(toolName));
      const result = await entry.client.callTool({ name: toolName, arguments: coerced }, undefined, {
        timeout: MCP_REQUEST_TIMEOUT_MS,
      });
      const textParts: string[] = [];
      if (Array.isArray(result.content)) {
        for (const item of result.content) {
          if (typeof item === 'object' && item !== null && 'text' in item) {
            textParts.push(String((item as { text: unknown }).text));
          }
        }
      }
      const text = redactSubprocessText(textParts.join('\n') || JSON.stringify(result.content));
      if (result.isError) return { success: false, error: text };
      return { success: true, text };
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      const key = mcpConfigKey(config);
      await this.closeEntry(key);
      return { success: false, error: withMcpTroubleshootHint(`Tool execution failed: ${msg}`) };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  async evictConfig(rawConfig: McpServerConfig | LegacyMcpServerConfig): Promise<void> {
    const config = normalizeExecutorConfig(rawConfig);
    try {
      await this.closeEntry(mcpConfigKey(config));
    } catch {
      // Ignore missing env vars when evicting a partially configured server.
    }
  }

  async listResources(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
  ): Promise<{ success: boolean; resources?: ListedMcpResource[]; error?: string }> {
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: startupError(config, msg) };
    }

    entry.inflight += 1;
    try {
      const resources: ListedMcpResource[] = [];
      let cursor: string | undefined;
      do {
        const listing = await entry.client.listResources(
          cursor ? { cursor } : undefined,
          { timeout: MCP_REQUEST_TIMEOUT_MS },
        );
        for (const item of listing.resources ?? []) {
          resources.push({
            uri: item.uri,
            name: redactSubprocessText(item.name || item.uri),
            ...(item.title ? { title: redactSubprocessText(item.title) } : {}),
            description: redactSubprocessText(item.description ?? ''),
            ...(item.mimeType ? { mimeType: item.mimeType } : {}),
            ...(typeof item.size === 'number' ? { size: item.size } : {}),
          });
          if (resources.length >= MAX_MCP_SERVER_RESOURCES) break;
        }
        cursor = resources.length >= MAX_MCP_SERVER_RESOURCES ? undefined : listing.nextCursor;
      } while (cursor);
      return { success: true, resources };
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        return { success: true, resources: [] };
      }
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: `List resources failed: ${msg}` };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  async readResource(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
    uri: string,
    options?: { maxBytes?: number },
  ): Promise<ReadMcpResourceResult> {
    const trimmedUri = uri.trim();
    if (!trimmedUri) {
      return { success: false, error: 'Resource URI is required' };
    }
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: startupError(config, msg) };
    }

    entry.inflight += 1;
    try {
      const res = await entry.client.readResource(
        { uri: trimmedUri },
        { timeout: MCP_REQUEST_TIMEOUT_MS },
      );
      const chunks: string[] = [];
      let mimeType: string | undefined;
      for (const item of res.contents ?? []) {
        if (!mimeType && typeof item.mimeType === 'string') {
          mimeType = item.mimeType;
        }
        if ('text' in item && typeof item.text === 'string') {
          chunks.push(item.text);
        } else if ('blob' in item && typeof item.blob === 'string') {
          const isTextualMime =
            !item.mimeType ||
            item.mimeType.startsWith('text/') ||
            /json|xml|yaml|javascript|typescript|markdown/i.test(item.mimeType);
          if (isTextualMime) {
            chunks.push(Buffer.from(item.blob, 'base64').toString('utf8'));
          } else {
            const approxBytes = Math.floor((item.blob.length * 3) / 4);
            chunks.push(
              `[Binary MCP resource: uri=${trimmedUri}, mimeType=${item.mimeType ?? 'application/octet-stream'}, approxBytes=${approxBytes}]`,
            );
          }
        }
      }
      const clipped = clipRedactedUtf8(chunks.join('\n'), options?.maxBytes);
      return {
        success: true,
        uri: trimmedUri,
        ...(mimeType ? { mimeType } : {}),
        text: clipped.text,
        bytes: clipped.bytes,
        truncated: clipped.truncated,
      };
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: `Read resource failed: ${msg}` };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  async listPrompts(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
  ): Promise<{ success: boolean; prompts?: ListedMcpPrompt[]; error?: string }> {
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: startupError(config, msg) };
    }

    entry.inflight += 1;
    try {
      const prompts: ListedMcpPrompt[] = [];
      let cursor: string | undefined;
      do {
        const listing = await entry.client.listPrompts(
          cursor ? { cursor } : undefined,
          { timeout: MCP_REQUEST_TIMEOUT_MS },
        );
        for (const item of listing.prompts ?? []) {
          prompts.push({
            name: item.name,
            ...(item.title ? { title: redactSubprocessText(item.title) } : {}),
            description: redactSubprocessText(item.description ?? ''),
            arguments: (item.arguments ?? []).map((arg) => ({
              name: arg.name,
              ...(arg.description ? { description: redactSubprocessText(arg.description) } : {}),
              ...(typeof arg.required === 'boolean' ? { required: arg.required } : {}),
            })),
          });
          if (prompts.length >= MAX_MCP_SERVER_PROMPTS) break;
        }
        cursor = prompts.length >= MAX_MCP_SERVER_PROMPTS ? undefined : listing.nextCursor;
      } while (cursor);
      return { success: true, prompts };
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        return { success: true, prompts: [] };
      }
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: `List prompts failed: ${msg}` };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  async getPrompt(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
    name: string,
    args?: Record<string, string>,
  ): Promise<GetMcpPromptResult> {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return { success: false, error: 'Prompt name is required' };
    }
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: startupError(config, msg) };
    }

    entry.inflight += 1;
    try {
      const res = await entry.client.getPrompt(
        { name: trimmedName, ...(args && Object.keys(args).length > 0 ? { arguments: args } : {}) },
        { timeout: MCP_REQUEST_TIMEOUT_MS },
      );
      const messages: McpPromptMessageItem[] = [];
      for (const msg of res.messages ?? []) {
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        const content = msg.content;
        let partText = '';
        if (content && typeof content === 'object') {
          if ('text' in content && typeof content.text === 'string') {
            partText = content.text;
          } else if ('resource' in content && content.resource && typeof content.resource === 'object') {
            const r = content.resource as { uri?: string; text?: string };
            partText = typeof r.text === 'string' ? r.text : `[Resource: ${r.uri ?? 'unknown'}]`;
          } else {
            partText = JSON.stringify(content);
          }
        }
        messages.push({
          role,
          text: clipRedactedUtf8(partText).text,
        });
      }
      const joined = messages
        .map((m) => (messages.length > 1 ? `[${m.role}]\n${m.text}` : m.text))
        .join('\n\n');
      const clipped = clipRedactedUtf8(joined);
      return {
        success: true,
        ...(res.description ? { description: redactSubprocessText(res.description) } : {}),
        messages,
        renderedText: clipped.text,
        truncated: clipped.truncated,
      };
    } catch (err) {
      const msg = redactSubprocessText(err instanceof Error ? err.message : String(err));
      return { success: false, error: `Get prompt failed: ${msg}` };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  async listTools(
    rawConfig: McpServerConfig | LegacyMcpServerConfig,
    onChanged?: (tools: ListedTool[]) => void,
    onUnavailable?: (error: string) => void,
  ): Promise<{ success: boolean; tools?: ListedTool[]; error?: string }> {
    const config = normalizeExecutorConfig(rawConfig);
    let entry: PoolEntry;
    try {
      entry = await this.getOrCreate(config);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: startupError(config, msg) };
    }

    entry.inflight += 1;
    if (onChanged) entry.listeners.add(onChanged);
    if (onUnavailable) entry.unavailableListeners.add(onUnavailable);
    try {
      const tools = await this.refreshEntryTools(entry);
      return {
        success: true,
        tools,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const key = mcpConfigKey(config);
      await this.closeEntry(key);
      return { success: false, error: withMcpTroubleshootHint(`List tools failed: ${msg}`) };
    } finally {
      entry.inflight -= 1;
      entry.lastUsed = Date.now();
    }
  }

  private async getOrCreate(config: McpServerConfig): Promise<PoolEntry> {
    const key = mcpConfigKey(config);
    const existing = this.pool.get(key);
    if (existing) return existing;

    const { client, transport } = await connectWithRetry(() => ({
      transport: this.createTransport(config),
      client: new Client(
        { name: 'agent-shell', version: '1.0.0' },
        { capabilities: {} },
      ),
    }));
    const entry: PoolEntry = {
      client,
      transport,
      httpTransport:
        transport instanceof StreamableHTTPClientTransport ? transport : undefined,
      lastUsed: Date.now(),
      key,
      toolSchemas: new Map(),
      inflight: 0,
      listeners: new Set(),
      unavailableListeners: new Set(),
      syncChain: Promise.resolve(),
    };
    await this.refreshEntryTools(entry);
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        const tools = await this.refreshEntryTools(entry);
        for (const listener of entry.listeners) listener(tools);
      } catch {
        // Preserve the previous generation; a later notification/manual refresh can recover.
      }
    });
    this.pool.set(key, entry);
    client.onclose = () => {
      if (this.pool.get(key) !== entry) return;
      this.pool.delete(key);
      for (const listener of entry.unavailableListeners) {
        listener('MCP connection closed after reconnect attempts were exhausted');
      }
    };
    return entry;
  }

  private createTransport(config: McpServerConfig): Transport {
    if (config.transport === 'stdio') {
      const resolved = tryResolveBundled(config) ?? config;
      if (!commandExists(resolved.command)) {
        const hint =
          COMMAND_HINTS[config.command] || `请确保 ${config.command} 已安装并在 PATH 中`;
        throw new Error(`命令 "${config.command}" 不可用。${hint}`);
      }
      return new StdioClientTransport({
        command: resolved.command,
        args: resolved.args,
        env: { ...process.env, ...(resolved.env ?? {}) } as Record<string, string>,
        cwd: resolved.cwd ?? undefined,
        stderr: 'pipe',
      });
    }
    const url = parseHttpUrl(config.url);
    const headers = resolveHttpHeaders(config);
    const fetchFn = sameOriginFetch(url);
    const useOAuth = Boolean(
      config.oauthServerId &&
        (config.oauth?.enabled ||
          mcpOAuthManager.hasStoredTokens(
            config.oauthServerId,
            config.oauthUserDataDir,
            config.oauthMasterKey,
          )),
    );
    const authProvider = useOAuth
      ? mcpOAuthManager.createRuntimeProvider({
          serverId: config.oauthServerId!,
          serverUrl: url.toString(),
          oauthConfig: config.oauth,
          userDataDir: config.oauthUserDataDir,
          explicitMasterKey: config.oauthMasterKey,
          fetchFn,
        })
      : undefined;
    return new StreamableHTTPClientTransport(url, {
      ...(authProvider ? { authProvider } : {}),
      requestInit: { headers },
      fetch: fetchFn,
      reconnectionOptions: {
        ...DEFAULT_RECONNECTION,
        ...(config.reconnect ?? {}),
      },
    });
  }

  private async refreshEntryTools(entry: PoolEntry): Promise<ListedTool[]> {
    let result: ListedTool[] | undefined;
    const run = entry.syncChain.then(async () => {
      result = await this.fetchEntryTools(entry);
    });
    entry.syncChain = run.catch(() => {});
    await run;
    return result ?? [];
  }

  private async fetchEntryTools(entry: PoolEntry): Promise<ListedTool[]> {
    const tools: ListedTool[] = [];
    let cursor: string | undefined;
    do {
      const listing = await entry.client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: MCP_REQUEST_TIMEOUT_MS },
      );
      for (const tool of listing.tools) {
        tools.push({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
        });
        if (tools.length > MAX_MCP_SERVER_TOOLS) {
          throw new Error(
            `MCP server advertises more than the per-server cap of ${MAX_MCP_SERVER_TOOLS} tools`,
          );
        }
      }
      cursor = listing.nextCursor;
    } while (cursor);
    const nextSchemas = new Map<string, ToolSchema>();
    for (const tool of tools) {
      nextSchemas.set(tool.name, {
        name: tool.name,
        inputSchema: tool.inputSchema as ToolSchema['inputSchema'],
      });
    }
    entry.toolSchemas = nextSchemas;
    return tools;
  }

  private async closeEntry(key: string): Promise<void> {
    const entry = this.pool.get(key);
    if (!entry) return;
    this.pool.delete(key);
    try {
      if (entry.httpTransport?.sessionId) {
        await entry.httpTransport.terminateSession();
      }
    } catch {
      // Session DELETE is advisory; transport closure still must happen.
    }
    try {
      await entry.client.close();
    } catch {
      // An already-closed transport needs no further cleanup.
    }
  }

  /** 关闭连接池中的所有连接（应用退出 / 测试收尾时调用）。 */
  async shutdownAll(): Promise<void> {
    const keys = [...this.pool.keys()];
    await Promise.all(keys.map((key) => this.closeEntry(key)));
  }

  private evictIdle(): void {
    const now = Date.now();
    for (const [key, entry] of this.pool) {
      if (shouldEvictMcpConnection(entry, now, IDLE_TIMEOUT_MS)) {
        this.closeEntry(key).catch(() => {});
      }
    }
  }
}

export const mcpExecutor = new McpExecutor();
