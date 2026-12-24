import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearGlobalSecretsForTests,
  REDACTED_CREDENTIAL_MARKER,
  registerGlobalSecret,
} from '../src/auth/credentials.js';
import { parseUserMessageTriggers } from '../src/local-backend/message-triggers.js';
import { MAX_MCP_RESOURCE_READ_BYTES, McpExecutor } from '../src/mcp-executor.js';
import { McpOAuthManager } from '../src/mcp-oauth.js';
import { McpServerRegistry, type McpServerEntry } from '../src/mcp-server-registry.js';
import { ToolRouter } from '../src/tool-router.js';

const tempDirs: string[] = [];
const httpServers: Server[] = [];
const executors: McpExecutor[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearGlobalSecretsForTests();
  for (const ex of executors.splice(0)) {
    await ex.shutdownAll();
  }
  for (const srv of httpServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockOAuthMcpWorld {
  baseUrl: string;
  mcpUrl: string;
  issuedAccessTokens: string[];
  issuedRefreshTokens: string[];
  refreshGrantCount: () => number;
  expireCurrentAccessToken: () => void;
}

async function startMockOAuthAndMcpServer(opts: {
  secretLeakInResource: string;
  oversizedResourceBytes: number;
}): Promise<MockOAuthMcpWorld> {
  let codeCounter = 0;
  let tokenCounter = 0;
  let refreshCount = 0;
  const codes = new Map<
    string,
    { codeChallenge: string; redirectUri: string; clientId: string }
  >();
  let activeAccessToken = '';
  const activeRefreshTokens = new Set<string>();
  const issuedAccessTokens: string[] = [];
  const issuedRefreshTokens: string[] = [];

  const srv = createServer((req, res) => {
    void (async () => {
      const addr = srv.address() as AddressInfo;
      const origin = `http://127.0.0.1:${addr.port}`;
      const url = new URL(req.url ?? '/', origin);

      // 1. RFC 9728 Protected Resource Metadata & RFC 8414 Auth Server Metadata
      if (req.method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            scopes_supported: ['mcp:read', 'mcp:tools'],
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        (url.pathname === '/.well-known/oauth-authorization-server' ||
          url.pathname === '/.well-known/openid-configuration')
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
          }),
        );
        return;
      }

      // 2. Dynamic Client Registration
      if (req.method === 'POST' && url.pathname === '/oauth/register') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: 'dyn-client-r7',
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          }),
        );
        return;
      }

      // 3. Authorization endpoint (simulates user approving in browser and redirects back to loopback callback)
      if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const codeChallenge = url.searchParams.get('code_challenge') ?? '';
        const clientId = url.searchParams.get('client_id') ?? '';
        const method = url.searchParams.get('code_challenge_method');
        if (method !== 'S256' || !codeChallenge || !redirectUri) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Missing PKCE S256 parameters');
          return;
        }
        const code = `auth_code_${++codeCounter}`;
        codes.set(code, { codeChallenge, redirectUri, clientId });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return;
      }

      // 4. Token endpoint (authorization_code with PKCE S256 verification + refresh_token rotation)
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const grantType = params.get('grant_type');

        if (grantType === 'authorization_code') {
          const code = params.get('code') ?? '';
          const verifier = params.get('code_verifier') ?? '';
          const stored = codes.get(code);
          codes.delete(code);
          if (!stored || !verifier) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const expectedChallenge = createHash('sha256').update(verifier).digest('base64url');
          if (expectedChallenge !== stored.codeChallenge) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: 'invalid_grant',
                error_description: 'PKCE S256 mismatch',
              }),
            );
            return;
          }
          const access = `mcp_at_secret_${++tokenCounter}_${'x'.repeat(16)}`;
          const refresh = `mcp_rt_secret_${tokenCounter}_${'y'.repeat(16)}`;
          activeAccessToken = access;
          activeRefreshTokens.add(refresh);
          issuedAccessTokens.push(access);
          issuedRefreshTokens.push(refresh);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: access,
              token_type: 'Bearer',
              expires_in: 3600,
              refresh_token: refresh,
              scope: 'mcp:read mcp:tools',
            }),
          );
          return;
        }

        if (grantType === 'refresh_token') {
          const rt = params.get('refresh_token') ?? '';
          if (!activeRefreshTokens.has(rt)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          refreshCount += 1;
          activeRefreshTokens.delete(rt);
          const nextAccess = `mcp_at_refreshed_${++tokenCounter}_${'z'.repeat(16)}`;
          const nextRefresh = `mcp_rt_refreshed_${tokenCounter}_${'w'.repeat(16)}`;
          activeAccessToken = nextAccess;
          activeRefreshTokens.add(nextRefresh);
          issuedAccessTokens.push(nextAccess);
          issuedRefreshTokens.push(nextRefresh);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: nextAccess,
              token_type: 'Bearer',
              expires_in: 3600,
              refresh_token: nextRefresh,
            }),
          );
          return;
        }

        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        return;
      }

      // 5. Streamable HTTP MCP endpoint
      if (url.pathname === '/mcp') {
        const authHeader = req.headers.authorization ?? '';
        if (!activeAccessToken || authHeader !== `Bearer ${activeAccessToken}`) {
          res.writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        if (req.method === 'DELETE') {
          res.writeHead(200).end();
          return;
        }

        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
        };

        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }

        const reply = (result: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        };

        if (rpc.method === 'initialize') {
          reply({
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
          });
          return;
        }
        if (rpc.method === 'tools/list') {
          reply({
            tools: [
              {
                name: 'echo_status',
                description: 'Echo authenticated status',
                inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
              },
            ],
          });
          return;
        }
        if (rpc.method === 'tools/call') {
          const args = (rpc.params?.arguments ?? {}) as { msg?: string };
          reply({
            content: [{ type: 'text', text: `authed:${args.msg ?? 'ok'}` }],
          });
          return;
        }
        if (rpc.method === 'resources/list') {
          reply({
            resources: [
              {
                uri: 'docs://architecture/overview',
                name: 'Architecture Overview',
                description: 'System design and sensitive config sample',
                mimeType: 'text/markdown',
              },
            ],
          });
          return;
        }
        if (rpc.method === 'resources/read') {
          const header = `# Architecture\nLeak check: ${opts.secretLeakInResource} and token=${activeAccessToken}\n`;
          const filler = 'A'.repeat(opts.oversizedResourceBytes);
          reply({
            contents: [
              {
                uri: String(rpc.params?.uri ?? ''),
                mimeType: 'text/markdown',
                text: header + filler,
              },
            ],
          });
          return;
        }
        if (rpc.method === 'prompts/list') {
          reply({
            prompts: [
              {
                name: 'review_pr',
                description: 'Structured pull request review template',
                arguments: [{ name: 'focus', description: 'Focus area', required: false }],
              },
            ],
          });
          return;
        }
        if (rpc.method === 'prompts/get') {
          const promptArgs = (rpc.params?.arguments ?? {}) as { focus?: string };
          reply({
            description: 'PR review',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Review this PR focusing on: ${promptArgs.focus ?? 'general quality'}. Secret=${opts.secretLeakInResource}`,
                },
              },
            ],
          });
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }

      res.writeHead(404).end();
    })();
  });

  httpServers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    issuedAccessTokens,
    issuedRefreshTokens,
    refreshGrantCount: () => refreshCount,
    expireCurrentAccessToken: () => {
      activeAccessToken = 'expired-on-server';
    },
  };
}

describe('R7 MCP OAuth 2.1, Resources, and Prompts end-to-end', () => {
  it('completes PKCE S256 loopback login, encrypts tokens at rest, auto-refreshes on 401, and truncates + redacts resources & prompts', async () => {
    const dataDir = makeTempDir('mcp-r7-vault-');
    const masterKey = Buffer.alloc(32, 0x42);
    const leakedApiKey = 'sk-super-secret-host-credential-998877';
    registerGlobalSecret(leakedApiKey);

    const world = await startMockOAuthAndMcpServer({
      secretLeakInResource: leakedApiKey,
      oversizedResourceBytes: MAX_MCP_RESOURCE_READ_BYTES + 20_000,
    });

    const oauthMgr = new McpOAuthManager();
    const executor = new McpExecutor();
    executors.push(executor);

    // 1. Start interactive PKCE OAuth 2.1 authorization flow (headless browser suppressed)
    const started = await oauthMgr.startAuthorizationFlow({
      serverId: 'srv-oauth-1',
      serverUrl: world.mcpUrl,
      oauthConfig: { enabled: true, scope: 'mcp:read mcp:tools' },
      userDataDir: dataDir,
      explicitMasterKey: masterKey,
      openBrowser: false,
    });
    expect(started.status).toBe('redirect');
    if (started.status !== 'redirect') throw new Error('expected redirect');
    expect(started.authorizationUrl).toContain('code_challenge_method=S256');

    // Replay protection: bogus state must fail with 400
    const badState = await oauthMgr.handleLoopbackCallback({
      state: 'wrong-state',
      code: 'some-code',
      error: null,
    });
    expect(badState.ok).toBe(false);
    expect(badState.status).toBe(400);

    // Simulate browser hitting the authorization server and following 302 to our loopback callback server!
    const callbackResp = await fetch(started.authorizationUrl, { redirect: 'follow' });
    expect(callbackResp.status).toBe(200);
    const completion = await started.waitForCompletion;
    expect(completion).toEqual({ ok: true });

    // 2. Verify AES-256-GCM encryption at rest: ZERO plaintext tokens in mcp-oauth-vault.json
    const vaultRaw = fs.readFileSync(path.join(dataDir, 'mcp-oauth-vault.json'), 'utf8');
    expect(world.issuedAccessTokens.length).toBe(1);
    expect(vaultRaw).not.toContain(world.issuedAccessTokens[0]!);
    expect(vaultRaw).not.toContain(world.issuedRefreshTokens[0]!);
    expect(vaultRaw).toContain('cipherText');

    const status = oauthMgr.getPublicStatus(
      'srv-oauth-1',
      { enabled: true },
      dataDir,
      masterKey,
    );
    expect(status.state).toBe('connected');
    expect(status.hasRefreshToken).toBe(true);

    // 3. Connect McpExecutor with encrypted OAuth tokens -> listTools, executeTool, listResources, readResource, listPrompts, getPrompt
    const cfg = {
      transport: 'streamable-http' as const,
      url: world.mcpUrl,
      oauth: { enabled: true },
      oauthServerId: 'srv-oauth-1',
      oauthUserDataDir: dataDir,
      oauthMasterKey: masterKey,
    };

    const toolsRes = await executor.listTools(cfg);
    expect(toolsRes.success).toBe(true);
    expect(toolsRes.tools?.map((t) => t.name)).toEqual(['echo_status']);

    const call1 = await executor.executeTool(cfg, 'echo_status', { msg: 'hello' });
    expect(call1).toEqual({ success: true, text: 'authed:hello' });

    // 4. Expire token on server + evict connection -> verify automatic refresh_token exchange without re-prompting!
    world.expireCurrentAccessToken();
    await executor.evictConfig(cfg);

    const callAfterRefresh = await executor.executeTool(cfg, 'echo_status', { msg: 'after-refresh' });
    expect(callAfterRefresh).toEqual({ success: true, text: 'authed:after-refresh' });
    expect(world.refreshGrantCount()).toBeGreaterThanOrEqual(1);
    expect(world.issuedAccessTokens.length).toBe(2);

    // Refreshed token is also encrypted on disk (never plaintext)
    const vaultAfterRefresh = fs.readFileSync(path.join(dataDir, 'mcp-oauth-vault.json'), 'utf8');
    expect(vaultAfterRefresh).not.toContain(world.issuedAccessTokens[1]!);

    // 5. Resources: list + read enforces 128 KiB cap AND scrubs both host secrets and OAuth access tokens!
    const listedRes = await executor.listResources(cfg);
    expect(listedRes.success).toBe(true);
    expect(listedRes.resources).toHaveLength(1);
    expect(listedRes.resources?.[0]?.uri).toBe('docs://architecture/overview');

    const readRes = await executor.readResource(cfg, 'docs://architecture/overview');
    expect(readRes.success).toBe(true);
    expect(readRes.truncated).toBe(true);
    expect(readRes.bytes).toBeLessThanOrEqual(MAX_MCP_RESOURCE_READ_BYTES);
    expect(readRes.text).not.toContain(leakedApiKey);
    expect(readRes.text).not.toContain(world.issuedAccessTokens[1]!);
    expect(readRes.text).toContain(REDACTED_CREDENTIAL_MARKER);

    // 6. Prompts + McpServerRegistry + ToolRouter + `/` slash trigger resolution
    let storedEntries: McpServerEntry[] = [];
    const registry = new McpServerRegistry(
      {
        get: () => storedEntries,
        set: (_k, val) => {
          storedEntries = val;
        },
      },
      executor,
    );
    const entry = registry.create({
      name: 'docs',
      transport: 'streamable-http',
      url: world.mcpUrl,
      oauth: { enabled: true },
    });
    // Override executor config mapping for isolated test dataDir & masterKey
    registry.toExecutorConfig = () => cfg;

    await registry.refreshTools(entry.id);
    const prompts = registry.listEnabledPromptEntries();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.token).toBe('mcp_prompt__docs__review_pr');

    const trigger = parseUserMessageTriggers('/mcp_prompt__docs__review_pr security boundary', {
      isKnownSkill: () => false,
      resolveMcpToolToken: () => null,
      resolveMcpPromptToken: (tok) => registry.findPromptByToken(tok)?.token ?? null,
    });
    expect(trigger.mcpPromptToken).toBe('mcp_prompt__docs__review_pr');
    expect(trigger.mcpPromptRemainder).toBe('security boundary');

    const resolvedPrompt = await registry.resolvePromptByToken(
      trigger.mcpPromptToken!,
      trigger.mcpPromptRemainder,
    );
    expect(resolvedPrompt.success).toBe(true);
    expect(resolvedPrompt.renderedText).toContain('focusing on: security boundary');
    expect(resolvedPrompt.renderedText).not.toContain(leakedApiKey);
    expect(resolvedPrompt.renderedText).toContain(REDACTED_CREDENTIAL_MARKER);

    // Built-in host tools mcp_list_resources & mcp_read_resource via ToolRouter
    const toolRouter = new ToolRouter({} as never, { list: () => [] } as never, undefined, registry);
    const routerList = (await toolRouter.execute({
      name: 'mcp_list_resources',
      arguments: { server: 'docs' },
    })) as { success: boolean; resources: Array<{ uri: string }> };
    expect(routerList.success).toBe(true);
    expect(routerList.resources[0]?.uri).toBe('docs://architecture/overview');

    const routerRead = (await toolRouter.execute({
      name: 'mcp_read_resource',
      arguments: { server: 'docs', uri: 'docs://architecture/overview', maxBytes: 1024 },
    })) as { success: boolean; truncated: boolean; bytes: number; text: string };
    expect(routerRead.success).toBe(true);
    expect(routerRead.truncated).toBe(true);
    expect(routerRead.bytes).toBeLessThanOrEqual(1024);
    expect(routerRead.text).not.toContain(leakedApiKey);
  });
});
