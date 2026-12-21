/**
 * Pure LLM-settings defaults/migration logic, split out of `storage/index.ts`
 * so it can be unit-tested without touching `better-sqlite3` / `electron`
 * (importing `storage/index.ts` eagerly constructs a `LocalStore`, which
 * calls `app.getPath()` and loads the Electron-ABI-compiled native module —
 * neither works under plain Node/vitest).
 */

import { createHash, randomBytes } from 'node:crypto';
import { getBrand } from '../brand.js';

/**
 * OpenAI 兼容旗标的宿主覆盖（wire 形状与框架 compat.py 的
 * `OpenAICompatFlags.from_dict` 对齐——camelCase 键、未知键在框架侧
 * fail loud）。字段全部可选：缺省 = 不覆盖，由框架按 baseUrl 主机名
 * 自动探测（PROVIDER_COMPAT_HOSTS）兜底。旗标词汇表由 sidecar 的
 * `compat.describe` RPC 服务化，设置页按它渲染，不在前端硬编码键名。
 */
export interface OpenAICompatOverrides {
  supportsUsageInStreaming?: boolean;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  supportsReasoningEffort?: boolean;
  supportsTemperature?: boolean;
  reasoningDeltaFields?: string[];
  reasoningEchoField?: string;
  supportsForcedToolChoice?: boolean;
  /**
   * thinking 模式下**所有** assistant 消息即使没产出思考，也必须回传
   * reasoning 字段（空串）——DeepSeek 缺键即 400，不只是带 tool_calls 的
   * 轮次；框架按 baseUrl 自动为 api.deepseek.com 打开，这里只是允许设置页
   * 显式覆盖。
   */
  echoEmptyReasoningForToolCalls?: boolean;
  cachedTokensFields?: string[];
  supportsPromptCacheKey?: boolean;
}

export type PreTurnRoutingMode = 'off' | 'auto' | 'on';

export interface AntiHallucinationPolicy {
  enableRouting: boolean;
  enableDeferred: boolean;
  enableGrounding: boolean;
  enableNarration: boolean;
  groundingMode: 'always' | 'heuristic' | 'off';
}

/**
 * 厂商参数预制（框架 llm.presets）的宿主选择。缺省 / `{enabled: true}` =
 * 自动：框架按 baseUrl 主机名 + 模型名匹配注册表，填充厂商文档最优的
 * temperature/top_p/top_k 等（显式请求字段永远优先）；`enabled: false` =
 * 整层关闭；`override` = 钉死一条显式预制（设置页从 sidecar 的
 * `presets.describe` 选条目）。wire 形状与框架 `ProviderPreset.from_dict`
 * 对齐——camelCase 键、未知键在框架侧 fail loud。
 */
export interface ProviderPresetOverride {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  extraBody?: Record<string, unknown>;
}

export interface ProviderPresetsChoice {
  enabled?: boolean;
  override?: ProviderPresetOverride;
}

export type LlmProvider =
  | 'ollama'
  | 'openai-compat'
  | 'anthropic'
  | 'google'
  | 'openai-responses';

export interface LlmSettings {
  provider: LlmProvider;
  /**
   * 设置页选中的服务商目录 id（deepseek / anthropic / custom 等）。
   * 缺省时由 baseUrl 主机名回推。只影响表单回显，不进 sidecar wire。
   */
  vendorId?: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** 缺省 = 自动：命中厂商预制时用预制值，否则不下发（厂商服务端默认）。 */
  temperature?: number;
  systemPrompt?: string;
  maxTotalTokens?: number;
  /** 见 OpenAICompatOverrides；仅 openai-compat provider 生效。 */
  compat?: OpenAICompatOverrides;
  /** 见 ProviderPresetsChoice；仅 openai-compat / openai-responses 生效。 */
  presets?: ProviderPresetsChoice;
  /**
   * 回合前工具路由分类器开关。默认 `'off'`（前沿模型自行选工具，不烧额外首轮分类）；
   * `'auto'` 仅对本机 Ollama/loopback 小模型开启；`'on'` 强制开启。
   */
  preTurnRouting?: PreTurnRoutingMode;
  /** 可选：指定本连接用于轻量辅助任务（路由/审查）的副连接 id。 */
  helperConnectionId?: string;
  /**
   * 本地命令（local_exec_shell）的默认超时（秒）。不设 = 用内置默认
   * （headless 30s / 可见终端 60s）。带 "gui" 的启动命令不受它限制——
   * 超时后按"已启动、仍在运行"处理，见 local-executor.isGuiLaunchCommand。
   */
  execTimeoutSeconds?: number;
}

function factoryPromptForBrand(): string {
  const { agentName, tagline } = getBrand();
  return `你是 ${agentName}，${tagline}，优先给出可执行建议并在需要时调用本地工具。`;
}

export const DEFAULT_SYSTEM_PROMPT = factoryPromptForBrand();

/** 匹配模块载入时或产品注册后的完整默认值；已更名的产品在自己的迁移中识别旧品牌。 */
export function isLegacyFactorySystemPrompt(prompt: string | undefined): boolean {
  return !!prompt && (prompt === DEFAULT_SYSTEM_PROMPT || prompt === factoryPromptForBrand());
}

// ─── Per-provider 预设 ──────────────────────────────────────────────────────
// 每套预设描述"用户切到该 provider 时一组合理的开箱即用值"。两套预设地位
// 对等——挑哪个当 first-install 默认由下面 DEFAULT_LLM_SETTINGS 显式声明。
//
// 前端设置页的服务商列表由 sidecar catalog.describe 提供；这里只保留
// 切 provider 时的连接缺省。

// OpenAI 兼容预设：指向 DeepSeek 官方 API。API Key 默认留空——不再打包
// 内置 key：打包进客户端 = 任何拿到 .exe 的人都能解出来，且 key 过期后
// 新用户开箱即 401（0.0.35 事故）。新用户由设置页引导填自己的 key。
export const OPENAI_COMPAT_DEFAULTS: LlmSettings = {
  provider: 'openai-compat',
  vendorId: 'deepseek',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com',
  // temperature 缺省 = 自动：命中厂商预制（llm.presets）时用厂商文档最优
  // 值，未命中则不下发。设置页可切手动。
  // systemPrompt 缺省：由 00-identity 与技能系统按当前智能体/产品品牌动态拼装，
  // 仅当用户在设置页显式填写全局覆盖时才落库。
  maxTotalTokens: 60000,
};

// DeepSeek 官方 API 已下线的旧出厂默认模型，启动时静默迁到当前官方默认模型。
export const RETIRED_DEEPSEEK_DEFAULT_MODEL = 'deepseek-chat';

/** 已存设置是否仍停留在 DeepSeek 官方端点已下线的旧默认模型。 */
export function llmSettingsCarryRetiredDeepSeekModel(s: LlmSettings): boolean {
  return (
    s.provider === 'openai-compat' &&
    s.model === RETIRED_DEEPSEEK_DEFAULT_MODEL &&
    hostnameOf(s.baseUrl ?? OPENAI_COMPAT_DEFAULTS.baseUrl) === 'api.deepseek.com'
  );
}

