/**
 * Host-side background ETag incremental sync for the model capability catalog
 * (Phase 29 / R3).
 *
 * Runs exclusively in the Node host (never inside the sandboxed sidecar), so
 * syncing never expands the sidecar's Seatbelt / egress-proxy allow-list and
 * naturally inherits the host's ambient proxy settings.
 *
 * Writes normalized ``catalog_v1`` JSON atomically to
 * ``<userDataDir>/cache/model-catalog.json`` while keeping volatile sync
 * metadata (``etag``, ``checkedAt``, ``lastError``) in a tiny sidecar file
 * ``model-catalog.meta.json`` so ``304 Not Modified`` and failed attempts
 * never touch the main cached catalog.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_CATALOG_SOURCE_URL = 'https://models.dev/api.json';
export const CATALOG_SCHEMA_VERSION = 2;
export const DEFAULT_CATALOG_TTL_HOURS = 24;
export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
export const DEFAULT_CATALOG_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_CATALOG_FAILURE_BACKOFF_MS = 60 * 60 * 1000;
export const DEFAULT_MIN_VALID_MODELS = 1000;
export const DEFAULT_MIN_VALID_PROVIDERS = 20;

const REASONING_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const VALID_REASONING_SET = new Set<string>(REASONING_EFFORT_ORDER);
const VALID_TOOL_FORMATS = new Set<string>(['openai', 'anthropic', 'none']);
const LICENSE_SUMMARY =
  'MIT — derived from https://github.com/anomalyco/models.dev (Copyright (c) 2025 models.dev)';

export type CatalogModelRow =
  | [number, string[], 'openai' | 'anthropic' | 'none', string[]]
  | [number, string[], 'openai' | 'anthropic' | 'none', string[], string[]];
export type CatalogProviderRow = [string | null, string[]];

export interface CatalogV1Payload {
  schemaVersion: 1 | 2;
  generatedAt: string;
  upstreamSha256: string;
  sourceUrl: string | null;
  etag: string | null;
  license?: string;
  models: Record<string, CatalogModelRow>;
  providers: Record<string, CatalogProviderRow>;
}

export interface CatalogSyncMeta {
  etag: string | null;
  sourceUrl: string | null;
  checkedAt: string | null;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
}

export interface ModelCatalogSyncResult {
  outcome: 'updated' | 'not_modified' | 'skipped' | 'failed';
  reason?: string;
  modelCount?: number;
  providerCount?: number;
  generatedAt?: string;
  error?: string;
}

export interface ModelCatalogSyncStatus {
  autoUpdate: boolean;
  autoUpdateLockedByEnv: boolean;
  sourceUrl: string;
  customSourceUrl: string | null;
  ttlHours: number;
  cachePath: string;
  overridesPath: string;
  syncState: 'idle' | 'syncing' | 'error';
  checkedAt: string | null;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  cacheExists: boolean;
  cacheGeneratedAt: string | null;
  cacheModelCount: number | null;
  cacheProviderCount: number | null;
}

export interface ModelCatalogSyncOptions {
  cachePath: string;
  metaPath?: string;
  overridesPath: string;
  getSettings?: () => Promise<{ autoUpdate?: boolean; sourceUrl?: string } | undefined>;
  onUpdated?: (paths: { cachePath: string; overridesPath: string }) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  ttlHours?: number;
  failureBackoffMs?: number;
  minModels?: number;
  minProviders?: number;
  allowHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export function resolveModelCatalogCachePath(
  userDataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.STEERABLE_MODEL_CATALOG_CACHE_PATH?.trim();
  if (override) return override;
  return path.join(userDataDir, 'cache', 'model-catalog.json');
}

export function resolveModelCatalogMetaPath(cachePath: string): string {
  if (/\.json$/i.test(cachePath)) {
    return cachePath.replace(/\.json$/i, '.meta.json');
  }
  return `${cachePath}.meta.json`;
}

export function resolveModelCatalogOverridesPath(
  userDataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.STEERABLE_MODEL_CATALOG_OVERRIDES_PATH?.trim();
  if (override) return override;
  return path.join(userDataDir, 'model-catalog-overrides.json');
}

export function validateCatalogSourceUrl(
  raw: string,
  options?: { allowHttp?: boolean; env?: NodeJS.ProcessEnv },
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Catalog URL must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid catalog URL: ${trimmed}`);
  }
  const allowHttp =
    Boolean(options?.allowHttp) ||
    (options?.env ?? process.env).STEERABLE_MODEL_CATALOG_ALLOW_HTTP === '1';
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (allowHttp || host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return parsed.toString();
    }
    throw new Error('Catalog URL must use https:// (plain http:// is only allowed for localhost)');
  }
  throw new Error(`Disallowed catalog URL protocol: ${parsed.protocol}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeReasoningLevels(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new Error('reasoning_levels must be an array');
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_REASONING_SET.has(item)) {
      throw new Error(`invalid reasoning level: ${String(item)}`);
    }
    seen.add(item);
  }
  return REASONING_EFFORT_ORDER.filter((lv) => seen.has(lv));
}

/**
 * Project raw upstream ``models.dev/api.json`` into canonical ``catalog_v1``.
 * Rules mirror ``scripts/generate_model_catalog.py:build_entries`` verbatim.
 */
