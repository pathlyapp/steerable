import { randomUUID } from 'crypto';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { ToolRouter } from '../tool-router.js';
import { getResolvedHostTools } from '../host-tools-runtime.js';
import { handlePortableRequest } from './portable-service.js';
import { isPortableProduct } from '../product-config.js';
import {
  LOCAL_DEFAULT_PRINCIPAL,
  getAuthProvider,
  resolvePublicBootstrap,
  type Principal,
} from '../auth/index.js';
import {
  CredentialAccessError,
  defaultCredentialBroker,
  type StoredSecretPayload,
} from '../auth/credentials.js';
import {
  listRegisteredAgentProfiles,
  listRegisteredApplications,
  resetActiveApplication,
  resolveActiveApplication,
  setActiveApplication,
} from '../scenario/applications.js';
import { ensurePhase9Store } from '../storage/fde-fallback.js';
import {
  dispatchUiSurfaceAction,
  refreshPersistedUiSurface,
  renderAndPersistUiSurface,
} from './ui-surface.js';
import { assembleFactChainGraph } from './fact-chain.js';
import { handleMemoryHttpRoute } from '../memory/routes.js';
import {
  buildLocalAgent,
  buildLocalApiUser,
  notFound,
  toRecord,
  type LocalBackendBroadcast,
  type LocalBackendRawResponse,
  type LocalBackendRequest,
} from './router-helpers.js';

export interface GovernanceRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  effectivePrincipal: Principal;
  store: ScopedStore;
  toolRouter: ToolRouter;
  broadcast: LocalBackendBroadcast | null;
  startGoalWake: (
    chatId: string,
    goal: { id: string; objective: string; turns: number },
  ) => void;
}