// 0.0.35 及之前打包进客户端的内置 DeepSeek key 已作废。只保留不可逆
// SHA-256 指纹用于清理老安装；公开源码和新客户端不再携带原始凭据。
export const EXPIRED_BAKED_API_KEY_SHA256 =
  '5b761efc05315a24cb86e83a8a9e50fa773d3dc33a8ece4713faeae20ccd75e4';

export function apiKeyMatchesFingerprint(
  apiKey: string | undefined,
  sha256: string,
): boolean {
  return !!apiKey && createHash('sha256').update(apiKey).digest('hex') === sha256;
}

/** 已存设置是否还挂着作废的出厂内置 key。 */
export function llmSettingsCarryExpiredBakedKey(s: LlmSettings): boolean {
  return apiKeyMatchesFingerprint(s.apiKey, EXPIRED_BAKED_API_KEY_SHA256);
}

// Ollama 预设：用户切到 Ollama provider 时的默认连接参数（指向本机默认端口
// + 常用的 llama3.1:8b 镜像）。同时也充当"判断老安装是否还停留在出厂 Ollama
// 配置"的迁移指纹——见 llmSettingsMatchOllamaDefaults。
export const OLLAMA_DEFAULTS: LlmSettings = {
  provider: 'ollama',
  vendorId: 'ollama',
  model: 'llama3.1:8b',
  baseUrl: 'http://127.0.0.1:11434',
  maxTotalTokens: 60000,
};

const BARE_PROVIDER_DEFAULTS: LlmSettings = {
  provider: 'openai-compat',
  model: '',
  maxTotalTokens: 60000,
};

export function sanitizeLlmProvider(raw: unknown): LlmProvider {
  if (
    raw === 'ollama' ||
    raw === 'openai-compat' ||
    raw === 'anthropic' ||
    raw === 'google' ||
    raw === 'openai-responses'
  ) {
    return raw;
  }
  return 'openai-compat';
}

export function sanitizeVendorId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const id = raw.trim();
  return id || undefined;
}

export interface ProductLlmConfig {
  provider?: string;
  vendorId?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  temperature?: number;
  maxTotalTokens?: number;
}

/**
 * `settings.llm` 关掉后，产品必须声明 `llm.model`。密钥优先 product.apiKey，
 * 其次 `apiKeyEnv` 指向的环境变量，再回落已存 key（升级前用户填过的）。
 */
export function resolveLockedLlmSettings(
  value: unknown,
  env: Record<string, string | undefined> = {},
  persisted: LlmSettings | null = null,
): LlmSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('[product-llm] settings.llm is off; product.json must declare llm');
  }
  const raw = value as Record<string, unknown>;
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model) {
    throw new Error('[product-llm] llm.model is required when settings.llm is off');
  }
  const fromProduct =
    typeof raw.apiKey === 'string' && raw.apiKey.trim() ? raw.apiKey.trim() : undefined;
  const envName = typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv.trim() : '';
  const fromEnv = envName ? env[envName]?.trim() || undefined : undefined;
  const fromPersisted = persisted?.apiKey?.trim() || undefined;
  return mergeLlmSettings({
    provider: sanitizeLlmProvider(raw.provider ?? persisted?.provider ?? 'openai-compat'),
    vendorId: sanitizeVendorId(raw.vendorId),
    model,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : persisted?.baseUrl,
    apiKey: fromProduct || fromEnv || fromPersisted,
    temperature: typeof raw.temperature === 'number' ? raw.temperature : undefined,
    maxTotalTokens:
      typeof raw.maxTotalTokens === 'number' ? raw.maxTotalTokens : persisted?.maxTotalTokens,
    execTimeoutSeconds: persisted?.execTimeoutSeconds,
  });
}

/** Sidecar `agent.chat.stream` 的 provider 字段。 */
export function sidecarWireProvider(provider: LlmProvider): string {
  switch (provider) {
    case 'ollama':
      return 'ollama';
    case 'anthropic':
      return 'anthropic';
    case 'google':
      return 'google';
    case 'openai-responses':
      return 'openai-responses';
    default:
      return 'openai_compat';
  }
}

export function usesOpenAiCompatExtras(provider: LlmProvider): boolean {
  return provider === 'openai-compat' || provider === 'openai-responses';
}

/** Ollama OpenAI 兼容面在 /v1；本机设置存的是 daemon 根路径。 */
export function listingBaseUrl(provider: LlmProvider, baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (provider === 'ollama' && !trimmed.endsWith('/v1')) {
    return `${trimmed}/v1`;
  }
  return trimmed;
}

/** The vendor listing URL sidecar will GET (must match gateway_catalog.listing_request). */
export function vendorModelsListUrl(provider: LlmProvider, baseUrl: string): string {
  const base = listingBaseUrl(provider, baseUrl) ?? baseUrl.replace(/\/+$/, '');
  if (provider === 'anthropic') {
    return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
  }
  if (provider === 'google') {
    if (base.endsWith('/models')) return base;
    if (base.includes('/v1beta')) return `${base}/models`;
    return `${base}/v1beta/models`;
  }
  return `${base}/models`;
}

// 全新安装的出厂默认。当前选 OpenAI 兼容（DeepSeek）—— Windows 用户大多没装
// 过 Ollama，开箱用云端 API 失败率最低。
export const DEFAULT_LLM_SETTINGS: LlmSettings = OPENAI_COMPAT_DEFAULTS;

// 用作迁移指纹：老安装用户停留在出厂 Ollama 默认（从未改过任何一项），新
// 版本启动时静默迁移到新默认。任意一项被改过就视为"用户已自定义"，不动。
//
// 之前漏了 maxTotalTokens：只要 provider/model/baseUrl/apiKey/temperature/
// systemPrompt 都命中出厂值，哪怕用户特意把 maxTotalTokens 调大/调小过，也
// 会被这次静默迁移覆盖回默认值——这里补齐，让指纹覆盖 LlmSettings 的全部字段。
export function llmSettingsMatchOllamaDefaults(s: LlmSettings): boolean {
  return (
    s.provider === OLLAMA_DEFAULTS.provider &&
    s.model === OLLAMA_DEFAULTS.model &&
    s.baseUrl === OLLAMA_DEFAULTS.baseUrl &&
    !s.apiKey &&
    // 0.3 是出厂默认改为"自动"之前的遗留值：当时保存过的安装会把 0.3
    // 持久化下来，指纹必须继续认它，否则老用户丢失静默迁移。
    (s.temperature === undefined || s.temperature === null || s.temperature === 0.3) &&
    (!s.systemPrompt || isLegacyFactorySystemPrompt(s.systemPrompt)) &&
    (s.maxTotalTokens === OLLAMA_DEFAULTS.maxTotalTokens ||
      s.maxTotalTokens === undefined ||
      s.maxTotalTokens === null)
  );
}