export function projectUpstreamModelsDev(
  upstream: unknown,
  meta: {
    generatedAt: string;
    upstreamSha256: string;
    sourceUrl: string;
    etag: string | null;
  },
): CatalogV1Payload {
  if (!isRecord(upstream)) {
    throw new Error('upstream api.json must be a JSON object');
  }
  const models: Record<string, CatalogModelRow> = {};
  const providers: Record<string, CatalogProviderRow> = {};

  for (const providerId of Object.keys(upstream).sort()) {
    const provider = upstream[providerId];
    if (!isRecord(provider)) continue;
    const api = typeof provider.api === 'string' ? provider.api : null;
    const envRaw = Array.isArray(provider.env) ? provider.env : [];
    const env = envRaw.map((e) => String(e)).sort();
    providers[providerId] = [api, env];

    const npm = typeof provider.npm === 'string' ? provider.npm : null;
    const rawModels = isRecord(provider.models) ? provider.models : {};
    for (const modelId of Object.keys(rawModels).sort()) {
      const model = rawModels[modelId];
      if (!isRecord(model)) continue;
      const limit = isRecord(model.limit) ? model.limit : {};
      const modalitiesObj = isRecord(model.modalities) ? model.modalities : {};
      const outputRaw = Array.isArray(modalitiesObj.output) ? modalitiesObj.output : [];
      const outputModalities = outputRaw
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
        .sort();
      const effectiveOutput = outputModalities.length > 0 ? outputModalities : ['text'];
      const hasNonTextOutput = effectiveOutput.some((m) => m !== 'text');

      const rawContext = limit.context;
      let context: number;
      if (typeof rawContext === 'number' && Number.isInteger(rawContext)) {
        context = rawContext;
      } else {
        context = hasNonTextOutput ? 0 : -1;
      }
      if (context < 0 || (context === 0 && !hasNonTextOutput)) {
        continue;
      }
      const inputRaw = Array.isArray(modalitiesObj.input) ? modalitiesObj.input : [];
      const modalities = inputRaw
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
        .sort();
      if (modalities.length === 0) continue;

      const toolCall = Boolean(model.tool_call);
      const toolFormat: 'openai' | 'anthropic' | 'none' = !toolCall
        ? 'none'
        : npm === '@ai-sdk/anthropic'
          ? 'anthropic'
          : 'openai';

      const reasoningValues = new Set<string>();
      if (model.reasoning && Array.isArray(model.reasoning_options)) {
        for (const option of model.reasoning_options) {
          if (isRecord(option) && option.type === 'effort' && Array.isArray(option.values)) {
            for (const v of option.values) {
              reasoningValues.add(String(v));
            }
          }
        }
      }
      const reasoning = REASONING_EFFORT_ORDER.filter((lv) => reasoningValues.has(lv));
      models[`${providerId}/${modelId}`] = [
        context,
        modalities,
        toolFormat,
        [...reasoning],
        effectiveOutput,
      ];
    }
  }

  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    generatedAt: meta.generatedAt,
    upstreamSha256: meta.upstreamSha256,
    sourceUrl: meta.sourceUrl,
    etag: meta.etag,
    license: LICENSE_SUMMARY,
    models,
    providers,
  };
}