export async function handleGovernanceHttpRoute(
  ctx: GovernanceRouteContext,
): Promise<LocalBackendRawResponse | null> {
  const {
    request,
    method,
    pathname,
    searchParams,
    effectivePrincipal,
    store,
    toolRouter,
    broadcast,
    startGoalWake,
  } = ctx;

  if (pathname.startsWith('/api/v2/memory')) {
    const memRes = await handleMemoryHttpRoute({
      method,
      pathname,
      searchParams,
      body: toRecord(request.body),
      store,
      principal: request.principal,
    });
    if (memRes) return memRes;
  }

  const reconciliationsMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/reconciliations$/);
  if (reconciliationsMatch && method === 'GET') {
    const chatId = decodeURIComponent(reconciliationsMatch[1]);
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const includeResolved = searchParams.get('includeResolved') === '1';
    const reconciliations = await ensurePhase9Store(store).listPendingReconciliations(
      chatId,
      { includeResolved },
    );
    return { status: 200, data: { reconciliations } };
  }

  const reconcileMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/reconcile$/);
  if (reconcileMatch && method === 'POST') {
    const chatId = decodeURIComponent(reconcileMatch[1]);
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const payload = toRecord(request.body);
    const reconciliationId = String(payload.reconciliationId ?? '').trim();
    const rawInput = String(payload.resolution ?? payload.status ?? '').trim();
    const resolutionMap: Record<
      string,
      'confirmed_executed' | 'confirmed_not_executed'
    > = {
      confirmed_succeeded: 'confirmed_executed',
      confirmed_executed: 'confirmed_executed',
      resolved_committed: 'confirmed_executed',
      confirmed_not_executed: 'confirmed_not_executed',
      resolved_not_committed: 'confirmed_not_executed',
    };
    const normalizedStatus = resolutionMap[rawInput];
    if (!reconciliationId || !normalizedStatus) {
      return {
        status: 400,
        data: {
          detail:
            'reconciliationId and resolution (confirmed_succeeded | confirmed_not_executed) are required',
        },
      };
    }
    const note =
      typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim() : null;
    const principal = request.principal ?? LOCAL_DEFAULT_PRINCIPAL;
    const updated = await ensurePhase9Store(store).resolvePendingReconciliation({
      chatId,
      reconciliationId,
      status: normalizedStatus,
      resolutionNote: note,
      resolvedBy: principal.id,
    });
    if (!updated) {
      return { status: 404, data: { detail: 'reconciliation not found' } };
    }
    const ledgerSummary =
      normalizedStatus === 'confirmed_executed'
        ? `[Reconciliation ${updated.id}] Human operator (${principal.id}) confirmed that "${updated.toolName}" SUCCEEDED externally${note ? `: ${note}` : ''}. Do NOT re-execute "${updated.toolName}" for the same intent.`
        : `[Reconciliation ${updated.id}] Human operator (${principal.id}) confirmed that "${updated.toolName}" DID NOT execute externally${note ? `: ${note}` : ''}. Lock released; automatic retry is NOT triggered until requested.`;
    await store.addMessage(chatId, 'system', ledgerSummary);
    broadcast?.('reconciliation:updated', { chatId, reconciliation: updated });
    return { status: 200, data: { reconciliation: updated, ledgerNote: ledgerSummary } };
  }

  const surfacesListMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/surfaces$/);
  if (surfacesListMatch) {
    const chatId = decodeURIComponent(surfacesListMatch[1]);
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    if (method === 'GET') {
      const rows = await ensurePhase9Store(store).listChatUiSurfaces(chatId);
      const surfaces = rows.map((r) => ({
        ...(r.state.rawPayload && typeof r.state.rawPayload === 'object'
          ? (r.state.rawPayload as Record<string, unknown>)
          : {}),
        surfaceId: r.surfaceId,
        revision: r.revision,
        resolvedData: r.state.resolvedData ?? {},
        sourceHashes: r.state.sourceHashes ?? {},
      }));
      return { status: 200, data: { surfaces } };
    }
    if (method === 'POST') {
      const surface = await renderAndPersistUiSurface({
        store,
        chatId,
        principal: request.principal,
        raw: toRecord(request.body),
      });
      broadcast?.('ui_surface:updated', { chatId, surface });
      return { status: 200, data: { surface } };
    }
  }

  const surfaceRefreshMatch = pathname.match(
    /^\/api\/v2\/chats\/([^/]+)\/surfaces\/([^/]+)\/refresh$/,
  );
  if (surfaceRefreshMatch && method === 'GET') {
    const chatId = decodeURIComponent(surfaceRefreshMatch[1]);
    const surfaceId = decodeURIComponent(surfaceRefreshMatch[2]);
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    const surface = await refreshPersistedUiSurface({
      store,
      chatId,
      surfaceId,
      principal: request.principal,
    });
    if (!surface) return { status: 404, data: { detail: 'surface not found' } };
    return { status: 200, data: { surface } };
  }

  const surfaceActionMatch = pathname.match(
    /^\/api\/v2\/chats\/([^/]+)\/surfaces\/([^/]+)\/actions$/,
  );
  if (surfaceActionMatch && method === 'POST') {
    const chatId = decodeURIComponent(surfaceActionMatch[1]);
    const surfaceId = decodeURIComponent(surfaceActionMatch[2]);
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    return await dispatchUiSurfaceAction({
      store,
      toolRouter,
      chatId,
      surfaceId,
      principal: request.principal,
      originChannel: request.originChannel,
      body: toRecord(request.body),
    });
  }

  const factChainMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/fact-chain$/);
  if (factChainMatch && method === 'GET') {
    const chatId = decodeURIComponent(factChainMatch[1]);
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    const rawKind = searchParams.get('targetKind') ?? 'message';
    const targetKind =
      rawKind === 'tool' || rawKind === 'deliverable' ? rawKind : 'message';
    const targetId = searchParams.get('targetId') ?? '';
    const graph = await assembleFactChainGraph({
      store,
      chatId,
      targetKind,
      targetId,
    });
    return { status: 200, data: { graph } };
  }

  const deliverablesListMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/deliverables$/);
  if (deliverablesListMatch && method === 'GET') {
    const chatId = decodeURIComponent(deliverablesListMatch[1]);
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    const deliverables = await ensurePhase9Store(store).listChatDeliverables(chatId);
    return { status: 200, data: { deliverables } };
  }

  const deliverableSnapshotMatch = pathname.match(
    /^\/api\/v2\/chats\/([^/]+)\/deliverables\/([^/]+)\/snapshot$/,
  );
  if (deliverableSnapshotMatch && method === 'GET') {
    const chatId = decodeURIComponent(deliverableSnapshotMatch[1]);
    const deliverableId = decodeURIComponent(deliverableSnapshotMatch[2]);
    const deliverables = await ensurePhase9Store(store).listChatDeliverables(chatId);
    const deliv = deliverables.find((d) => d.id === deliverableId);
    if (!deliv || !deliv.reportPath) {
      return { status: 404, data: { detail: 'deliverable snapshot not found' } };
    }
    return {
      kind: 'file',
      status: 200,
      filePath: deliv.reportPath,
      contentType: deliv.mimeType || 'application/octet-stream',
      fileName: deliv.fileName,
    };
  }

  const goalMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/goal$/);
  if (goalMatch) {
    const chatId = goalMatch[1];
    const chat = await store.getChat(chatId);
    if (!chat) return { status: 404, data: { detail: 'chat not found' } };
    const goals = toolRouter.goals();
    if (method === 'GET') {
      const result = await goals.get(chatId);
      return { status: 200, data: { goal: result.goal ?? null } };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const action = String(payload.action || '');
      if (action === 'set') {
        const result = await goals.create(chatId, String(payload.objective || ''));
        if (result.success && result.goal) {
          startGoalWake(chatId, result.goal);
        }
        return {
          status: result.success ? 200 : 409,
          data: result.success
            ? { goal: result.goal }
            : { detail: result.error, goal: result.goal },
        };
      }
      if (action === 'clear') {
        const result = await goals.clear(chatId);
        return { status: 200, data: { goal: result.goal ?? null } };
      }
      const current = (await goals.get(chatId)).goal;
      if (!current) return { status: 404, data: { detail: 'goal not found' } };
      const result = await goals.update({
        chatId,
        id: current.id,
        revision: current.revision,
        action,
        actor: 'user',
        objective: typeof payload.objective === 'string' ? payload.objective : undefined,
      });
      if (result.success && result.goal && action === 'resume') {
        startGoalWake(chatId, result.goal);
      }
      return {
        status: result.success ? 200 : 400,
        data: result.success
          ? { goal: result.goal }
          : { detail: result.error, goal: result.goal },
      };
    }
    return notFound('Not found');
  }

  const loopsMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/loops$/);
  if (loopsMatch && method === 'GET') {
    const chatId = loopsMatch[1];
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    return {
      status: 200,
      data: { loops: toolRouter.listMonitoredLoops(chatId) },
    };
  }

  const loopMatch = pathname.match(/^\/api\/v2\/chats\/([^/]+)\/loops\/([^/]+)$/);
  if (loopMatch && method === 'DELETE') {
    const chatId = loopMatch[1];
    if (!(await store.getChat(chatId))) {
      return { status: 404, data: { detail: 'chat not found' } };
    }
    const success = toolRouter.stopMonitoredLoop(chatId, loopMatch[2]);
    return {
      status: success ? 200 : 404,
      data: success ? { success: true } : { detail: 'loop not found' },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/auth/bootstrap') {
    const data = await resolvePublicBootstrap(request.headers ?? {}, {
      ...(searchParams.get('safe') === '1' ? { safeMode: true } : {}),
    });
    return { status: 200, data };
  }

  if (method === 'GET' && pathname === '/api/v2/auth/me') {
    const authProvider = getAuthProvider();
    if (authProvider) {
      if (!request.principal) {
        return { status: 401, data: { detail: 'unauthorized' } };
      }
      return {
        status: 200,
        data: await authProvider.describeSelf(request.principal),
      };
    }
    return { status: 200, data: buildLocalApiUser() };
  }

  if (pathname === '/api/v2/applications/active') {
    if (method === 'GET') {
      const application = await resolveActiveApplication(store, {
        safeMode: searchParams.get('safe') === '1',
      });
      return {
        status: 200,
        data: {
          application,
          available: listRegisteredApplications(),
          profiles: listRegisteredAgentProfiles(),
        },
      };
    }
    if (method === 'POST') {
      const payload = toRecord(request.body);
      const appId = String(payload.applicationId ?? 'default').trim() || 'default';
      try {
        const application = await setActiveApplication(store, appId);
        return { status: 200, data: { application } };
      } catch (err) {
        return {
          status: 400,
          data: { detail: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    return notFound('Not found');
  }

  if (method === 'POST' && pathname === '/api/v2/applications/reset') {
    const application = await resetActiveApplication(store);
    return { status: 200, data: { application } };
  }

  if (pathname === '/api/v2/credentials' && method === 'GET') {
    const items = await defaultCredentialBroker.listMetadata(
      store,
      effectivePrincipal,
    );
    return { status: 200, data: { items } };
  }

  const credMatch = pathname.match(/^\/api\/v2\/credentials\/([^/]+)$/);
  if (credMatch) {
    const sourceId = decodeURIComponent(credMatch[1]);
    try {
      if (method === 'PUT' || method === 'POST') {
        const payload = toRecord(request.body) as StoredSecretPayload;
        const item = await defaultCredentialBroker.setCredential(
          store,
          effectivePrincipal,
          sourceId,
          payload,
        );
        return { status: 200, data: { item } };
      }
      if (method === 'DELETE') {
        const deleted = await defaultCredentialBroker.deleteCredential(
          store,
          effectivePrincipal,
          sourceId,
        );
        return { status: 200, data: { deleted } };
      }
    } catch (err) {
      if (err instanceof CredentialAccessError) {
        return { status: err.status, data: { detail: err.message } };
      }
      throw err;
    }
    return notFound('Not found');
  }

  if (
    pathname === '/api/v2/portable/config' ||
    pathname === '/api/v2/portable/preview' ||
    pathname === '/api/v2/portable/chats' ||
    /^\/api\/v2\/chats\/[^/]+\/portable$/.test(pathname)
  ) {
    if (!isPortableProduct()) return notFound('Not found');
    return handlePortableRequest({
      method,
      pathname,
      includeSecrets: searchParams.get('includeSecrets') === '1',
      body: request.body,
      store,
      mcp: toolRouter.mcpRegistry ?? null,
      projects: getResolvedHostTools().projects.capability
        ? (toolRouter.projectRegistry ?? null)
        : null,
    });
  }

  if (method === 'GET' && pathname === '/api/v2/agents') {
    const agent = buildLocalAgent();
    return { status: 200, data: { agents: [agent], total: 1 } };
  }

  const agentExecMatch = pathname.match(/^\/api\/v2\/agents\/([^/]+)\/exec$/);
  if (agentExecMatch && method === 'POST') {
    const payload = toRecord(request.body);
    const tool = String(payload.tool || '');
    if (!tool) {
      return {
        status: 400,
        data: { detail: 'tool is required' },
      };
    }
    const args =
      payload.arguments && typeof payload.arguments === 'object'
        ? (payload.arguments as Record<string, unknown>)
        : {};
    try {
      const result = await toolRouter.execute({ name: tool, arguments: args });
      return {
        status: 200,
        data: {
          success: true,
          requestId: randomUUID(),
          result: result as Record<string, unknown>,
        },
      };
    } catch (err) {
      return {
        status: 200,
        data: {
          success: false,
          requestId: randomUUID(),
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  const agentItemMatch = pathname.match(/^\/api\/v2\/agents\/([^/]+)$/);
  if (agentItemMatch) {
    if (method === 'PATCH') {
      return { status: 200, data: buildLocalAgent() };
    }
    if (method === 'DELETE') {
      return {
        status: 400,
        data: { detail: '本地 Agent 不可删除' },
      };
    }
  }

  return null;
}