/**
 * Merge a (possibly partial-looking, but typed as complete) incoming
 * `LlmSettings` against the preset for *its own* `provider`, not always
 * against the OpenAI-compat/DeepSeek preset.
 *
 * Previously `setLlmSettings` always merged against
 * `{...DEFAULT_LLM_SETTINGS, ...settings}` (`DEFAULT_LLM_SETTINGS` ==
 * `OPENAI_COMPAT_DEFAULTS`). Switching the provider to Ollama without
 * explicitly clearing `apiKey` left the baked-in DeepSeek key sitting in the
 * merged Ollama settings, since a key that's simply absent from `settings`
 * doesn't shadow the spread base — it silently falls through to whatever
 * `apiKey` the base object happens to carry.
 */
export function mergeLlmSettings(settings: LlmSettings): LlmSettings {
  const base =
    settings.provider === 'ollama'
      ? OLLAMA_DEFAULTS
      : settings.provider === 'openai-compat'
        ? OPENAI_COMPAT_DEFAULTS
        : { ...BARE_PROVIDER_DEFAULTS, provider: settings.provider };
  const merged = { ...base, ...settings };
  if (!settings.vendorId) merged.vendorId = base.vendorId;
  return merged;
}

// ─── 凭据解析 ────────────────────────────────────────────────────────────────

/** 环境变量里找到的 key，或配置里存的 key；`not_required` = 本地提供方。 */
export type ApiKeySource =
  | { kind: 'config' }
  | { kind: 'env'; name: string }
  | { kind: 'not_required' }
  | { kind: 'missing' };

export interface ResolvedApiKey {
  key: string | null;
  source: ApiKeySource;
  /** 当前提供方按顺序会检查的环境变量名，用于提示文案。 */
  envNames: readonly string[];
}

/**
 * 环境变量名按提供方声明；openai-compat 的主机区分 DeepSeek 与 OpenAI，
 * 其他网关按先后顺序取第一个有值的。
 */
const PROVIDER_API_KEY_ENV: Record<LlmProvider, readonly string[]> = {
  'openai-compat': ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'OPENAI_COMPAT_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY'],
  'openai-responses': ['OPENAI_API_KEY'],
  ollama: [],
};

