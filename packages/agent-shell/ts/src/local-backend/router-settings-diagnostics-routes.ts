import { getSidecarSupervisor, llmService } from '../llm/index.js';
import type { InsightsSettingsPatch } from '../storage/index.js';
import type { AppearanceSettingsPatch } from '../storage/appearance-settings.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { recordInsightEvent, recordInsightProfile } from '../insights/record.js';
import {
  buildInsightsExportPayload,
  flushInsightsOutbox,
  uploadInsightsBundle,
} from '../insights/flush.js';
import {
  factoryLlmSettingsDocument,
  normalizeLlmSettingsDocument,
  resolveConnectionSettings,
  resolveImageGenBinding,
  sanitizeCompatOverrides,
  sanitizeLlmProvider,
  sanitizePresetsChoice,
  sanitizePreTurnRouting,
  sanitizeVendorId,
} from '../storage/llm-settings.js';
import { setDefaultExecTimeoutMs } from '../local-executor.js';
import { allowEgressForBaseUrl } from '../sidecar/egress-proxy.js';
import {
  isProductLlmLocked,
  resolveRuntimeLlmSettings,
} from '../host-tools-runtime.js';
import {
  notFound,
  parsePositiveIntParam,
  safeJson,
  toRecord,
  type LocalBackendRequest,
  type LocalBackendResponse,
} from './router-helpers.js';

export interface SettingsDiagnosticsRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  store: ScopedStore;
  setImageGenConfigured: (configured: boolean) => void;
}

