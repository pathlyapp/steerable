import { llmService, whenSidecarSupervisor } from '../llm/index.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import {
  factoryLlmSettingsDocument,
  listingBaseUrl,
  normalizeLlmSettingsDocument,
  resolveApiKey,
  resolveAsrBinding,
  resolveEmbeddingBinding,
  resolveHelperBinding,
  resolveImageGenBinding,
  resolveTtsBinding,
  resolveVisionBinding,
  sanitizeLlmProvider,
  sidecarWireProvider,
  vendorModelsListUrl,
  withResolvedApiKey,
  type AsrProtocol,
  type EmbeddingProtocol,
  type ImageGenProtocol,
  type LlmSettingsDocument,
  type TtsOutputFormat,
  type TtsProtocol,
  type VisionProtocol,
} from '../storage/llm-settings.js';
import {
  type AsrService,
  defaultCapabilityRegistry,
  type EmbeddingService,
  type ImageGenService,
  type TtsService,
  type VisionInspectService,
} from '../capabilities/index.js';
import { allowEgressForBaseUrl, getEgressPosture } from '../sidecar/egress-proxy.js';
import { isProductLlmLocked } from '../host-tools-runtime.js';
import { SidecarSupervisor } from '../sidecar/index.js';
import { diagnoseLlmConnection } from './llm-diagnose.js';
import { readLlmAccount } from './llm-account.js';
import { installProductCli } from '../cli-install.js';
import {
  type ModelCatalogSyncService,
  validateCatalogSourceUrl,
} from './model-catalog-sync.js';
import {
  sameSettingsHost,
  toRecord,
  type LocalBackendRequest,
  type LocalBackendResponse,
} from './router-helpers.js';

export interface LlmRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  store: ScopedStore;
  modelCatalogSync: ModelCatalogSyncService;
  imageGenService: ImageGenService;
  visionInspectService: VisionInspectService;
  embeddingService: EmbeddingService;
  asrService: AsrService;
  ttsService: TtsService;
  settingsForConnection: (
    connectionId?: string,
  ) => Promise<ReturnType<typeof withResolvedApiKey>>;
  syncCapabilityFlags: (doc: LlmSettingsDocument) => void;
}

const DISABLED_LICENSE_STATUS = {
  enforced: false,
  state: 'disabled',
  errorCode: null,
  message: null,
  licenseId: null,
  customer: null,
  product: null,
  features: [],
  notBefore: null,
  notAfter: null,
  graceDays: null,
  daysRemaining: null,
  graceDaysRemaining: null,
  maxUsers: null,
  maxConcurrentRuns: null,
  activeConcurrentRuns: 0,
  deploymentId: null,
};