const VENDOR_API_KEY_ENV: Record<string, readonly string[]> = {
  deepseek: ['DEEPSEEK_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  'alibaba-cn': ['DASHSCOPE_API_KEY'],
  'moonshotai-cn': ['MOONSHOT_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  zhipuai: ['ZHIPU_API_KEY'],
  groq: ['GROQ_API_KEY'],
  xai: ['XAI_API_KEY'],
  lmstudio: ['LMSTUDIO_API_KEY'],
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

function hostnameOf(baseUrl: string | undefined): string {
  if (!baseUrl) return '';
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopback(baseUrl: string | undefined): boolean {
  const host = hostnameOf(baseUrl);
  return host.length > 0 && LOOPBACK_HOSTS.has(host);
}

/**
 * Environment variables consulted for this provider and vendor, in order.
 *
 * @returns Variable names; empty when the provider runs locally and needs no key.
 */
export function apiKeyEnvNames(settings: Pick<LlmSettings, 'provider' | 'vendorId' | 'baseUrl'>): readonly string[] {
  if (settings.provider === 'ollama' || isLoopback(settings.baseUrl)) return [];
  const vendor = settings.vendorId?.trim().toLowerCase();
  const fromVendor = vendor ? VENDOR_API_KEY_ENV[vendor] : undefined;
  if (fromVendor) return fromVendor;
  if (settings.provider === 'openai-compat') {
    // A custom gateway keeps the general list; the vendor entry (above) wins
    // when the settings name one.
    return PROVIDER_API_KEY_ENV['openai-compat'];
  }
  return PROVIDER_API_KEY_ENV[settings.provider] ?? [];
}

/**
 * Resolves the credential for one turn: stored settings first, then the
 * provider's environment variables.
 *
 * An environment key never reaches storage, so `config get apiKey` can report
 * where a working key came from without copying it into the database.
 *
 * @param settings Current LLM settings.
 * @param env Environment to read; defaults to `process.env`.
 * @returns The key and its source.
 */
export function resolveApiKey(
  settings: Pick<LlmSettings, 'provider' | 'vendorId' | 'baseUrl' | 'apiKey'>,
  env: Record<string, string | undefined> = process.env,
): ResolvedApiKey {
  const stored = settings.apiKey?.trim();
  if (stored) return { key: stored, source: { kind: 'config' }, envNames: apiKeyEnvNames(settings) };
  const envNames = apiKeyEnvNames(settings);
  if (envNames.length === 0) return { key: null, source: { kind: 'not_required' }, envNames };
  for (const name of envNames) {
    const value = env[name]?.trim();
    if (value) return { key: value, source: { kind: 'env', name }, envNames };
  }
  return { key: null, source: { kind: 'missing' }, envNames };
}

/**
 * Applies {@link resolveApiKey} to a settings object.
 *
 * @returns Settings whose `apiKey` is the resolved key (absent when none).
 */
export function withResolvedApiKey(
  settings: LlmSettings,
  env: Record<string, string | undefined> = process.env,
): LlmSettings {
  const resolved = resolveApiKey(settings, env);
  const { apiKey: _stored, ...rest } = settings;
  return resolved.key ? { ...rest, apiKey: resolved.key } : rest;
}

/**
 * Masks a key for display: the first three and last four characters survive.
 *
 * @param key The credential, or null/undefined when none is configured.
 * @returns Display text: `sk-…a1b2`, `…12`, or an empty string.
 */
export function maskApiKey(key: string | null | undefined): string {
  const value = key?.trim() ?? '';
  if (!value) return '';
  if (value.length < 12) return `…${value.slice(-2)}`;
  return `${value.slice(0, 3)}…${value.slice(-4)}`;
}

const COMPAT_BOOL_KEYS = [
  'supportsUsageInStreaming',
  'supportsReasoningEffort',
  'supportsTemperature',
  'supportsForcedToolChoice',
  'echoEmptyReasoningForToolCalls',
  'supportsPromptCacheKey',
] as const;

export function sanitizePreTurnRouting(raw: unknown): PreTurnRoutingMode | undefined {
  if (raw === 'off' || raw === 'auto' || raw === 'on') return raw;
  return undefined;
}

function isLoopbackBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * 解析连接对应的反幻觉钩子策略。
 *
 * - `preTurnRouting` 缺省为 `'off'`：前沿模型自行选工具，避免每轮额外烧一次
 *   无缓存分类调用；
 * - `'auto'` 仅对本机 Ollama / loopback 小模型开启路由分类；
 * - `'on'` 始终开启；
 * - `groundingMode` 默认 `'heuristic'`：仅在用户提问含数据查询意图时审查。
 */
export function resolveAntiHallucinationPolicy(
  settings: Pick<LlmSettings, 'provider' | 'baseUrl' | 'preTurnRouting' | 'compat'>,
): AntiHallucinationPolicy {
  const mode = settings.preTurnRouting ?? 'off';
  const forcedToolChoiceDisabled = settings.compat?.supportsForcedToolChoice === false;
  const enableRouting = forcedToolChoiceDisabled
    ? false
    : mode === 'on'
      ? true
      : mode === 'auto'
        ? settings.provider === 'ollama' || isLoopbackBaseUrl(settings.baseUrl)
        : false;
  return {
    enableRouting,
    enableDeferred: true,
    enableGrounding: true,
    enableNarration: true,
    groundingMode: 'heuristic',
  };
}
const COMPAT_LIST_KEYS = ['reasoningDeltaFields', 'cachedTokensFields'] as const;
const COMPAT_STRING_KEYS = ['reasoningEchoField'] as const;

/**
 * 把设置页/POST 体里的 compat 载荷收敛成合法的 `OpenAICompatOverrides`：
 * 只保留框架 `from_dict` 认识的键、按旗标种类校正类型，空数组与非法值
 * 丢弃（缺省 = 不覆盖）。框架侧对未知键 fail loud，这里先收敛一遍，
 * 让设置页的旧版本载荷不会因为框架新增旗标而报错。
 */
export function sanitizeCompatOverrides(input: unknown): OpenAICompatOverrides | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const out: OpenAICompatOverrides = {};
  for (const key of COMPAT_BOOL_KEYS) {
    if (typeof record[key] === 'boolean') out[key] = record[key] as boolean;
  }
  if (record.maxTokensField === 'max_tokens' || record.maxTokensField === 'max_completion_tokens') {
    out.maxTokensField = record.maxTokensField;
  }
  for (const key of COMPAT_LIST_KEYS) {
    const value = record[key];
    if (Array.isArray(value)) {
      const list = value.map((v) => String(v).trim()).filter(Boolean);
      if (list.length > 0) out[key] = list;
    }
  }
  for (const key of COMPAT_STRING_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 把设置页/POST 体里的 presets 载荷收敛成合法的 `ProviderPresetsChoice`：
 * 与 sanitizeCompatOverrides 同一纪律——只保留框架 `ProviderPreset.from_dict`
 * 认识的键、按类型校正，非法值丢弃（缺省 = 自动匹配）。框架侧对未知键
 * fail loud，这里先收敛一遍。
 */
export function sanitizePresetsChoice(input: unknown): ProviderPresetsChoice | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const out: ProviderPresetsChoice = {};
  if (typeof record.enabled === 'boolean') out.enabled = record.enabled;
  if (record.override && typeof record.override === 'object' && !Array.isArray(record.override)) {
    const raw = record.override as Record<string, unknown>;
    const override: ProviderPresetOverride = {};
    if (typeof raw.temperature === 'number') override.temperature = raw.temperature;
    if (typeof raw.topP === 'number') override.topP = raw.topP;
    if (typeof raw.maxTokens === 'number') override.maxTokens = raw.maxTokens;
    if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort) {
      override.reasoningEffort = raw.reasoningEffort;
    }
    if (raw.extraBody && typeof raw.extraBody === 'object' && !Array.isArray(raw.extraBody)) {
      override.extraBody = raw.extraBody as Record<string, unknown>;
    }
    if (Object.keys(override).length > 0) out.override = override;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ─── 多连接信封 ─────────────────────────────────────────────────────────────
// 库里的 `llm_settings` 从一份扁平设置改为信封。扁平 JSON 仍能读：包成一条
// id 固定的连接，这样同一次安装在写回之前反复读取得到同一个 id。

/** 从旧的单份设置包出来的那条连接。写回之前 id 保持不变。 */
export const LEGACY_CONNECTION_ID = 'llmconn_legacy';

/** 出厂信封里那条 DeepSeek 连接。 */
export const FACTORY_CONNECTION_ID = 'llmconn_default';

export interface LlmConnection {
  id: string;
  vendorId?: string;
  provider: LlmProvider;
  /** 空字符串视为没有。缺省时界面用服务商目录里的名称。 */
  label?: string;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTotalTokens?: number;
  compat?: OpenAICompatOverrides;
  presets?: ProviderPresetsChoice;
  preTurnRouting?: PreTurnRoutingMode;
  helperConnectionId?: string;
  /** 关闭后不出现在聊天的模型选择里，也不能当默认。 */
  enabled: boolean;
}

export interface ModelCatalogSyncSettings {
  autoUpdate?: boolean;
  sourceUrl?: string;
}

export type CapabilityKind =
  | 'chat'
  | 'image_gen'
  | 'vision'
  | 'helper'
  | 'tts'
  | 'asr'
  | 'video_gen'
  | 'embedding';

export type VisionProtocol =
  | 'auto'
  | 'openai-vision'
  | 'anthropic-vision'
  | 'gemini-vision';

export interface VisionCapabilityBinding {
  enabled: boolean;
  mode?: 'follow_chat' | 'custom';
  connectionId?: string;
  model?: string;
  protocol?: VisionProtocol;
}

export type ImageGenProtocol =
  | 'auto'
  | 'openai-images'
  | 'gemini-native'
  | 'openai-chat-image';

export type ImageGenAspectRatio = 'auto' | '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
export type ImageGenQuality = 'auto' | 'standard' | 'high';
export type ImageGenOutputFormat = 'png' | 'jpeg' | 'webp';

export interface ImageGenDefaults {
  aspectRatio?: ImageGenAspectRatio;
  size?: string;
  quality?: ImageGenQuality;
  outputFormat?: ImageGenOutputFormat;
  count?: number;
}

export interface ImageGenCapabilityBinding {
  enabled: boolean;
  connectionId: string;
  model: string;
  protocol?: ImageGenProtocol;
  defaults?: ImageGenDefaults;
}

export interface HelperCapabilityBinding {
  mode: 'follow_chat' | 'custom';
  connectionId?: string;
  model?: string;
}

export type EmbeddingProtocol =
  | 'auto'
  | 'openai-embeddings'
  | 'gemini-embeddings'
  | 'ollama-embeddings';

export interface EmbeddingCapabilityBinding {
  enabled: boolean;
  connectionId: string;
  model: string;
  protocol?: EmbeddingProtocol;
  dimensions?: number;
}

export type AsrProtocol =
  | 'auto'
  | 'openai-audio-transcriptions'
  | 'gemini-audio';

export interface AsrCapabilityBinding {
  enabled: boolean;
  connectionId: string;
  model: string;
  protocol?: AsrProtocol;
  language?: string;
}

export type TtsProtocol = 'auto' | 'openai-audio-speech';
export type TtsOutputFormat = 'mp3' | 'wav' | 'opus' | 'aac';

export interface TtsCapabilityBinding {
  enabled: boolean;
  connectionId: string;
  model: string;
  protocol?: TtsProtocol;
  voice?: string;
  outputFormat?: TtsOutputFormat;
}

export interface LlmCapabilitiesConfig {
  imageGen?: ImageGenCapabilityBinding;
  vision?: VisionCapabilityBinding;
  helper?: HelperCapabilityBinding;
  embedding?: EmbeddingCapabilityBinding;
  asr?: AsrCapabilityBinding;
  tts?: TtsCapabilityBinding;
  /** Unknown future capability slots pass through verbatim on read/write. */
  [extra: string]: unknown;
}

export interface LlmSettingsDocument {
  systemPrompt?: string;
  execTimeoutSeconds?: number;
  catalogSync?: ModelCatalogSyncSettings;
  defaultConnectionId: string;
  connections: LlmConnection[];
  capabilities?: LlmCapabilitiesConfig;
}

/** 新建连接的 id。只保证唯一，改名和改 Key 都不换。 */
export function createLlmConnectionId(): string {
  return `llmconn_${randomBytes(9).toString('base64url')}`;
}

/** 全新安装的信封：一条启用的 DeepSeek 连接，Key 为空。 */
export function factoryLlmSettingsDocument(): LlmSettingsDocument {
  return {
    defaultConnectionId: FACTORY_CONNECTION_ID,
    connections: [
      {
        id: FACTORY_CONNECTION_ID,
        vendorId: OPENAI_COMPAT_DEFAULTS.vendorId,
        provider: OPENAI_COMPAT_DEFAULTS.provider,
        model: OPENAI_COMPAT_DEFAULTS.model,
        baseUrl: OPENAI_COMPAT_DEFAULTS.baseUrl,
        maxTotalTokens: OPENAI_COMPAT_DEFAULTS.maxTotalTokens,
        enabled: true,
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalTimeout(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

function connectionFromRecord(raw: Record<string, unknown>, id: string): LlmConnection | null {
  const model = optionalText(raw.model);
  if (!model) return null;
  const connection: LlmConnection = {
    id,
    provider: sanitizeLlmProvider(raw.provider),
    model,
    enabled: raw.enabled !== false,
  };
  const vendorId = sanitizeVendorId(raw.vendorId);
  if (vendorId) connection.vendorId = vendorId;
  const label = optionalText(raw.label);
  if (label) connection.label = label;
  const baseUrl = optionalText(raw.baseUrl);
  if (baseUrl) connection.baseUrl = baseUrl;
  const apiKey = optionalText(raw.apiKey);
  if (apiKey) connection.apiKey = apiKey;
  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    connection.temperature = raw.temperature;
  }
  if (typeof raw.maxTotalTokens === 'number' && Number.isFinite(raw.maxTotalTokens)) {
    connection.maxTotalTokens = raw.maxTotalTokens;
  }
  const compat = sanitizeCompatOverrides(raw.compat);
  if (compat) connection.compat = compat;
  const presets = sanitizePresetsChoice(raw.presets);
  if (presets) connection.presets = presets;
  const preTurnRouting = sanitizePreTurnRouting(raw.preTurnRouting);
  if (preTurnRouting) connection.preTurnRouting = preTurnRouting;
  const helperConnectionId = optionalText(raw.helperConnectionId);
  if (helperConnectionId) connection.helperConnectionId = helperConnectionId;
  return connection;
}

function sanitizeCatalogSyncSettings(raw: unknown): ModelCatalogSyncSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ModelCatalogSyncSettings = {};
  if (typeof raw.autoUpdate === 'boolean') {
    out.autoUpdate = raw.autoUpdate;
  }
  const sourceUrl = optionalText(raw.sourceUrl);
  if (sourceUrl) {
    out.sourceUrl = sourceUrl;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const IMAGE_GEN_PROTOCOLS: ReadonlySet<string> = new Set([
  'auto',
  'openai-images',
  'gemini-native',
  'openai-chat-image',
]);
const VISION_PROTOCOLS: ReadonlySet<string> = new Set([
  'auto',
  'openai-vision',
  'anthropic-vision',
  'gemini-vision',
]);
const EMBEDDING_PROTOCOLS: ReadonlySet<string> = new Set([
  'auto',
  'openai-embeddings',
  'gemini-embeddings',
  'ollama-embeddings',
]);
const ASR_PROTOCOLS: ReadonlySet<string> = new Set([
  'auto',
  'openai-audio-transcriptions',
  'gemini-audio',
]);
const TTS_PROTOCOLS: ReadonlySet<string> = new Set(['auto', 'openai-audio-speech']);
const TTS_OUTPUT_FORMATS: ReadonlySet<string> = new Set(['mp3', 'wav', 'opus', 'aac']);
const IMAGE_GEN_ASPECTS: ReadonlySet<string> = new Set([
  'auto',
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
]);
const IMAGE_GEN_QUALITIES: ReadonlySet<string> = new Set(['auto', 'standard', 'high']);
const IMAGE_GEN_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp']);

function sanitizeImageGenDefaults(raw: unknown): ImageGenDefaults | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ImageGenDefaults = {};
  if (typeof raw.aspectRatio === 'string' && IMAGE_GEN_ASPECTS.has(raw.aspectRatio)) {
    out.aspectRatio = raw.aspectRatio as ImageGenAspectRatio;
  }
  const size = optionalText(raw.size);
  if (size) out.size = size;
  if (typeof raw.quality === 'string' && IMAGE_GEN_QUALITIES.has(raw.quality)) {
    out.quality = raw.quality as ImageGenQuality;
  }
  if (typeof raw.outputFormat === 'string' && IMAGE_GEN_FORMATS.has(raw.outputFormat)) {
    out.outputFormat = raw.outputFormat as ImageGenOutputFormat;
  }
  if (typeof raw.count === 'number' && Number.isFinite(raw.count)) {
    out.count = Math.max(1, Math.min(4, Math.floor(raw.count)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeImageGenBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
): ImageGenCapabilityBinding | undefined {
  if (!isRecord(raw)) return undefined;
  const connectionId = optionalText(raw.connectionId);
  const model = optionalText(raw.model);
  if (!connectionId || !model || !connectionMap.has(connectionId)) return undefined;
  const out: ImageGenCapabilityBinding = {
    enabled: raw.enabled !== false,
    connectionId,
    model,
  };
  if (typeof raw.protocol === 'string' && IMAGE_GEN_PROTOCOLS.has(raw.protocol)) {
    out.protocol = raw.protocol as ImageGenProtocol;
  }
  const defaults = sanitizeImageGenDefaults(raw.defaults);
  if (defaults) out.defaults = defaults;
  return out;
}

function sanitizeHelperBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
  defaultConnection: LlmConnection | undefined,
): HelperCapabilityBinding | undefined {
  if (isRecord(raw)) {
    if (raw.mode === 'follow_chat') {
      return { mode: 'follow_chat' };
    }
    if (raw.mode === 'custom') {
      const connectionId = optionalText(raw.connectionId);
      if (connectionId && connectionMap.has(connectionId)) {
        const target = connectionMap.get(connectionId)!;
        const model = optionalText(raw.model) ?? target.model;
        return { mode: 'custom', connectionId, model };
      }
      return { mode: 'follow_chat' };
    }
  }
  // Legacy projection: map defaultConnection.helperConnectionId into capabilities.helper.
  const legacyId = defaultConnection?.helperConnectionId;
  if (legacyId && connectionMap.has(legacyId)) {
    const target = connectionMap.get(legacyId)!;
    return { mode: 'custom', connectionId: legacyId, model: target.model };
  }
  return undefined;
}

function sanitizeVisionBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
): VisionCapabilityBinding | undefined {
  if (!isRecord(raw)) return undefined;
  const rawMode =
    raw.mode === 'follow_chat' || raw.mode === 'custom'
      ? raw.mode
      : optionalText(raw.connectionId)
        ? 'custom'
        : 'follow_chat';
  const protocol =
    typeof raw.protocol === 'string' && VISION_PROTOCOLS.has(raw.protocol)
      ? (raw.protocol as VisionProtocol)
      : undefined;
  if (rawMode === 'custom') {
    const connectionId = optionalText(raw.connectionId);
    if (!connectionId || !connectionMap.has(connectionId)) return undefined;
    const target = connectionMap.get(connectionId)!;
    const model = optionalText(raw.model) ?? target.model;
    return {
      enabled: raw.enabled !== false,
      mode: 'custom',
      connectionId,
      model,
      ...(protocol ? { protocol } : {}),
    };
  }
  const model = optionalText(raw.model);
  return {
    enabled: raw.enabled !== false,
    mode: 'follow_chat',
    ...(model ? { model } : {}),
    ...(protocol ? { protocol } : {}),
  };
}

function sanitizeEmbeddingBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
): EmbeddingCapabilityBinding | undefined {
  if (!isRecord(raw)) return undefined;
  const connectionId = optionalText(raw.connectionId);
  const model = optionalText(raw.model);
  if (!connectionId || !model || !connectionMap.has(connectionId)) return undefined;
  const out: EmbeddingCapabilityBinding = {
    enabled: raw.enabled !== false,
    connectionId,
    model,
  };
  if (typeof raw.protocol === 'string' && EMBEDDING_PROTOCOLS.has(raw.protocol)) {
    out.protocol = raw.protocol as EmbeddingProtocol;
  }
  if (
    typeof raw.dimensions === 'number' &&
    Number.isFinite(raw.dimensions) &&
    raw.dimensions > 0
  ) {
    out.dimensions = Math.floor(raw.dimensions);
  }
  return out;
}

function sanitizeAsrBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
): AsrCapabilityBinding | undefined {
  if (!isRecord(raw)) return undefined;
  const connectionId = optionalText(raw.connectionId);
  const model = optionalText(raw.model);
  if (!connectionId || !model || !connectionMap.has(connectionId)) return undefined;
  const out: AsrCapabilityBinding = {
    enabled: raw.enabled !== false,
    connectionId,
    model,
  };
  if (typeof raw.protocol === 'string' && ASR_PROTOCOLS.has(raw.protocol)) {
    out.protocol = raw.protocol as AsrProtocol;
  }
  const language = optionalText(raw.language);
  if (language) out.language = language;
  return out;
}

function sanitizeTtsBinding(
  raw: unknown,
  connectionMap: ReadonlyMap<string, LlmConnection>,
): TtsCapabilityBinding | undefined {
  if (!isRecord(raw)) return undefined;
  const connectionId = optionalText(raw.connectionId);
  const model = optionalText(raw.model);
  if (!connectionId || !model || !connectionMap.has(connectionId)) return undefined;
  const out: TtsCapabilityBinding = {
    enabled: raw.enabled !== false,
    connectionId,
    model,
  };
  if (typeof raw.protocol === 'string' && TTS_PROTOCOLS.has(raw.protocol)) {
    out.protocol = raw.protocol as TtsProtocol;
  }
  const voice = optionalText(raw.voice);
  if (voice) out.voice = voice;
  if (typeof raw.outputFormat === 'string' && TTS_OUTPUT_FORMATS.has(raw.outputFormat)) {
    out.outputFormat = raw.outputFormat as TtsOutputFormat;
  }
  return out;
}

function sanitizeCapabilities(
  raw: unknown,
  connections: readonly LlmConnection[],
  defaultConnectionId: string,
): LlmCapabilitiesConfig | undefined {
  const connectionMap = new Map(connections.map((c) => [c.id, c]));
  const defaultConnection = connectionMap.get(defaultConnectionId);
  const out: LlmCapabilitiesConfig = {};

  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (
        key === 'imageGen' ||
        key === 'vision' ||
        key === 'helper' ||
        key === 'embedding' ||
        key === 'asr' ||
        key === 'tts'
      ) {
        continue;
      }
      if (value !== undefined) out[key] = value;
    }
    const imageGen = sanitizeImageGenBinding(raw.imageGen, connectionMap);
    if (imageGen) out.imageGen = imageGen;
    const vision = sanitizeVisionBinding(raw.vision, connectionMap);
    if (vision) out.vision = vision;
    const embedding = sanitizeEmbeddingBinding(raw.embedding, connectionMap);
    if (embedding) out.embedding = embedding;
    const asr = sanitizeAsrBinding(raw.asr, connectionMap);
    if (asr) out.asr = asr;
    const tts = sanitizeTtsBinding(raw.tts, connectionMap);
    if (tts) out.tts = tts;
  }

  const helper = sanitizeHelperBinding(
    isRecord(raw) ? raw.helper : undefined,
    connectionMap,
    defaultConnection,
  );
  if (helper) out.helper = helper;

  return Object.keys(out).length > 0 ? out : undefined;
}

function documentGlobals(
  raw: Record<string, unknown>,
): Pick<LlmSettingsDocument, 'systemPrompt' | 'execTimeoutSeconds' | 'catalogSync'> {
  const systemPrompt = optionalText(raw.systemPrompt);
  const execTimeoutSeconds = optionalTimeout(raw.execTimeoutSeconds);
  const catalogSync = sanitizeCatalogSyncSettings(raw.catalogSync);
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(execTimeoutSeconds ? { execTimeoutSeconds } : {}),
    ...(catalogSync ? { catalogSync } : {}),
  };
}

/**
 * 把库里的 JSON、扁平旧设置或调用方交来的信封收成满足不变量的文档。
 *
 * 至少一条连接。默认 id 指向一条启用的连接；全部关闭时打开第一条并当作默认。
 * 重复 id 保留第一条。没有 `model` 的连接丢掉。清洗后一条不剩则用出厂信封。
 */
export function normalizeLlmSettingsDocument(input: unknown): LlmSettingsDocument {
  if (!isRecord(input)) return factoryLlmSettingsDocument();
  const globals = documentGlobals(input);
  const connections: LlmConnection[] = [];
  if (Array.isArray(input.connections)) {
    const seen = new Set<string>();
    for (const item of input.connections) {
      if (!isRecord(item)) continue;
      const id = optionalText(item.id);
      if (!id || seen.has(id)) continue;
      const connection = connectionFromRecord(item, id);
      if (!connection) continue;
      seen.add(id);
      connections.push(connection);
    }
  } else if (typeof input.provider === 'string' || typeof input.model === 'string') {
    const connection = connectionFromRecord(input, LEGACY_CONNECTION_ID);
    if (connection) {
      connection.enabled = true;
      connections.push(connection);
    }
  }
  if (connections.length === 0) {
    return { ...factoryLlmSettingsDocument(), ...globals };
  }
  if (!connections.some((connection) => connection.enabled)) {
    connections[0] = { ...connections[0], enabled: true };
  }
  const requested = optionalText(input.defaultConnectionId);
  const requestedConnection = requested
    ? connections.find((connection) => connection.id === requested && connection.enabled)
    : undefined;
  const fallback = connections.find((connection) => connection.enabled);
  const defaultConnectionId = requestedConnection?.id ?? fallback?.id ?? connections[0].id;
  const capabilities = sanitizeCapabilities(input.capabilities, connections, defaultConnectionId);
  return {
    ...globals,
    defaultConnectionId,
    connections,
    ...(capabilities ? { capabilities } : {}),
  };
}

/**
 * 列出引用了某条供应商连接的全部能力槽位（供删除前影响提示使用）。
 */
export function findCapabilityReferences(
  document: LlmSettingsDocument,
  connectionId: string,
): CapabilityKind[] {
  const normalized = normalizeLlmSettingsDocument(document);
  const refs: CapabilityKind[] = [];
  if (normalized.defaultConnectionId === connectionId) {
    refs.push('chat');
  }
  if (normalized.capabilities?.imageGen?.connectionId === connectionId) {
    refs.push('image_gen');
  }
  if (
    normalized.capabilities?.vision?.mode === 'custom' &&
    normalized.capabilities.vision.connectionId === connectionId
  ) {
    refs.push('vision');
  }
  if (
    normalized.capabilities?.helper?.mode === 'custom' &&
    normalized.capabilities.helper.connectionId === connectionId
  ) {
    refs.push('helper');
  }
  if (normalized.capabilities?.embedding?.connectionId === connectionId) {
    refs.push('embedding');
  }
  if (normalized.capabilities?.asr?.connectionId === connectionId) {
    refs.push('asr');
  }
  if (normalized.capabilities?.tts?.connectionId === connectionId) {
    refs.push('tts');
  }
  return refs;
}

/**
 * 删除指定供应商连接并自动解绑所有依赖它的能力槽位，确保不留下悬空引用。
 */
export function removeConnectionWithCleanup(
  document: LlmSettingsDocument,
  connectionId: string,
): LlmSettingsDocument {
  const normalized = normalizeLlmSettingsDocument(document);
  const remaining = normalized.connections
    .filter((item) => item.id !== connectionId)
    .map((item) =>
      item.helperConnectionId === connectionId
        ? (() => {
            const { helperConnectionId: _dropped, ...rest } = item;
            return rest;
          })()
        : item,
    );
  const nextCapabilities: LlmCapabilitiesConfig | undefined = normalized.capabilities
    ? { ...normalized.capabilities }
    : undefined;
  if (nextCapabilities?.imageGen?.connectionId === connectionId) {
    delete nextCapabilities.imageGen;
  }
  if (
    nextCapabilities?.vision?.mode === 'custom' &&
    nextCapabilities.vision.connectionId === connectionId
  ) {
    delete nextCapabilities.vision;
  }
  if (
    nextCapabilities?.helper?.mode === 'custom' &&
    nextCapabilities.helper.connectionId === connectionId
  ) {
    nextCapabilities.helper = { mode: 'follow_chat' };
  }
  if (nextCapabilities?.embedding?.connectionId === connectionId) {
    delete nextCapabilities.embedding;
  }
  if (nextCapabilities?.asr?.connectionId === connectionId) {
    delete nextCapabilities.asr;
  }
  if (nextCapabilities?.tts?.connectionId === connectionId) {
    delete nextCapabilities.tts;
  }
  return normalizeLlmSettingsDocument({
    ...normalized,
    connections: remaining,
    ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
  });
}

/**
 * 解析当前已启用的图像生成能力绑定及其目标连接；未配置或停用时返回 null。
 */
export function resolveImageGenBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: ImageGenCapabilityBinding; connection: LlmConnection } | null {
  if (!document) return null;
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.imageGen;
  if (!binding || !binding.enabled) return null;
  const connection = normalized.connections.find((c) => c.id === binding.connectionId);
  if (!connection) return null;
  return { binding, connection };
}

/**
 * 解析当前已启用的多模态视觉质检能力绑定及其目标连接；未配置或停用时返回 null。
 */
export function resolveVisionBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: VisionCapabilityBinding; connection: LlmConnection; model: string } | null {
  if (!document) return null;
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.vision;
  if (!binding || !binding.enabled) return null;
  const mode = binding.mode ?? (binding.connectionId ? 'custom' : 'follow_chat');
  if (mode === 'custom') {
    const connection = normalized.connections.find((c) => c.id === binding.connectionId);
    if (!connection) return null;
    return {
      binding,
      connection,
      model: binding.model ?? connection.model,
    };
  }
  const defaultConn =
    normalized.connections.find((c) => c.id === normalized.defaultConnectionId) ??
    normalized.connections[0];
  if (!defaultConn) return null;
  return {
    binding,
    connection: defaultConn,
    model: binding.model ?? defaultConn.model,
  };
}

/**
 * 解析当前轻量辅助模型能力绑定。
 */
export function resolveHelperBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: HelperCapabilityBinding; connection: LlmConnection | null } {
  if (!document) return { binding: { mode: 'follow_chat' }, connection: null };
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.helper ?? { mode: 'follow_chat' };
  if (binding.mode === 'custom' && binding.connectionId) {
    const connection = normalized.connections.find((c) => c.id === binding.connectionId) ?? null;
    if (connection) return { binding, connection };
  }
  return { binding: { mode: 'follow_chat' }, connection: null };
}

export function resolveEmbeddingBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: EmbeddingCapabilityBinding; connection: LlmConnection } | null {
  if (!document) return null;
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.embedding;
  if (!binding || !binding.enabled) return null;
  const connection = normalized.connections.find((c) => c.id === binding.connectionId);
  if (!connection) return null;
  return { binding, connection };
}

export function resolveAsrBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: AsrCapabilityBinding; connection: LlmConnection } | null {
  if (!document) return null;
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.asr;
  if (!binding || !binding.enabled) return null;
  const connection = normalized.connections.find((c) => c.id === binding.connectionId);
  if (!connection) return null;
  return { binding, connection };
}