export function validateCatalogV1(
  payload: unknown,
  options?: { minModels?: number; minProviders?: number },
): CatalogV1Payload {
  const minModels = options?.minModels ?? DEFAULT_MIN_VALID_MODELS;
  const minProviders = options?.minProviders ?? DEFAULT_MIN_VALID_PROVIDERS;
  if (!isRecord(payload)) {
    throw new Error('catalog payload must be a JSON object');
  }
  if (payload.schemaVersion !== 1 && payload.schemaVersion !== 2) {
    throw new Error(`unsupported schemaVersion: ${String(payload.schemaVersion)}`);
  }
  if (parseIsoMs(payload.generatedAt) === null) {
    throw new Error(`invalid generatedAt: ${String(payload.generatedAt)}`);
  }
  if (typeof payload.upstreamSha256 !== 'string' || !payload.upstreamSha256) {
    throw new Error('upstreamSha256 must be a non-empty string');
  }
  if (!isRecord(payload.models)) {
    throw new Error('models must be an object');
  }
  const modelKeys = Object.keys(payload.models);
  if (modelKeys.length < minModels) {
    throw new Error(`catalog has too few models (${modelKeys.length} < ${minModels})`);
  }
  if (!isRecord(payload.providers)) {
    throw new Error('providers must be an object');
  }
  const providerKeys = Object.keys(payload.providers);
  if (providerKeys.length < minProviders) {
    throw new Error(`catalog has too few providers (${providerKeys.length} < ${minProviders})`);
  }

  const normalizedModels: Record<string, CatalogModelRow> = {};
  for (const key of modelKeys.sort()) {
    if (!key.includes('/')) {
      throw new Error(`invalid model key: ${key}`);
    }
    const row = payload.models[key];
    if (!Array.isArray(row) || (row.length !== 4 && row.length !== 5)) {
      throw new Error(`invalid model row for ${key}`);
    }
    const [context, rawModalities, toolFormat, rawReasoning] = row;
    let outputModalities: string[] | undefined;
    if (row.length === 5) {
      const rawOut = row[4];
      if (!Array.isArray(rawOut) || rawOut.length === 0) {
        throw new Error(`empty output_modalities for ${key}`);
      }
      outputModalities = rawOut
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
        .sort();
      if (outputModalities.length === 0) {
        throw new Error(`empty output_modalities for ${key}`);
      }
    }
    const hasNonTextOutput = (outputModalities ?? ['text']).some((m) => m !== 'text');
    if (
      typeof context !== 'number' ||
      !Number.isInteger(context) ||
      context < 0 ||
      (context === 0 && !hasNonTextOutput)
    ) {
      throw new Error(`invalid context_window for ${key}`);
    }
    if (!Array.isArray(rawModalities) || rawModalities.length === 0) {
      throw new Error(`empty modalities for ${key}`);
    }
    const modalities = rawModalities
      .filter((m): m is string => typeof m === 'string' && m.length > 0)
      .sort();
    if (modalities.length === 0) {
      throw new Error(`empty modalities for ${key}`);
    }
    if (typeof toolFormat !== 'string' || !VALID_TOOL_FORMATS.has(toolFormat)) {
      throw new Error(`invalid tool_format for ${key}: ${String(toolFormat)}`);
    }
    const reasoning = normalizeReasoningLevels(rawReasoning);
    normalizedModels[key] = outputModalities
      ? [context, modalities, toolFormat as 'openai' | 'anthropic' | 'none', reasoning, outputModalities]
      : [context, modalities, toolFormat as 'openai' | 'anthropic' | 'none', reasoning];
  }

  const normalizedProviders: Record<string, CatalogProviderRow> = {};
  for (const providerId of providerKeys.sort()) {
    if (!providerId) throw new Error('empty provider id');
    const row = payload.providers[providerId];
    if (!Array.isArray(row) || row.length !== 2) {
      throw new Error(`invalid provider row for ${providerId}`);
    }
    const [api, rawEnv] = row;
    if (api !== null && typeof api !== 'string') {
      throw new Error(`invalid provider api for ${providerId}`);
    }
    if (!Array.isArray(rawEnv)) {
      throw new Error(`invalid provider env for ${providerId}`);
    }
    const env = rawEnv.filter((e): e is string => typeof e === 'string' && e.length > 0).sort();
    normalizedProviders[providerId] = [api, env];
  }

  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    generatedAt: String(payload.generatedAt),
    upstreamSha256: payload.upstreamSha256,
    sourceUrl: typeof payload.sourceUrl === 'string' ? payload.sourceUrl : null,
    etag: typeof payload.etag === 'string' ? payload.etag : null,
    ...(typeof payload.license === 'string' ? { license: payload.license } : {}),
    models: normalizedModels,
    providers: normalizedProviders,
  };
}