export async function handleLlmHttpRoute(
  ctx: LlmRouteContext,
): Promise<LocalBackendResponse | null> {
  const {
    request,
    method,
    pathname,
    searchParams,
    store,
    modelCatalogSync,
    imageGenService,
    visionInspectService,
    embeddingService,
    asrService,
    ttsService,
    settingsForConnection,
    syncCapabilityFlags,
  } = ctx;

  if (method === 'GET' && pathname === '/api/v2/compat/flags') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { error: 'sidecar 未就绪', flags: [] } };
    }
    try {
      const result = await supervisor.call<{ flags?: unknown[] }>('compat.describe');
      return { status: 200, data: { flags: result.flags ?? [] } };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `compat.describe 失败: ${err instanceof Error ? err.message : String(err)}`,
          flags: [],
        },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/llm/presets') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { error: 'sidecar 未就绪', presets: [] } };
    }
    try {
      const result = await supervisor.call<{ presets?: unknown[] }>('presets.describe');
      return { status: 200, data: { presets: result.presets ?? [] } };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `presets.describe 失败: ${err instanceof Error ? err.message : String(err)}`,
          presets: [],
        },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/llm/presets/resolve') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { error: 'sidecar 未就绪', preset: null } };
    }
    try {
      const result = await supervisor.call<{ preset?: unknown }>('presets.resolve', {
        baseUrl: searchParams.get('baseUrl') ?? undefined,
        model: searchParams.get('model') ?? undefined,
      });
      return { status: 200, data: { preset: result.preset ?? null } };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `presets.resolve 失败: ${err instanceof Error ? err.message : String(err)}`,
          preset: null,
        },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/llm/catalog') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 503, data: { error: 'sidecar 未就绪', providers: [] } };
    }
    try {
      const result = await supervisor.call<{ providers?: unknown[] }>('catalog.describe');
      return { status: 200, data: { providers: result.providers ?? [] } };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `catalog.describe 失败: ${err instanceof Error ? err.message : String(err)}`,
          providers: [],
        },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/llm/catalog/status') {
    const syncStatus = await modelCatalogSync.getStatus();
    let runtimeStatus: Record<string, unknown> | null = null;
    const supervisor = await whenSidecarSupervisor();
    if (supervisor) {
      try {
        runtimeStatus = await supervisor.call<Record<string, unknown>>(
          'catalog.status',
          null,
          { timeoutMs: 5_000 },
        );
      } catch {
        runtimeStatus = null;
      }
    }
    return {
      status: 200,
      data: {
        source: runtimeStatus?.source ?? (syncStatus.cacheExists ? 'cache' : 'bundled'),
        generatedAt:
          (typeof runtimeStatus?.generatedAt === 'string' ? runtimeStatus.generatedAt : null) ??
          syncStatus.cacheGeneratedAt,
        modelCount:
          (typeof runtimeStatus?.modelCount === 'number' ? runtimeStatus.modelCount : null) ??
          syncStatus.cacheModelCount,
        providerCount:
          (typeof runtimeStatus?.providerCount === 'number'
            ? runtimeStatus.providerCount
            : null) ?? syncStatus.cacheProviderCount,
        overrideCount:
          typeof runtimeStatus?.overrideCount === 'number' ? runtimeStatus.overrideCount : 0,
        fallbackReason:
          typeof runtimeStatus?.fallbackReason === 'string'
            ? runtimeStatus.fallbackReason
            : null,
        ...syncStatus,
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/llm/catalog/refresh') {
    const result = await modelCatalogSync.sync({ force: true });
    const syncStatus = await modelCatalogSync.getStatus();
    let runtimeStatus: Record<string, unknown> | null = null;
    const supervisor = await whenSidecarSupervisor();
    if (supervisor) {
      try {
        runtimeStatus = await supervisor.call<Record<string, unknown>>(
          'catalog.status',
          null,
          { timeoutMs: 5_000 },
        );
      } catch {
        runtimeStatus = null;
      }
    }
    return {
      status: 200,
      data: {
        result,
        status: {
          source: runtimeStatus?.source ?? (syncStatus.cacheExists ? 'cache' : 'bundled'),
          generatedAt:
            (typeof runtimeStatus?.generatedAt === 'string' ? runtimeStatus.generatedAt : null) ??
            syncStatus.cacheGeneratedAt,
          modelCount:
            (typeof runtimeStatus?.modelCount === 'number' ? runtimeStatus.modelCount : null) ??
            syncStatus.cacheModelCount,
          providerCount:
            (typeof runtimeStatus?.providerCount === 'number'
              ? runtimeStatus.providerCount
              : null) ?? syncStatus.cacheProviderCount,
          overrideCount:
            typeof runtimeStatus?.overrideCount === 'number' ? runtimeStatus.overrideCount : 0,
          fallbackReason:
            typeof runtimeStatus?.fallbackReason === 'string'
              ? runtimeStatus.fallbackReason
              : null,
          ...syncStatus,
        },
      },
    };
  }

  if (method === 'PATCH' && pathname === '/api/v2/llm/catalog/settings') {
    const payload = toRecord(request.body);
    const current = (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument();
    const nextSync: { autoUpdate?: boolean; sourceUrl?: string } = {
      ...(current.catalogSync ?? {}),
    };
    if ('autoUpdate' in payload) {
      if (typeof payload.autoUpdate !== 'boolean') {
        return { status: 400, data: { error: 'autoUpdate must be a boolean' } };
      }
      nextSync.autoUpdate = payload.autoUpdate;
    }
    if ('sourceUrl' in payload) {
      const raw = payload.sourceUrl;
      if (raw === null || raw === '' || raw === undefined) {
        delete nextSync.sourceUrl;
      } else if (typeof raw === 'string') {
        try {
          nextSync.sourceUrl = validateCatalogSourceUrl(raw);
        } catch (err) {
          return {
            status: 400,
            data: { error: err instanceof Error ? err.message : String(err) },
          };
        }
      } else {
        return { status: 400, data: { error: 'sourceUrl must be a string or null' } };
      }
    }
    const updatedDoc = normalizeLlmSettingsDocument({
      ...current,
      catalogSync: Object.keys(nextSync).length > 0 ? nextSync : undefined,
    });
    await store.setLlmSettingsDocument(updatedDoc);
    const status = await modelCatalogSync.getStatus();
    return { status: 200, data: status };
  }

  if (method === 'GET' && pathname === '/api/v2/llm/capabilities') {
    const doc = normalizeLlmSettingsDocument(
      (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument(),
    );
    syncCapabilityFlags(doc);
    const imageGenResolved = resolveImageGenBinding(doc);
    const visionResolved = resolveVisionBinding(doc);
    const helperResolved = resolveHelperBinding(doc);
    const embeddingResolved = resolveEmbeddingBinding(doc);
    const asrResolved = resolveAsrBinding(doc);
    const ttsResolved = resolveTtsBinding(doc);
    return {
      status: 200,
      data: {
        descriptors: defaultCapabilityRegistry.list(),
        defaultConnectionId: doc.defaultConnectionId,
        capabilities: doc.capabilities ?? {},
        resolved: {
          imageGen: imageGenResolved
            ? {
                enabled: imageGenResolved.binding.enabled,
                connectionId: imageGenResolved.connection.id,
                model: imageGenResolved.binding.model,
                protocol: imageGenResolved.binding.protocol ?? 'auto',
              }
            : null,
          vision: visionResolved
            ? {
                enabled: visionResolved.binding.enabled,
                mode: visionResolved.binding.mode ?? 'follow_chat',
                connectionId: visionResolved.connection.id,
                model: visionResolved.model,
                protocol: visionResolved.binding.protocol ?? 'auto',
              }
            : null,
          helper: {
            mode: helperResolved.binding.mode,
            connectionId: helperResolved.connection?.id ?? null,
            model: helperResolved.binding.model ?? helperResolved.connection?.model ?? null,
          },
          embedding: embeddingResolved
            ? {
                enabled: embeddingResolved.binding.enabled,
                connectionId: embeddingResolved.connection.id,
                model: embeddingResolved.binding.model,
                protocol: embeddingResolved.binding.protocol ?? 'auto',
                ...(embeddingResolved.binding.dimensions
                  ? { dimensions: embeddingResolved.binding.dimensions }
                  : {}),
              }
            : null,
          asr: asrResolved
            ? {
                enabled: asrResolved.binding.enabled,
                connectionId: asrResolved.connection.id,
                model: asrResolved.binding.model,
                protocol: asrResolved.binding.protocol ?? 'auto',
                ...(asrResolved.binding.language
                  ? { language: asrResolved.binding.language }
                  : {}),
              }
            : null,
          tts: ttsResolved
            ? {
                enabled: ttsResolved.binding.enabled,
                connectionId: ttsResolved.connection.id,
                model: ttsResolved.binding.model,
                protocol: ttsResolved.binding.protocol ?? 'auto',
                voice: ttsResolved.binding.voice ?? 'alloy',
                outputFormat: ttsResolved.binding.outputFormat ?? 'mp3',
              }
            : null,
        },
      },
    };
  }

  if (method === 'PATCH' && pathname === '/api/v2/llm/capabilities') {
    if (isProductLlmLocked()) {
      return { status: 403, data: { error: 'LLM settings are product-locked' } };
    }
    const payload = toRecord(request.body);
    const current = normalizeLlmSettingsDocument(
      (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument(),
    );
    const connIds = new Set(current.connections.map((c) => c.id));
    const nextCaps: Record<string, unknown> = { ...(current.capabilities ?? {}) };

    for (const slotKey of ['imageGen', 'embedding', 'asr', 'tts'] as const) {
      if (!(slotKey in payload)) continue;
      const raw = payload[slotKey];
      if (raw === null) {
        delete nextCaps[slotKey];
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        const cid = typeof obj.connectionId === 'string' ? obj.connectionId.trim() : '';
        const model = typeof obj.model === 'string' ? obj.model.trim() : '';
        if (!cid || !connIds.has(cid)) {
          return {
            status: 400,
            data: { error: `${slotKey}.connectionId must reference an existing provider` },
          };
        }
        if (!model) {
          return { status: 400, data: { error: `${slotKey}.model is required` } };
        }
        nextCaps[slotKey] = raw;
      } else {
        return { status: 400, data: { error: `${slotKey} must be an object or null` } };
      }
    }

    if ('vision' in payload) {
      const raw = payload.vision;
      if (raw === null) {
        delete nextCaps.vision;
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        const mode =
          obj.mode === 'custom' || obj.mode === 'follow_chat'
            ? obj.mode
            : typeof obj.connectionId === 'string' && obj.connectionId.trim()
              ? 'custom'
              : 'follow_chat';
        if (mode === 'custom') {
          const cid = typeof obj.connectionId === 'string' ? obj.connectionId.trim() : '';
          if (!cid || !connIds.has(cid)) {
            return {
              status: 400,
              data: { error: 'vision.connectionId must reference an existing provider' },
            };
          }
        }
        nextCaps.vision = { ...obj, mode };
      } else {
        return { status: 400, data: { error: 'vision must be an object or null' } };
      }
    }

    if ('helper' in payload) {
      const raw = payload.helper;
      if (raw === null) {
        delete nextCaps.helper;
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        if (obj.mode === 'custom') {
          const cid = typeof obj.connectionId === 'string' ? obj.connectionId.trim() : '';
          if (!cid || !connIds.has(cid)) {
            return {
              status: 400,
              data: { error: 'helper.connectionId must reference an existing provider' },
            };
          }
        }
        nextCaps.helper = raw;
      } else {
        return { status: 400, data: { error: 'helper must be an object or null' } };
      }
    }

    const saved = await store.setLlmSettingsDocument(
      normalizeLlmSettingsDocument({
        ...current,
        capabilities: Object.keys(nextCaps).length > 0 ? nextCaps : undefined,
      }),
    );
    syncCapabilityFlags(saved);
    return {
      status: 200,
      data: {
        capabilities: saved.capabilities ?? {},
        document: saved,
      },
    };
  }

  const extraCapTestMatch = pathname.match(
    /^\/api\/v2\/llm\/capabilities\/(embedding|asr|tts)\/test$/,
  );
  if (method === 'POST' && extraCapTestMatch) {
    const slot = extraCapTestMatch[1] as 'embedding' | 'asr' | 'tts';
    const payload = toRecord(request.body);
    const current = normalizeLlmSettingsDocument(
      (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument(),
    );
    const connectionId =
      typeof payload.connectionId === 'string' ? payload.connectionId.trim() : '';
    const matchedConn = connectionId
      ? current.connections.find((c) => c.id === connectionId)
      : current.connections.find((c) => c.id === current.defaultConnectionId) ??
        current.connections[0];
    const model =
      (typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : undefined) ??
      matchedConn?.model ??
      '';
    if (!model) {
      return { status: 400, data: { ok: false, error: 'model is required' } };
    }
    const provider = sanitizeLlmProvider(
      payload.provider ?? matchedConn?.provider ?? 'openai-compat',
    );
    const baseUrl =
      (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()
        ? payload.baseUrl.trim()
        : undefined) ?? matchedConn?.baseUrl;
    const apiKey =
      (typeof payload.apiKey === 'string' && payload.apiKey.trim()
        ? payload.apiKey.trim()
        : undefined) ?? matchedConn?.apiKey;
    const connection = { provider, baseUrl, apiKey };

    if (slot === 'embedding') {
      const protocol =
        typeof payload.protocol === 'string' ? (payload.protocol as EmbeddingProtocol) : 'auto';
      const dimensions =
        typeof payload.dimensions === 'number' &&
        Number.isFinite(payload.dimensions) &&
        payload.dimensions > 0
          ? Math.floor(payload.dimensions)
          : undefined;
      const result = await embeddingService.testConnection({
        connection,
        model,
        protocol,
        dimensions,
      });
      return { status: 200, data: result };
    }
    if (slot === 'asr') {
      const protocol =
        typeof payload.protocol === 'string' ? (payload.protocol as AsrProtocol) : 'auto';
      const language =
        typeof payload.language === 'string' && payload.language.trim()
          ? payload.language.trim()
          : undefined;
      const result = await asrService.testConnection({
        connection,
        model,
        protocol,
        language,
      });
      return { status: 200, data: result };
    }
    const protocol =
      typeof payload.protocol === 'string' ? (payload.protocol as TtsProtocol) : 'auto';
    const voice =
      typeof payload.voice === 'string' && payload.voice.trim() ? payload.voice.trim() : undefined;
    const outputFormat =
      typeof payload.outputFormat === 'string'
        ? (payload.outputFormat as TtsOutputFormat)
        : undefined;
    const result = await ttsService.testConnection({
      connection,
      model,
      protocol,
      voice,
      outputFormat,
    });
    return { status: 200, data: result };
  }

  if (method === 'POST' && pathname === '/api/v2/llm/capabilities/vision/test') {
    const payload = toRecord(request.body);
    const current = normalizeLlmSettingsDocument(
      (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument(),
    );
    const connectionId =
      typeof payload.connectionId === 'string' ? payload.connectionId.trim() : '';
    const matchedConn = connectionId
      ? current.connections.find((c) => c.id === connectionId)
      : current.connections.find((c) => c.id === current.defaultConnectionId) ??
        current.connections[0];
    const model =
      (typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : undefined) ??
      matchedConn?.model ??
      '';
    if (!model) {
      return { status: 400, data: { ok: false, error: 'model is required' } };
    }
    const provider = sanitizeLlmProvider(
      payload.provider ?? matchedConn?.provider ?? 'openai-compat',
    );
    const baseUrl =
      (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()
        ? payload.baseUrl.trim()
        : undefined) ?? matchedConn?.baseUrl;
    const apiKey =
      (typeof payload.apiKey === 'string' && payload.apiKey.trim()
        ? payload.apiKey.trim()
        : undefined) ?? matchedConn?.apiKey;
    const protocol =
      typeof payload.protocol === 'string' ? (payload.protocol as VisionProtocol) : 'auto';
    const result = await visionInspectService.testConnection({
      connection: { provider, baseUrl, apiKey },
      model,
      protocol,
    });
    return { status: 200, data: result };
  }

  if (method === 'POST' && pathname === '/api/v2/llm/capabilities/image-gen/test') {
    const payload = toRecord(request.body);
    const current = normalizeLlmSettingsDocument(
      (await store.getLlmSettingsDocument?.()) ?? factoryLlmSettingsDocument(),
    );
    const connectionId =
      typeof payload.connectionId === 'string' ? payload.connectionId.trim() : '';
    const matchedConn = connectionId
      ? current.connections.find((c) => c.id === connectionId)
      : undefined;
    const model = typeof payload.model === 'string' ? payload.model.trim() : '';
    if (!model) {
      return { status: 400, data: { ok: false, error: 'model is required' } };
    }
    const provider = sanitizeLlmProvider(
      payload.provider ?? matchedConn?.provider ?? 'openai-compat',
    );
    const baseUrl =
      (typeof payload.baseUrl === 'string' && payload.baseUrl.trim()
        ? payload.baseUrl.trim()
        : undefined) ?? matchedConn?.baseUrl;
    const apiKey =
      (typeof payload.apiKey === 'string' && payload.apiKey.trim()
        ? payload.apiKey.trim()
        : undefined) ?? matchedConn?.apiKey;
    const protocol =
      typeof payload.protocol === 'string' ? (payload.protocol as ImageGenProtocol) : 'auto';
    const result = await imageGenService.testConnection({
      connection: { provider, baseUrl, apiKey },
      model,
      protocol,
    });
    return { status: 200, data: result };
  }

  if (method === 'GET' && pathname === '/api/v2/llm/models') {
    const connectionId = searchParams.get('connectionId') || undefined;
    const settings = await settingsForConnection(connectionId);
    const hasDraftBase = searchParams.has('baseUrl');
    const hasDraftKey = searchParams.has('apiKey');
    const draftBase = searchParams.get('baseUrl');
    const draftKey = searchParams.get('apiKey');
    const provider = sanitizeLlmProvider(searchParams.get('provider') || settings.provider);
    const baseUrl = listingBaseUrl(
      provider,
      (hasDraftBase ? draftBase || undefined : undefined) || settings.baseUrl,
    );
    const draftHostDiffers =
      hasDraftBase && !sameSettingsHost(draftBase || undefined, settings.baseUrl);
    const apiKey = hasDraftKey
      ? draftKey || undefined
      : draftHostDiffers
        ? undefined
        : settings.apiKey;
    const refresh = searchParams.get('refresh') === '1';
    const capability = searchParams.get('capability') || undefined;
    try {
      const wire = sidecarWireProvider(provider);
      if (baseUrl) {
        console.info(
          `[llm] models.list ${refresh ? 'refresh' : 'get'} ${vendorModelsListUrl(provider, baseUrl)} (${wire})`,
        );
      }
      await allowEgressForBaseUrl(baseUrl);
      const supervisor = await whenSidecarSupervisor();
      if (!supervisor) {
        return {
          status: 503,
          data: { error: 'sidecar 未就绪', models: [], catalogStatus: 'offline' },
        };
      }
      const catalog = await supervisor.listModels({
        baseUrl,
        apiKey,
        provider: wire,
        ...(refresh ? { refresh: true } : {}),
        ...(capability ? { capability } : {}),
      });
      return { status: 200, data: catalog };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `models.list 失败: ${err instanceof Error ? err.message : String(err)}`,
          models: [],
          catalogStatus: 'offline',
        },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/cli/install') {
    const payload = toRecord(request.body);
    const name = typeof payload.name === 'string' ? payload.name : '';
    try {
      return { status: 200, data: installProductCli(name) };
    } catch (error) {
      return {
        status: 400,
        data: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/llm/diagnose') {
    const payload = toRecord(request.body);
    const settings = withResolvedApiKey(llmService.getSettings());
    const baseUrl =
      typeof payload.baseUrl === 'string' && payload.baseUrl.trim()
        ? payload.baseUrl.trim()
        : settings.baseUrl;
    if (!baseUrl) {
      return { status: 400, data: { error: 'baseUrl is required' } };
    }
    const apiKey =
      typeof payload.apiKey === 'string' && payload.apiKey.trim()
        ? payload.apiKey.trim()
        : settings.apiKey;
    const model =
      typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : settings.model;
    try {
      const result = await diagnoseLlmConnection({ baseUrl, apiKey, model });
      return { status: 200, data: result };
    } catch (err) {
      return {
        status: 502,
        data: {
          error: `diagnose 失败: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/sidecar/sandbox-posture') {
    const supervisor = await whenSidecarSupervisor();
    const egress = getEgressPosture();
    if (!supervisor) {
      const refused = SidecarSupervisor.lastSpawnRefusal;
      if (refused) {
        return { status: 200, data: { posture: refused, refused: true, egress } };
      }
      return { status: 503, data: { error: 'sidecar 未就绪', posture: null, egress } };
    }
    return { status: 200, data: { posture: supervisor.getSandboxPosture(), egress } };
  }

  if (method === 'GET' && pathname === '/api/v2/license/status') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 200, data: { ...DISABLED_LICENSE_STATUS } };
    }
    return { status: 200, data: await supervisor.getLicenseStatus() };
  }

  if (method === 'POST' && pathname === '/api/v2/license/reload') {
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 200, data: { ...DISABLED_LICENSE_STATUS } };
    }
    return { status: 200, data: await supervisor.reloadLicense() };
  }

  if (method === 'POST' && pathname === '/api/v2/license/verify') {
    const payload = toRecord(request.body);
    const content = typeof payload.content === 'string' ? payload.content : '';
    if (!content.trim()) {
      return { status: 400, data: { error: 'content required' } };
    }
    const supervisor = await whenSidecarSupervisor();
    if (!supervisor) {
      return { status: 200, data: { ...DISABLED_LICENSE_STATUS } };
    }
    return { status: 200, data: await supervisor.verifyLicense(content) };
  }

  if (method === 'GET' && pathname === '/api/v2/llm/account') {
    const requestedId = searchParams.get('connectionId') || undefined;
    const settings = await settingsForConnection(requestedId);
    let connectionId: string | null | undefined;
    let connectionLabel: string | null | undefined;
    if (!isProductLlmLocked()) {
      const doc = await store.getLlmSettingsDocument?.();
      if (doc) {
        const matched =
          (requestedId
            ? doc.connections.find((c) => c.id === requestedId && c.enabled)
            : undefined) ??
          doc.connections.find((c) => c.id === doc.defaultConnectionId) ??
          doc.connections[0];
        if (matched) {
          connectionId = matched.id;
          connectionLabel = matched.label ?? null;
        }
      }
    }
    const account = await readLlmAccount(
      { ...settings, connectionId, connectionLabel },
      { refresh: searchParams.get('refresh') === '1' },
    );
    return { status: 200, data: account };
  }

  if (method === 'GET' && pathname === '/api/v2/llm/credential') {
    const connectionId = searchParams.get('connectionId') || undefined;
    const settings = await settingsForConnection(connectionId);
    const resolved = resolveApiKey(settings, process.env);
    return {
      status: 200,
      data: {
        ok: Boolean(resolved.key) || resolved.source.kind === 'not_required',
        source: resolved.source.kind,
        ...(resolved.source.kind === 'env' ? { envName: resolved.source.name } : {}),
        envNames: resolved.envNames,
        provider: settings.provider,
        vendorId: settings.vendorId ?? null,
        model: settings.model,
      },
    };
  }

  return null;
}