export function resolveTtsBinding(
  document: LlmSettingsDocument | null | undefined,
): { binding: TtsCapabilityBinding; connection: LlmConnection } | null {
  if (!document) return null;
  const normalized = normalizeLlmSettingsDocument(document);
  const binding = normalized.capabilities?.tts;
  if (!binding || !binding.enabled) return null;
  const connection = normalized.connections.find((c) => c.id === binding.connectionId);
  if (!connection) return null;
  return { binding, connection };
}

/**
 * 把一条启用的连接和信封上的全局项收成 sidecar 仍接受的扁平设置。
 *
 * `connectionId` 缺失、未启用或不存在时用默认连接。
 */
export function resolveConnectionSettings(
  document: LlmSettingsDocument,
  connectionId?: string,
): LlmSettings {
  const normalized = normalizeLlmSettingsDocument(document);
  const requested = connectionId
    ? normalized.connections.find((connection) => connection.id === connectionId && connection.enabled)
    : undefined;
  const connection =
    requested ??
    normalized.connections.find((item) => item.id === normalized.defaultConnectionId) ??
    normalized.connections[0];
  const settings: LlmSettings = {
    provider: connection.provider,
    model: connection.model,
  };
  if (connection.vendorId) settings.vendorId = connection.vendorId;
  if (connection.baseUrl) settings.baseUrl = connection.baseUrl;
  if (connection.apiKey) settings.apiKey = connection.apiKey;
  if (connection.temperature !== undefined) settings.temperature = connection.temperature;
  if (connection.maxTotalTokens !== undefined) settings.maxTotalTokens = connection.maxTotalTokens;
  if (connection.compat) settings.compat = connection.compat;
  if (connection.presets) settings.presets = connection.presets;
  if (connection.preTurnRouting) settings.preTurnRouting = connection.preTurnRouting;
  if (connection.helperConnectionId) settings.helperConnectionId = connection.helperConnectionId;
  if (normalized.systemPrompt) settings.systemPrompt = normalized.systemPrompt;
  if (normalized.execTimeoutSeconds) settings.execTimeoutSeconds = normalized.execTimeoutSeconds;
  return settings;
}