async function readBoundedResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`catalog response exceeds size limit (${declared} > ${maxBytes} bytes)`);
    }
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`catalog response exceeds size limit (${ab.byteLength} > ${maxBytes} bytes)`);
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`catalog response exceeds size limit (${total} > ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  try {
    await fs.writeFile(tmpPath, content, 'utf-8');
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function emptyMeta(): CatalogSyncMeta {
  return {
    etag: null,
    sourceUrl: null,
    checkedAt: null,
    updatedAt: null,
    lastAttemptAt: null,
    lastError: null,
  };
}

export class ModelCatalogSyncService {
  private readonly cachePath: string;
  private readonly metaPath: string;
  private readonly overridesPath: string;
  private readonly getSettings?: ModelCatalogSyncOptions['getSettings'];
  private readonly onUpdated?: ModelCatalogSyncOptions['onUpdated'];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly defaultTtlHours: number;
  private readonly failureBackoffMs: number;
  private readonly minModels: number;
  private readonly minProviders: number;
  private readonly allowHttp: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (message: string) => void;
  private inflight: Promise<ModelCatalogSyncResult> | null = null;

  constructor(options: ModelCatalogSyncOptions) {
    this.cachePath = options.cachePath;
    this.metaPath = options.metaPath ?? resolveModelCatalogMetaPath(options.cachePath);
    this.overridesPath = options.overridesPath;
    this.getSettings = options.getSettings;
    this.onUpdated = options.onUpdated;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_CATALOG_MAX_BYTES;
    this.defaultTtlHours = options.ttlHours ?? DEFAULT_CATALOG_TTL_HOURS;
    this.failureBackoffMs = options.failureBackoffMs ?? DEFAULT_CATALOG_FAILURE_BACKOFF_MS;
    this.minModels = options.minModels ?? DEFAULT_MIN_VALID_MODELS;
    this.minProviders = options.minProviders ?? DEFAULT_MIN_VALID_PROVIDERS;
    this.allowHttp = Boolean(options.allowHttp);
    this.env = options.env ?? process.env;
    this.log = options.log ?? ((msg) => console.info('[model-catalog]', msg));
  }

  private async effectiveConfig(): Promise<{
    autoUpdate: boolean;
    autoUpdateLockedByEnv: boolean;
    sourceUrl: string;
    customSourceUrl: string | null;
    ttlHours: number;
  }> {
    const stored = (await this.getSettings?.()) ?? {};
    const envAuto = this.env.STEERABLE_MODEL_CATALOG_AUTO_UPDATE?.trim().toLowerCase();
    let autoUpdate = stored.autoUpdate !== false;
    let autoUpdateLockedByEnv = false;
    if (envAuto === '0' || envAuto === 'false' || envAuto === 'off') {
      autoUpdate = false;
      autoUpdateLockedByEnv = true;
    } else if (envAuto === '1' || envAuto === 'true' || envAuto === 'on') {
      autoUpdate = true;
      autoUpdateLockedByEnv = true;
    }

    const customSourceUrl = stored.sourceUrl?.trim() || null;
    const envUrl = this.env.STEERABLE_MODEL_CATALOG_URL?.trim() || null;
    const sourceUrl = customSourceUrl || envUrl || DEFAULT_CATALOG_SOURCE_URL;

    const envTtl = Number(this.env.STEERABLE_MODEL_CATALOG_TTL_HOURS);
    const ttlHours =
      Number.isFinite(envTtl) && envTtl > 0 ? envTtl : this.defaultTtlHours;

    return { autoUpdate, autoUpdateLockedByEnv, sourceUrl, customSourceUrl, ttlHours };
  }

  private async readMeta(): Promise<CatalogSyncMeta> {
    try {
      const raw = JSON.parse(await fs.readFile(this.metaPath, 'utf-8')) as unknown;
      if (!isRecord(raw)) return emptyMeta();
      return {
        etag: typeof raw.etag === 'string' ? raw.etag : null,
        sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl : null,
        checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : null,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
        lastAttemptAt: typeof raw.lastAttemptAt === 'string' ? raw.lastAttemptAt : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      };
    } catch {
      return emptyMeta();
    }
  }

  private async writeMeta(meta: CatalogSyncMeta): Promise<void> {
    await atomicWriteFile(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  }

  private async readCacheSummary(): Promise<{
    exists: boolean;
    generatedAt: string | null;
    modelCount: number | null;
    providerCount: number | null;
  }> {
    try {
      const raw = JSON.parse(await fs.readFile(this.cachePath, 'utf-8')) as unknown;
      if (!isRecord(raw) || raw.schemaVersion !== CATALOG_SCHEMA_VERSION) {
        return { exists: false, generatedAt: null, modelCount: null, providerCount: null };
      }
      const models = isRecord(raw.models) ? Object.keys(raw.models).length : null;
      const providers = isRecord(raw.providers) ? Object.keys(raw.providers).length : null;
      return {
        exists: true,
        generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
        modelCount: models,
        providerCount: providers,
      };
    } catch {
      return { exists: false, generatedAt: null, modelCount: null, providerCount: null };
    }
  }

  async getStatus(): Promise<ModelCatalogSyncStatus> {
    const [cfg, meta, cache] = await Promise.all([
      this.effectiveConfig(),
      this.readMeta(),
      this.readCacheSummary(),
    ]);
    return {
      autoUpdate: cfg.autoUpdate,
      autoUpdateLockedByEnv: cfg.autoUpdateLockedByEnv,
      sourceUrl: cfg.sourceUrl,
      customSourceUrl: cfg.customSourceUrl,
      ttlHours: cfg.ttlHours,
      cachePath: this.cachePath,
      overridesPath: this.overridesPath,
      syncState: this.inflight ? 'syncing' : meta.lastError ? 'error' : 'idle',
      checkedAt: meta.checkedAt,
      updatedAt: meta.updatedAt,
      lastAttemptAt: meta.lastAttemptAt,
      lastError: meta.lastError,
      cacheExists: cache.exists,
      cacheGeneratedAt: cache.generatedAt,
      cacheModelCount: cache.modelCount,
      cacheProviderCount: cache.providerCount,
    };
  }

  async maybeSyncInBackground(): Promise<ModelCatalogSyncResult> {
    return await this.sync({ force: false });
  }

  async sync(options?: { force?: boolean }): Promise<ModelCatalogSyncResult> {
    if (this.inflight) {
      return await this.inflight;
    }
    const task = this.runSync(Boolean(options?.force)).finally(() => {
      this.inflight = null;
    });
    this.inflight = task;
    return await task;
  }

  private async runSync(force: boolean): Promise<ModelCatalogSyncResult> {
    const cfg = await this.effectiveConfig();
    if (!force && !cfg.autoUpdate) {
      return { outcome: 'skipped', reason: 'auto_update_disabled' };
    }

    let validatedUrl: string;
    try {
      validatedUrl = validateCatalogSourceUrl(cfg.sourceUrl, {
        allowHttp: this.allowHttp,
        env: this.env,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { outcome: 'failed', error: message };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const meta = await this.readMeta();
    const cacheSummary = await this.readCacheSummary();

    if (!force) {
      const lastAttemptMs = parseIsoMs(meta.lastAttemptAt);
      if (meta.lastError && lastAttemptMs !== null && nowMs - lastAttemptMs < this.failureBackoffMs) {
        return { outcome: 'skipped', reason: 'failure_backoff' };
      }
      const checkedMs = parseIsoMs(meta.checkedAt);
      const ttlMs = cfg.ttlHours * 3600_000;
      if (
        cacheSummary.exists &&
        meta.sourceUrl === validatedUrl &&
        checkedMs !== null &&
        nowMs - checkedMs < ttlMs
      ) {
        return { outcome: 'skipped', reason: 'within_ttl' };
      }
    }

    const headers: Record<string, string> = {
      'User-Agent': 'steerable-model-catalog-sync',
      Accept: 'application/json',
    };
    if (cacheSummary.exists && meta.etag && meta.sourceUrl === validatedUrl) {
      headers['If-None-Match'] = meta.etag;
    }

    try {
      const response = await this.fetchImpl(validatedUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (response.status === 304) {
        await this.writeMeta({
          ...meta,
          sourceUrl: validatedUrl,
          checkedAt: nowIso,
          lastAttemptAt: nowIso,
          lastError: null,
        });
        return {
          outcome: 'not_modified',
          modelCount: cacheSummary.modelCount ?? undefined,
          providerCount: cacheSummary.providerCount ?? undefined,
          generatedAt: cacheSummary.generatedAt ?? undefined,
        };
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }

      const buffer = await readBoundedResponseBuffer(response, this.maxBytes);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const parsed = JSON.parse(buffer.toString('utf-8')) as unknown;
      const responseEtag = response.headers.get('etag');

      const candidate =
        isRecord(parsed) && parsed.schemaVersion === CATALOG_SCHEMA_VERSION
          ? {
              ...parsed,
              sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : validatedUrl,
              etag: responseEtag ?? (typeof parsed.etag === 'string' ? parsed.etag : null),
            }
          : projectUpstreamModelsDev(parsed, {
              generatedAt: nowIso,
              upstreamSha256: sha256,
              sourceUrl: validatedUrl,
              etag: responseEtag,
            });

      const validated = validateCatalogV1(candidate, {
        minModels: this.minModels,
        minProviders: this.minProviders,
      });

      const serialized = `${JSON.stringify(validated)}\n`;
      await atomicWriteFile(this.cachePath, serialized);
      await this.writeMeta({
        etag: validated.etag,
        sourceUrl: validatedUrl,
        checkedAt: nowIso,
        updatedAt: nowIso,
        lastAttemptAt: nowIso,
        lastError: null,
      });

      const modelCount = Object.keys(validated.models).length;
      const providerCount = Object.keys(validated.providers).length;
      this.log(`updated cache (${modelCount} models, ${providerCount} providers) from ${validatedUrl}`);

      await this.onUpdated?.({
        cachePath: this.cachePath,
        overridesPath: this.overridesPath,
      });

      return {
        outcome: 'updated',
        modelCount,
        providerCount,
        generatedAt: validated.generatedAt,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.writeMeta({
        ...meta,
        lastAttemptAt: nowIso,
        lastError: errorMessage,
      }).catch(() => {});
      this.log(`sync failed for ${validatedUrl}: ${errorMessage}`);
      return { outcome: 'failed', error: errorMessage };
    }
  }
}
