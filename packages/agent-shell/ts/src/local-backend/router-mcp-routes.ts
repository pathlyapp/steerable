import type { ToolRouter } from '../tool-router.js';
import { mcpOAuthManager, type McpOAuthConfig } from '../mcp-oauth.js';
import {
  notFound,
  stringRecord,
  toRecord,
  type LocalBackendBroadcast,
  type LocalBackendRequest,
  type LocalBackendResponse,
} from './router-helpers.js';

export interface McpRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  toolRouter: ToolRouter;
  broadcast: LocalBackendBroadcast | null;
}

export async function handleMcpHttpRoute(
  ctx: McpRouteContext,
): Promise<LocalBackendResponse | null> {
  const { request, method, pathname, toolRouter, broadcast } = ctx;

  if (method === 'GET' && pathname === '/api/v2/chat-agents/mcp-tools') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 200, data: { mcpTools: [] } };
    try {
      for (const server of registry.list()) {
        if (server.enabled && !registry.getCachedTools(server.id)) {
          void registry.refreshTools(server.id).catch(() => {});
        }
      }
      return {
        status: 200,
        data: {
          mcpTools: registry.listEnabledToolEntries(),
          mcpPrompts: registry.listEnabledPromptEntries?.() ?? [],
          mcpResources: registry.listEnabledResourceEntries?.() ?? [],
        },
      };
    } catch (err) {
      return {
        status: 500,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (
    method === 'GET' &&
    (pathname === '/api/v2/chat-agents/mcp-resources' || pathname === '/api/v2/mcp/resources')
  ) {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 200, data: { mcpResources: [] } };
    try {
      await Promise.allSettled(
        registry
          .list()
          .filter((s) => s.enabled && !registry.getCachedResources(s.id))
          .map((s) => registry.refreshResources(s.id)),
      );
      return { status: 200, data: { mcpResources: registry.listEnabledResourceEntries() } };
    } catch (err) {
      return {
        status: 500,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (
    method === 'GET' &&
    (pathname === '/api/v2/chat-agents/mcp-prompts' || pathname === '/api/v2/mcp/prompts')
  ) {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 200, data: { mcpPrompts: [] } };
    try {
      await Promise.allSettled(
        registry
          .list()
          .filter((s) => s.enabled && !registry.getCachedPrompts(s.id))
          .map((s) => registry.refreshPrompts(s.id)),
      );
      return { status: 200, data: { mcpPrompts: registry.listEnabledPromptEntries() } };
    } catch (err) {
      return {
        status: 500,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/mcp/resources/read') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const payload = toRecord(request.body);
    const server = typeof payload.server === 'string' ? payload.server.trim() : '';
    const uri = typeof payload.uri === 'string' ? payload.uri.trim() : '';
    if (!server || !uri) {
      return { status: 400, data: { error: 'server and uri are required' } };
    }
    const maxBytes =
      typeof payload.maxBytes === 'number' && Number.isFinite(payload.maxBytes)
        ? payload.maxBytes
        : undefined;
    const res = await registry.readEnabledResource(server, uri, { maxBytes });
    return { status: res.success ? 200 : 400, data: res };
  }

  if (method === 'POST' && pathname === '/api/v2/mcp/prompts/get') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const payload = toRecord(request.body);
    const token = typeof payload.token === 'string' ? payload.token.trim() : '';
    if (!token) {
      return { status: 400, data: { error: 'token is required' } };
    }
    const remainder = typeof payload.remainder === 'string' ? payload.remainder : undefined;
    const explicitArgs =
      payload.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments)
        ? stringRecord(payload.arguments)
        : undefined;
    const res = await registry.resolvePromptByToken(token, remainder, explicitArgs);
    return { status: res.success ? 200 : 400, data: res };
  }

  if (method === 'GET' && pathname === '/api/v2/mcp/servers') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const servers = registry.list().map((s) => {
      const cached = registry.getCachedTools(s.id);
      const resources = registry.getCachedResources?.(s.id) ?? null;
      const prompts = registry.getCachedPrompts?.(s.id) ?? null;
      return {
        ...registry.toPublicEntry(s),
        serverKey: registry.serverKey(s),
        toolCount: cached?.tools.length ?? 0,
        toolsPreview: cached?.tools.slice(0, 8).map((t) => t.name) ?? [],
        resourceCount: resources?.resources.length ?? 0,
        promptCount: prompts?.prompts.length ?? 0,
        lastError: cached?.error ?? null,
        lastFetchedAt: cached?.fetchedAt ?? null,
      };
    });
    return { status: 200, data: { servers } };
  }

  if (method === 'POST' && pathname === '/api/v2/mcp/servers') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    try {
      const payload = toRecord(request.body);
      const entry =
        payload.transport === 'streamable-http'
          ? registry.create({
              name: String(payload.name ?? ''),
              transport: 'streamable-http',
              url: String(payload.url ?? ''),
              headers: stringRecord(payload.headers),
              headersFromEnv: stringRecord(payload.headersFromEnv),
              bearerTokenEnvVar:
                typeof payload.bearerTokenEnvVar === 'string'
                  ? payload.bearerTokenEnvVar
                  : undefined,
              oauth:
                payload.oauth &&
                typeof payload.oauth === 'object' &&
                !Array.isArray(payload.oauth)
                  ? (payload.oauth as McpOAuthConfig)
                  : undefined,
              reconnect:
                payload.reconnect &&
                typeof payload.reconnect === 'object' &&
                !Array.isArray(payload.reconnect)
                  ? (payload.reconnect as Record<string, number>)
                  : undefined,
              enabled: payload.enabled !== false,
            })
          : registry.create({
              name: String(payload.name ?? ''),
              transport: 'stdio',
              command: String(payload.command ?? ''),
              args: Array.isArray(payload.args) ? payload.args.map((a) => String(a)) : [],
              env: stringRecord(payload.env),
              cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
              enabled: payload.enabled !== false,
            });
      void registry.refreshTools(entry.id).catch(() => {});
      return { status: 200, data: { server: registry.toPublicEntry(entry) } };
    } catch (err) {
      return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/mcp/servers/import') {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    try {
      const payload = toRecord(request.body);
      const json = typeof payload.json === 'string' ? payload.json : request.body;
      const result = registry.importClaudeConfig(json as string | Record<string, unknown>);
      for (const entry of result.added) {
        void registry.refreshTools(entry.id).catch(() => {});
      }
      return {
        status: 200,
        data: {
          added: result.added.map((entry) => registry.toPublicEntry(entry)),
          skipped: result.skipped,
        },
      };
    } catch (err) {
      return {
        status: 400,
        data: { error: `导入失败：${err instanceof Error ? err.message : String(err)}` },
      };
    }
  }

  const mcpServerMatch = pathname.match(/^\/api\/v2\/mcp\/servers\/([^/]+)$/);
  if (mcpServerMatch) {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const serverId = decodeURIComponent(mcpServerMatch[1]);

    if (method === 'PUT' || method === 'PATCH') {
      try {
        const payload = toRecord(request.body);
        const updated = registry.update(serverId, {
          name: typeof payload.name === 'string' ? payload.name : undefined,
          transport:
            payload.transport === 'stdio' || payload.transport === 'streamable-http'
              ? payload.transport
              : undefined,
          command: typeof payload.command === 'string' ? payload.command : undefined,
          args: Array.isArray(payload.args) ? payload.args.map((a) => String(a)) : undefined,
          env:
            payload.env && typeof payload.env === 'object' && !Array.isArray(payload.env)
              ? stringRecord(payload.env)
              : undefined,
          cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          url: typeof payload.url === 'string' ? payload.url : undefined,
          headers:
            payload.headers &&
            typeof payload.headers === 'object' &&
            !Array.isArray(payload.headers)
              ? stringRecord(payload.headers)
              : undefined,
          headersFromEnv:
            payload.headersFromEnv &&
            typeof payload.headersFromEnv === 'object' &&
            !Array.isArray(payload.headersFromEnv)
              ? stringRecord(payload.headersFromEnv)
              : undefined,
          bearerTokenEnvVar:
            typeof payload.bearerTokenEnvVar === 'string'
              ? payload.bearerTokenEnvVar
              : undefined,
          oauth:
            payload.oauth &&
            typeof payload.oauth === 'object' &&
            !Array.isArray(payload.oauth)
              ? (payload.oauth as McpOAuthConfig)
              : undefined,
          enabled: typeof payload.enabled === 'boolean' ? payload.enabled : undefined,
        });
        if (updated.enabled) void registry.refreshTools(updated.id).catch(() => {});
        return { status: 200, data: { server: registry.toPublicEntry(updated) } };
      } catch (err) {
        return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
      }
    }

    if (method === 'DELETE') {
      const deleted = registry.delete(serverId);
      return { status: 200, data: { success: true, deleted } };
    }
  }

  const mcpOAuthActionMatch = pathname.match(
    /^\/api\/v2\/mcp\/servers\/([^/]+)\/oauth(?:\/(start|logout))?$/,
  );
  if (mcpOAuthActionMatch) {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const serverId = decodeURIComponent(mcpOAuthActionMatch[1]!);
    const subAction = mcpOAuthActionMatch[2];
    const server = registry.get(serverId);
    if (!server) return notFound('MCP server not found');
    if (server.transport !== 'streamable-http') {
      return {
        status: 400,
        data: { error: 'MCP OAuth 2.1 is only supported on Streamable HTTP servers' },
      };
    }

    if (method === 'GET' && !subAction) {
      return {
        status: 200,
        data: { oauth: registry.getOAuthStatus(server) },
      };
    }

    if ((method === 'DELETE' && !subAction) || (method === 'POST' && subAction === 'logout')) {
      mcpOAuthManager.clearCredentials(server.id);
      await registry.evictConnection(server.id);
      broadcast?.('mcp:oauth-updated', { serverId: server.id });
      return {
        status: 200,
        data: { success: true, oauth: registry.getOAuthStatus(server) },
      };
    }

    if (method === 'POST' && subAction === 'start') {
      const payload = toRecord(request.body);
      const waitForCallback = payload.wait === true;
      const openBrowser = payload.openBrowser !== false;
      const timeoutMs =
        typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
          ? payload.timeoutMs
          : undefined;
      try {
        if (!server.oauth?.enabled) {
          registry.update(server.id, {
            oauth: { ...(server.oauth ?? {}), enabled: true },
          });
        }
        const latest = registry.get(server.id) ?? server;
        const started = await mcpOAuthManager.startAuthorizationFlow({
          serverId: latest.id,
          serverUrl: (latest as { url: string }).url,
          oauthConfig: latest.transport === 'streamable-http' ? latest.oauth : undefined,
          openBrowser,
          timeoutMs,
          onAuthorized: async () => {
            await registry.evictConnection(latest.id);
            await registry.refreshTools(latest.id).catch(() => {});
            broadcast?.('mcp:oauth-updated', { serverId: latest.id });
          },
        });

        if (started.status === 'authorized') {
          return {
            status: 200,
            data: {
              status: 'authorized',
              oauth: registry.getOAuthStatus(latest),
            },
          };
        }

        if (waitForCallback) {
          const completion = await started.waitForCompletion;
          if (!completion.ok) {
            return {
              status: 400,
              data: {
                status: 'failed',
                error: completion.error ?? 'OAuth authorization failed',
                authorizationUrl: started.authorizationUrl,
                oauth: registry.getOAuthStatus(latest),
              },
            };
          }
          return {
            status: 200,
            data: {
              status: 'authorized',
              authorizationUrl: started.authorizationUrl,
              oauth: registry.getOAuthStatus(latest),
            },
          };
        }

        return {
          status: 200,
          data: {
            status: 'redirect',
            authorizationUrl: started.authorizationUrl,
            callbackUrl: started.callbackUrl,
            state: started.state,
            browserOpened: started.browserOpened,
            oauth: registry.getOAuthStatus(latest),
          },
        };
      } catch (err) {
        return {
          status: 400,
          data: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
  }

  if (method === 'POST' && /^\/api\/v2\/mcp\/servers\/[^/]+\/test$/.test(pathname)) {
    const registry = toolRouter.mcpRegistry;
    if (!registry) return { status: 503, data: { error: 'MCP 注册表不可用' } };
    const serverId = decodeURIComponent(pathname.split('/')[5]);
    try {
      const cached = await registry.refreshTools(serverId);
      return {
        status: 200,
        data: {
          success: cached.error === null,
          toolCount: cached.tools.length,
          tools: cached.tools.map((t) => ({ name: t.name, description: t.description })),
          error: cached.error,
        },
      };
    } catch (err) {
      return { status: 400, data: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  return null;
}