/**
 * 用一份扁平设置更新默认连接，其它连接保持原样。
 *
 * 命令行的 login / config set 仍提交扁平对象。缺省的 Key 会清掉默认连接上的
 * Key，和原先整份覆盖时的行为一致。
 */
export function patchDefaultConnection(
  document: LlmSettingsDocument,
  flat: LlmSettings,
): LlmSettingsDocument {
  const normalized = normalizeLlmSettingsDocument(document);
  const connections = normalized.connections.map((connection) => {
    if (connection.id !== normalized.defaultConnectionId) return connection;
    const next: LlmConnection = {
      ...connection,
      provider: sanitizeLlmProvider(flat.provider || connection.provider),
      model: optionalText(flat.model) || connection.model,
      enabled: true,
    };
    const vendorId = sanitizeVendorId(flat.vendorId);
    if (vendorId) next.vendorId = vendorId;
    else delete next.vendorId;
    const baseUrl = optionalText(flat.baseUrl);
    if (baseUrl) next.baseUrl = baseUrl;
    else delete next.baseUrl;
    const apiKey = optionalText(flat.apiKey);
    if (apiKey) next.apiKey = apiKey;
    else delete next.apiKey;
    if (typeof flat.temperature === 'number' && Number.isFinite(flat.temperature)) {
      next.temperature = flat.temperature;
    } else {
      delete next.temperature;
    }
    if (typeof flat.maxTotalTokens === 'number' && Number.isFinite(flat.maxTotalTokens)) {
      next.maxTotalTokens = flat.maxTotalTokens;
    } else {
      delete next.maxTotalTokens;
    }
    const compat = sanitizeCompatOverrides(flat.compat);
    if (compat) next.compat = compat;
    else delete next.compat;
    const presets = sanitizePresetsChoice(flat.presets);
    if (presets) next.presets = presets;
    else delete next.presets;
    const preTurnRouting = sanitizePreTurnRouting(flat.preTurnRouting);
    if (preTurnRouting) next.preTurnRouting = preTurnRouting;
    else delete next.preTurnRouting;
    const helperConnectionId = optionalText(flat.helperConnectionId);
    if (helperConnectionId) next.helperConnectionId = helperConnectionId;
    else delete next.helperConnectionId;
    return next;
  });
  return normalizeLlmSettingsDocument({
    systemPrompt: optionalText(flat.systemPrompt),
    execTimeoutSeconds: flat.execTimeoutSeconds,
    catalogSync: normalized.catalogSync,
    capabilities: normalized.capabilities,
    defaultConnectionId: normalized.defaultConnectionId,
    connections,
  });
}