export async function handleSettingsDiagnosticsHttpRoute(
  ctx: SettingsDiagnosticsRouteContext,
): Promise<LocalBackendResponse | null> {
  const { request, method, pathname, searchParams, store, setImageGenConfigured } = ctx;

  if (pathname === '/api/v2/local-settings/llm') {
    if (method === 'GET') {
      return {
        status: 200,
        data: resolveRuntimeLlmSettings(await store.getLlmSettings()),
      };
    }
    if (method === 'POST') {
      if (isProductLlmLocked()) {
        return { status: 403, data: { error: 'LLM settings are product-locked' } };
      }
      const payload = toRecord(request.body);
      const saved = await llmService.setSettings(
        {
          provider: sanitizeLlmProvider(payload.provider),
          vendorId: sanitizeVendorId(payload.vendorId),
          model: String(payload.model || 'llama3.1:8b'),
          baseUrl: typeof payload.baseUrl === 'string' ? payload.baseUrl : undefined,
          apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : undefined,
          temperature: typeof payload.temperature === 'number' ? payload.temperature : undefined,
          systemPrompt: typeof payload.systemPrompt === 'string' ? payload.systemPrompt : undefined,
          maxTotalTokens:
            typeof payload.maxTotalTokens === 'number'
              ? payload.maxTotalTokens
              : typeof payload.maxTotalTokens === 'string' &&
                  !isNaN(parseInt(payload.maxTotalTokens, 10))
                ? parseInt(payload.maxTotalTokens, 10)
                : undefined,
          execTimeoutSeconds:
            typeof payload.execTimeoutSeconds === 'number' && payload.execTimeoutSeconds > 0
              ? Math.floor(payload.execTimeoutSeconds)
              : undefined,
          compat: sanitizeCompatOverrides(payload.compat),
          presets: sanitizePresetsChoice(payload.presets),
          preTurnRouting: sanitizePreTurnRouting(payload.preTurnRouting),
        },
        store,
      );
      setDefaultExecTimeoutMs(
        saved.execTimeoutSeconds ? saved.execTimeoutSeconds * 1000 : null,
      );
      await allowEgressForBaseUrl(saved.baseUrl);
      return {
        status: 200,
        data: saved,
      };
    }
  }

  if (pathname === '/api/v2/local-settings/llm/connections') {
    if (method === 'GET') {
      return {
        status: 200,
        data: (await store.getLlmSettingsDocument()) ?? factoryLlmSettingsDocument(),
      };
    }
    if (method === 'POST') {
      if (isProductLlmLocked()) {
        return { status: 403, data: { error: 'LLM settings are product-locked' } };
      }
      const payload = toRecord(request.body);
      if (!Array.isArray(payload.connections) || payload.connections.length === 0) {
        return { status: 400, data: { error: 'connections required' } };
      }
      const saved = await store.setLlmSettingsDocument(normalizeLlmSettingsDocument(payload));
      setImageGenConfigured(Boolean(resolveImageGenBinding(saved)));
      const flat = resolveConnectionSettings(saved);
      llmService.initialize(flat, store);
      setDefaultExecTimeoutMs(flat.execTimeoutSeconds ? flat.execTimeoutSeconds * 1000 : null);
      await allowEgressForBaseUrl(flat.baseUrl);
      return { status: 200, data: saved };
    }
  }

  if (pathname === '/api/v2/local-settings/telemetry') {
    if (method === 'GET') {
      return {
        status: 200,
        data: await store.getTelemetrySettings(),
      };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const saved = await store.setTelemetrySettings({
        endpoint: typeof payload.endpoint === 'string' ? payload.endpoint : undefined,
        privacyMode: payload.privacyMode === 'full' ? 'full' : 'metadata',
        serviceName: typeof payload.serviceName === 'string' ? payload.serviceName : undefined,
      });
      return {
        status: 200,
        data: saved,
      };
    }
  }

  if (pathname === '/api/v2/local-settings/appearance') {
    if (method === 'GET') {
      return { status: 200, data: await store.getAppearanceSettings() };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const patch: AppearanceSettingsPatch = {};
      if (typeof payload.locale === 'string') patch.locale = payload.locale;
      if (typeof payload.colorScheme === 'string') patch.colorScheme = payload.colorScheme;
      if (payload.uiScale === null) patch.uiScale = null;
      else if (typeof payload.uiScale === 'number') patch.uiScale = payload.uiScale;
      return { status: 200, data: await store.setAppearanceSettings(patch) };
    }
  }

  if (pathname === '/api/v2/local-settings/web-search') {
    if (method === 'GET') {
      return {
        status: 200,
        data: await store.getWebSearchSettings(),
      };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const saved = await store.setWebSearchSettings({
        provider: payload.provider === 'ddg' ? 'ddg' : 'tavily',
        apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : undefined,
      });
      return {
        status: 200,
        data: saved,
      };
    }
  }

  if (pathname === '/api/v2/local-settings/insights') {
    if (method === 'GET') {
      const settings = await store.ensureInsightsSettings();
      const stats = await store.insightStats();
      const canPrompt =
        !settings.promptedAt && (stats.turns > 0 || (await store.hasChatReply()));
      return { status: 200, data: { ...settings, stats, canPrompt } };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const profilePatch: {
        displayName?: string;
        email?: string;
        company?: string;
        note?: string;
      } = {};
      if (typeof payload.displayName === 'string') profilePatch.displayName = payload.displayName;
      if (typeof payload.email === 'string') profilePatch.email = payload.email;
      if (typeof payload.company === 'string') profilePatch.company = payload.company;
      if (typeof payload.note === 'string') profilePatch.note = payload.note;
      const patch: InsightsSettingsPatch = {};
      if ('shareBehavior' in payload) patch.shareBehavior = payload.shareBehavior === true;
      if ('shareConversation' in payload) {
        patch.shareConversation = payload.shareConversation === true;
      }
      if ('shareProfile' in payload) patch.shareProfile = payload.shareProfile === true;
      if (typeof payload.promptedAt === 'string') patch.promptedAt = payload.promptedAt;
      else if (payload.markPrompted === true) patch.promptedAt = new Date().toISOString();
      if (typeof payload.apiBase === 'string') patch.apiBase = payload.apiBase;
      if (Object.keys(profilePatch).length) patch.profile = profilePatch;
      const saved = await store.setInsightsSettings(patch);
      const hasProfileFields = Boolean(
        saved.profile.displayName ||
          saved.profile.email ||
          saved.profile.company ||
          saved.profile.note,
      );
      if (hasProfileFields) {
        await recordInsightProfile(store, saved.profile);
      }
      void flushInsightsOutbox(store).catch((err) => {
        console.warn('[insights] flush after settings save failed', err);
      });
      return {
        status: 200,
        data: { ...saved, stats: await store.insightStats() },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/insights/events') {
    const payload = toRecord(request.body);
    const eventName = String(payload.eventName || '').trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(eventName)) {
      return { status: 400, data: { detail: 'invalid eventName' } };
    }
    const properties =
      payload.properties && typeof payload.properties === 'object'
        ? (payload.properties as Record<string, unknown>)
        : {};
    await recordInsightEvent(store, eventName, properties);
    return { status: 200, data: { status: 'ok' } };
  }

  if (method === 'GET' && pathname === '/api/v2/insights/export') {
    return { status: 200, data: await buildInsightsExportPayload(store) };
  }

  if (method === 'POST' && pathname === '/api/v2/insights/upload-local') {
    const ok = await uploadInsightsBundle(store);
    return {
      status: ok ? 200 : 502,
      data: {
        ok,
        stats: await store.insightStats(),
        detail: ok ? 'uploaded' : 'upload_failed_kept_local',
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/usage/summary') {
    const days = parsePositiveIntParam(searchParams.get('days'), 30);
    return {
      status: 200,
      data: await store.getUsageSummary(days),
    };
  }

  if (method === 'GET' && pathname === '/api/v2/usage/reliability') {
    const days = parsePositiveIntParam(searchParams.get('days'), 7);
    return {
      status: 200,
      data: await store.getReliabilitySummary(days),
    };
  }

  if (method === 'GET' && pathname === '/api/v2/notifications/bootstrap') {
    return {
      status: 200,
      data: {
        unreadCount: 0,
        unreadAutomations: [],
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/notifications/unread-count') {
    return { status: 200, data: { unreadCount: 0 } };
  }

  if (method === 'GET' && pathname === '/api/v2/notifications/list') {
    return {
      status: 200,
      data: {
        items: [],
        list: [],
        data: [],
        total: 0,
        unreadCount: 0,
        unreadAutomations: [],
        pagination: { page: 1, limit: 50, total: 0, hasMore: false, totalPages: 1 },
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/notifications/unread-automations') {
    return { status: 200, data: { unreadAutomations: [], items: [] } };
  }

  if (method === 'GET' && pathname === '/api/v2/local/diagnostics/empty-turn') {
    const chatId = searchParams.get('chatId')?.trim() || undefined;
    const traceId = searchParams.get('traceId')?.trim() || undefined;
    const supervisor = getSidecarSupervisor();
    if (supervisor) {
      try {
        const rpc = await supervisor.call(
          'diagnostics.empty_turn',
          {
            ...(chatId ? { chatId } : {}),
            ...(traceId ? { traceId } : {}),
          },
          { timeoutMs: 5_000 },
        );
        if (rpc && typeof rpc === 'object') {
          const record = rpc as { latest?: unknown; countsByKind?: unknown };
          if (record.latest || traceId) {
            return { status: 200, data: record };
          }
        }
      } catch {
        // Fall back to sanitized persisted message metadata below when the
        // sidecar restarted since the turn or traceId is only in host storage.
      }
    }
    const countsByKind: Record<string, number> = {};
    let latest: Record<string, unknown> | null = null;
    if (chatId) {
      const rows = await store.listMessages(chatId, 200);
      for (const row of rows) {
        if (row.role !== 'assistant' || !row.messageMetadata) continue;
        const meta = safeJson(row.messageMetadata, {}) as Record<string, unknown>;
        const failure =
          meta.failure && typeof meta.failure === 'object'
            ? (meta.failure as Record<string, unknown>)
            : null;
        const kind =
          typeof failure?.errorKind === 'string' ? failure.errorKind : undefined;
        if (
          kind === 'empty_model_turn' ||
          kind === 'provider_empty_stream' ||
          kind === 'provider_tool_call_normalization'
        ) {
          countsByKind[kind] = (countsByKind[kind] ?? 0) + 1;
          if (!latest) {
            latest = {
              chatId,
              traceId: typeof meta.traceId === 'string' ? meta.traceId : null,
              status:
                typeof meta.completionStatus === 'string' ? meta.completionStatus : 'failed',
              failureKind: kind,
              ...(typeof failure?.provider === 'string' ? { provider: failure.provider } : {}),
              ...(typeof failure?.model === 'string' ? { model: failure.model } : {}),
              ...(typeof failure?.round === 'number' ? { round: failure.round } : {}),
              ...(typeof failure?.originalRound === 'number'
                ? { originalRound: failure.originalRound }
                : {}),
              retryCount: typeof failure?.retryCount === 'number' ? failure.retryCount : 0,
              ...(typeof failure?.finishReason === 'string'
                ? { finishReason: failure.finishReason.slice(0, 64) }
                : {}),
            };
          }
        }
      }
    }
    return { status: 200, data: { latest, countsByKind } };
  }

  if (method === 'GET' && pathname === '/api/v2/local/diagnostics/runtime') {
    const rawProv = process.env.STEERABLE_LOCAL_LINK_PROVENANCE;
    let linkProvenance: Record<string, unknown> | null = null;
    if (rawProv) {
      try {
        const parsed = JSON.parse(rawProv);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          linkProvenance = parsed as Record<string, unknown>;
        }
      } catch {
        linkProvenance = null;
      }
    }
    const pyEnv = process.env.STEERABLE_SIDECAR_PYTHON || '';
    const pythonSource = pyEnv.includes('.venv')
      ? 'local-steerable-venv'
      : pyEnv.includes('python-runtime')
        ? 'bundled-python-runtime'
        : pyEnv
          ? 'custom-env-python'
          : 'auto-resolved';
    return {
      status: 200,
      data: {
        localLinkActive: Boolean(linkProvenance) || pythonSource === 'local-steerable-venv',
        pythonSource,
        egressProxyConfigured: Boolean(process.env.STEERABLE_EGRESS_PROXY_BIN),
        ...(linkProvenance ? { provenance: linkProvenance } : {}),
      },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/local/traces') {
    const chatId = String(searchParams.get('chatId') || '');
    const limit = parsePositiveIntParam(searchParams.get('limit'), 50);
    if (!chatId) {
      return { status: 400, data: { detail: 'chatId is required' } };
    }
    const traces = (await store.listTracesByChat(chatId, limit)).map((item) => ({
      ...item,
      payload: safeJson(item.payload, {}),
    }));
    return {
      status: 200,
      data: { traces, total: traces.length },
    };
  }

  const traceMatch = pathname.match(/^\/api\/v2\/local\/traces\/([^/]+)$/);
  if (traceMatch && method === 'GET') {
    const trace = await store.getTrace(traceMatch[1]);
    if (!trace) return notFound('Trace not found');
    return {
      status: 200,
      data: {
        ...trace,
        payload: safeJson(trace.payload, {}),
      },
    };
  }

  return null;
}