/**
 * 启动时要不要把信封写回。
 *
 * 没有记录时种出厂信封。只剩一条从未改过的 Ollama 出厂配置时换成 DeepSeek。
 * 旧版持久化的出厂固定 `systemPrompt` 自动清空（保留用户自己填写的提示词）。
 * 作废的内置 Key 和已下线的 `deepseek-chat` 按连接清理，其它连接不动。
 */
export function startupLlmSettingsDocument(current: LlmSettingsDocument | null): {
  document: LlmSettingsDocument;
  changed: boolean;
} {
  if (!current) return { document: factoryLlmSettingsDocument(), changed: true };
  const normalized = normalizeLlmSettingsDocument(current);
  if (
    normalized.connections.length === 1 &&
    llmSettingsMatchOllamaDefaults(resolveConnectionSettings(normalized))
  ) {
    return { document: factoryLlmSettingsDocument(), changed: true };
  }
  let changed = false;
  let nextSystemPrompt = normalized.systemPrompt;
  if (isLegacyFactorySystemPrompt(nextSystemPrompt)) {
    nextSystemPrompt = undefined;
    changed = true;
  }
  const connections = normalized.connections.map((connection) => {
    let next = connection;
    const probe: LlmSettings = {
      provider: connection.provider,
      model: connection.model,
      ...(connection.baseUrl ? { baseUrl: connection.baseUrl } : {}),
      ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
    };
    if (llmSettingsCarryExpiredBakedKey(probe)) {
      const { apiKey: _dropped, ...rest } = next;
      next = rest;
      changed = true;
    }
    if (llmSettingsCarryRetiredDeepSeekModel({ ...probe, model: next.model })) {
      next = { ...next, model: DEFAULT_LLM_SETTINGS.model };
      changed = true;
    }
    return next;
  });
  if (!changed) return { document: normalized, changed: false };
  return {
    document: normalizeLlmSettingsDocument({
      ...normalized,
      systemPrompt: nextSystemPrompt,
      connections,
    }),
    changed: true,
  };
}
