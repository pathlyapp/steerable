/**
 * MCP OAuth 2.1 client manager (PKCE S256 + local loopback callback +
 * AES-256-GCM encrypted credential vault + automatic refresh).
 *
 * Security invariants:
 * - Plaintext access tokens, refresh tokens, client secrets, authorization
 *   codes, and PKCE verifiers NEVER enter `agent-mcp-servers.json` or logs.
 * - Encrypted at rest via `encryptHostSecretJson` / `decryptHostSecretJson`
 *   using the `CredentialBroker` AES-256-GCM master key in `<userDataDir>/mcp-oauth-vault.json` (0600).
 * - Every decrypted or issued token/secret is registered in `SecretRedactor`
 *   via `registerGlobalSecret`.
 * - Loopback callbacks validate a single-use 256-bit `state` parameter on
 *   `GET /oauth/mcp/callback` (hosted by `http-server.ts`, with an automatic
 *   ephemeral `127.0.0.1:0` fallback when invoked from headless CLI).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  auth,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

import {
  decryptHostSecretJson,
  encryptHostSecretJson,
  registerGlobalSecret,
  type EncryptedEnvelope,
} from './auth/credentials.js';
import { getUserDataDir } from './runtime.js';

export const MCP_OAUTH_CALLBACK_PATH = '/oauth/mcp/callback';
const PENDING_OAUTH_TTL_MS = 5 * 60 * 1_000;
const PROACTIVE_REFRESH_SKEW_MS = 15_000;

export interface McpOAuthConfig {
  enabled?: boolean;
  clientId?: string;
  scope?: string;
}

export type McpOAuthConnectionState = 'none' | 'connected' | 'expired' | 'pending';

export interface McpOAuthPublicStatus {
  enabled: boolean;
  state: McpOAuthConnectionState;
  expiresAt: string | null;
  hasRefreshToken: boolean;
  scope: string | null;
  updatedAt: string | null;
}

interface DecryptedVaultPayload {
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformationMixed;
  discoveryState?: OAuthDiscoveryState;
}

interface VaultRecord {
  envelope: EncryptedEnvelope;
  updatedAt: string;
  expiresAtMs: number | null;
  hasRefreshToken: boolean;
  scope: string | null;
}

interface VaultDocument {
  version: 1;
  records: Record<string, VaultRecord>;
}

function vaultFilePath(userDataDir = getUserDataDir()): string {
  return path.join(userDataDir, 'mcp-oauth-vault.json');
}

function readVaultDocument(userDataDir = getUserDataDir()): VaultDocument {
  const filePath = vaultFilePath(userDataDir);
  if (!existsSync(filePath)) {
    return { version: 1, records: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<VaultDocument>;
    if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
      return { version: 1, records: { ...parsed.records } };
    }
  } catch {
    // Corrupt vault falls back to empty rather than crashing host boot.
  }
  return { version: 1, records: {} };
}

function writeVaultDocument(doc: VaultDocument, userDataDir = getUserDataDir()): void {
  mkdirSync(userDataDir, { recursive: true });
  const filePath = vaultFilePath(userDataDir);
  writeFileSync(filePath, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission hardening on non-POSIX filesystems.
    }
  }
}

function registerOAuthSecrets(payload: DecryptedVaultPayload): void {
  if (payload.tokens?.access_token) {
    registerGlobalSecret(payload.tokens.access_token);
  }
  if (payload.tokens?.refresh_token) {
    registerGlobalSecret(payload.tokens.refresh_token);
  }
  if (
    payload.clientInformation &&
    'client_secret' in payload.clientInformation &&
    typeof payload.clientInformation.client_secret === 'string'
  ) {
    registerGlobalSecret(payload.clientInformation.client_secret);
  }
}

export function openSystemBrowserUrl(targetUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [parsed.toString()], { stdio: 'ignore', detached: true });
      child.unref();
      return true;
    }
    if (process.platform === 'win32') {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', parsed.toString()], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      });
      child.unref();
      return true;
    }
    const child = spawn('xdg-open', [parsed.toString()], { stdio: 'ignore', detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function renderCallbackHtml(ok: boolean, message: string): string {
  const safeMsg = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const title = ok ? 'MCP Authorization Complete' : 'MCP Authorization Failed';
  const accent = ok ? '#10b981' : '#ef4444';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; }
    .card { max-width: 420px; padding: 28px 32px; border-radius: 12px; background: #1e293b; border: 1px solid #334155; text-align: center; }
    .dot { width: 12px; height: 12px; border-radius: 9999px; background: ${accent}; display: inline-block; margin-bottom: 12px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #94a3b8; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${title}</h1>
    <p>${safeMsg}</p>
  </div>
</body>
</html>`;
}

export interface SteerableMcpOAuthProviderOptions {
  serverId: string;
  serverUrl: string;
  oauthConfig?: McpOAuthConfig;
  redirectUrl?: string;
  expectedState?: string;
  userDataDir?: string;
  explicitMasterKey?: Buffer;
  fetchFn?: FetchLike;
  onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
}

export class SteerableMcpOAuthProvider implements OAuthClientProvider {
  private codeVerifierValue: string | undefined;
  private refreshInFlight: Promise<void> | null = null;

  constructor(private readonly opts: SteerableMcpOAuthProviderOptions) {}

  private dataDir(): string {
    return this.opts.userDataDir ?? getUserDataDir();
  }

  private readDecrypted(): { record: VaultRecord | undefined; payload: DecryptedVaultPayload } {
    const doc = readVaultDocument(this.dataDir());
    const record = doc.records[this.opts.serverId];
    if (!record) return { record: undefined, payload: {} };
    try {
      const payload = decryptHostSecretJson<DecryptedVaultPayload>(
        record.envelope,
        this.opts.explicitMasterKey,
      );
      registerOAuthSecrets(payload);
      return { record, payload };
    } catch {
      return { record: undefined, payload: {} };
    }
  }

  private writeDecrypted(
    nextPayload: DecryptedVaultPayload,
    meta?: {
      expiresAtMs?: number | null;
      hasRefreshToken?: boolean;
      scope?: string | null;
    },
  ): void {
    registerOAuthSecrets(nextPayload);
    const doc = readVaultDocument(this.dataDir());
    const prev = doc.records[this.opts.serverId];
    const hasTokens = Boolean(nextPayload.tokens?.access_token);
    const hasClient = Boolean(nextPayload.clientInformation?.client_id);
    const hasDiscovery = Boolean(nextPayload.discoveryState?.authorizationServerUrl);
    if (!hasTokens && !hasClient && !hasDiscovery) {
      delete doc.records[this.opts.serverId];
      writeVaultDocument(doc, this.dataDir());
      return;
    }
    doc.records[this.opts.serverId] = {
      envelope: encryptHostSecretJson(nextPayload, this.opts.explicitMasterKey),
      updatedAt: new Date().toISOString(),
      expiresAtMs:
        meta?.expiresAtMs !== undefined ? meta.expiresAtMs : (prev?.expiresAtMs ?? null),
      hasRefreshToken:
        meta?.hasRefreshToken !== undefined
          ? meta.hasRefreshToken
          : Boolean(nextPayload.tokens?.refresh_token),
      scope:
        meta?.scope !== undefined
          ? meta.scope
          : (nextPayload.tokens?.scope ?? prev?.scope ?? null),
    };
    writeVaultDocument(doc, this.dataDir());
  }

  get redirectUrl(): string {
    return this.opts.redirectUrl ?? 'http://127.0.0.1/oauth/mcp/callback';
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirectUris = this.opts.redirectUrl
      ? [this.opts.redirectUrl]
      : ['http://127.0.0.1/oauth/mcp/callback'];
    return {
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'Steerable MCP Client',
      ...(this.opts.oauthConfig?.scope ? { scope: this.opts.oauthConfig.scope } : {}),
    };
  }

  state(): string {
    return this.opts.expectedState ?? randomBytes(24).toString('base64url');
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const { payload } = this.readDecrypted();
    if (payload.clientInformation) return payload.clientInformation;
    if (this.opts.oauthConfig?.clientId?.trim()) {
      return { client_id: this.opts.oauthConfig.clientId.trim() };
    }
    return undefined;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    const { payload } = this.readDecrypted();
    this.writeDecrypted({ ...payload, clientInformation });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const { record, payload } = this.readDecrypted();
    const current = payload.tokens;
    if (!current) return undefined;

    // Proactively refresh near/after expiry when a refresh_token is available
    // and we are not already inside a refresh call.
    if (
      !this.opts.onRedirect &&
      !this.refreshInFlight &&
      record?.expiresAtMs != null &&
      Date.now() >= record.expiresAtMs - PROACTIVE_REFRESH_SKEW_MS &&
      current.refresh_token
    ) {
      this.refreshInFlight = (async () => {
        try {
          await auth(this, {
            serverUrl: this.opts.serverUrl,
            scope: this.opts.oauthConfig?.scope,
            fetchFn: this.opts.fetchFn,
          });
        } catch {
          // Reactive 401 handler on StreamableHTTPClientTransport will surface auth errors if refresh failed.
        } finally {
          this.refreshInFlight = null;
        }
      })();
      await this.refreshInFlight;
      return this.readDecrypted().payload.tokens;
    }

    return current;
  }

  saveTokens(tokens: OAuthTokens): void {
    const { record, payload } = this.readDecrypted();
    const mergedTokens: OAuthTokens = {
      ...tokens,
      ...(tokens.refresh_token
        ? { refresh_token: tokens.refresh_token }
        : payload.tokens?.refresh_token
          ? { refresh_token: payload.tokens.refresh_token }
          : {}),
    };
    const expiresAtMs =
      typeof mergedTokens.expires_in === 'number' && Number.isFinite(mergedTokens.expires_in)
        ? Date.now() + Math.max(0, Math.floor(mergedTokens.expires_in * 1_000))
        : null;
    this.writeDecrypted(
      { ...payload, tokens: mergedTokens },
      {
        expiresAtMs,
        hasRefreshToken: Boolean(mergedTokens.refresh_token),
        scope: mergedTokens.scope ?? record?.scope ?? this.opts.oauthConfig?.scope ?? null,
      },
    );
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.opts.onRedirect) {
      await this.opts.onRedirect(authorizationUrl);
      return;
    }
    throw new UnauthorizedError(
      'MCP OAuth authorization required. Click "Sign in" in Settings or run "mcp login <name>".',
    );
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.codeVerifierValue = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.codeVerifierValue) {
      throw new Error('Missing PKCE code_verifier for MCP OAuth exchange');
    }
    return this.codeVerifierValue;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.readDecrypted().payload.discoveryState;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    const { payload } = this.readDecrypted();
    this.writeDecrypted({ ...payload, discoveryState: state });
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    const { payload } = this.readDecrypted();
    if (scope === 'verifier') {
      this.codeVerifierValue = undefined;
      return;
    }
    if (scope === 'all') {
      this.codeVerifierValue = undefined;
      this.writeDecrypted({}, { expiresAtMs: null, hasRefreshToken: false, scope: null });
      return;
    }
    const next: DecryptedVaultPayload = { ...payload };
    if (scope === 'tokens') delete next.tokens;
    if (scope === 'client') delete next.clientInformation;
    if (scope === 'discovery') delete next.discoveryState;
    this.writeDecrypted(next, scope === 'tokens' ? { expiresAtMs: null, hasRefreshToken: false } : undefined);
  }
}

interface PendingOAuthFlow {
  state: string;
  serverId: string;
  serverUrl: string;
  provider: SteerableMcpOAuthProvider;
  fetchFn?: FetchLike;
  createdAtMs: number;
  timer: ReturnType<typeof setTimeout>;
  ephemeralServer?: Server;
  onAuthorized?: () => Promise<void> | void;
  resolveCompletion: (result: { ok: boolean; error?: string }) => void;
  completion: Promise<{ ok: boolean; error?: string }>;
}

export interface StartMcpOAuthFlowOptions {
  serverId: string;
  serverUrl: string;
  oauthConfig?: McpOAuthConfig;
  userDataDir?: string;
  explicitMasterKey?: Buffer;
  fetchFn?: FetchLike;
  /** Default true in Settings/CLI; set false in programmatic tests to inspect `authorizationUrl` directly. */
  openBrowser?: boolean;
  timeoutMs?: number;
  onAuthorized?: () => Promise<void> | void;
}

export type StartMcpOAuthFlowResult =
  | {
      status: 'authorized';
      waitForCompletion: Promise<{ ok: boolean; error?: string }>;
    }
  | {
      status: 'redirect';
      authorizationUrl: string;
      callbackUrl: string;
      state: string;
      browserOpened: boolean;
      waitForCompletion: Promise<{ ok: boolean; error?: string }>;
    };

export class McpOAuthManager {
  private hostLoopbackBaseUrl: string | null = null;
  private readonly pendingByState = new Map<string, PendingOAuthFlow>();
  private readonly pendingStateByServerId = new Map<string, string>();

  /** Called by `http-server.ts` once its loopback port is bound (or closed). */
  setHostLoopbackOrigin(origin: string | null): void {
    this.hostLoopbackBaseUrl = origin ? origin.replace(/\/+$/, '') : null;
  }

  getPublicStatus(
    serverId: string,
    oauthConfig?: McpOAuthConfig,
    userDataDir = getUserDataDir(),
    explicitMasterKey?: Buffer,
  ): McpOAuthPublicStatus {
    const doc = readVaultDocument(userDataDir);
    const record = doc.records[serverId];
    const pendingState = this.pendingStateByServerId.get(serverId);
    const isPending = Boolean(pendingState && this.pendingByState.has(pendingState));
    const enabled = Boolean(oauthConfig?.enabled || record || isPending);

    if (!record) {
      return {
        enabled,
        state: isPending ? 'pending' : 'none',
        expiresAt: null,
        hasRefreshToken: false,
        scope: oauthConfig?.scope ?? null,
        updatedAt: null,
      };
    }

    let hasAccessToken = false;
    try {
      const payload = decryptHostSecretJson<DecryptedVaultPayload>(
        record.envelope,
        explicitMasterKey,
      );
      registerOAuthSecrets(payload);
      hasAccessToken = Boolean(payload.tokens?.access_token);
    } catch {
      hasAccessToken = false;
    }

    if (!hasAccessToken) {
      return {
        enabled,
        state: isPending ? 'pending' : 'none',
        expiresAt: null,
        hasRefreshToken: false,
        scope: record.scope ?? oauthConfig?.scope ?? null,
        updatedAt: record.updatedAt,
      };
    }

    const expired =
      record.expiresAtMs != null &&
      Date.now() >= record.expiresAtMs &&
      !record.hasRefreshToken;

    return {
      enabled,
      state: isPending ? 'pending' : expired ? 'expired' : 'connected',
      expiresAt: record.expiresAtMs != null ? new Date(record.expiresAtMs).toISOString() : null,
      hasRefreshToken: record.hasRefreshToken,
      scope: record.scope ?? oauthConfig?.scope ?? null,
      updatedAt: record.updatedAt,
    };
  }

  hasStoredTokens(
    serverId: string,
    userDataDir = getUserDataDir(),
    explicitMasterKey?: Buffer,
  ): boolean {
    const status = this.getPublicStatus(serverId, undefined, userDataDir, explicitMasterKey);
    return status.state === 'connected' || (status.state === 'expired' && status.hasRefreshToken);
  }

  clearCredentials(serverId: string, userDataDir = getUserDataDir()): boolean {
    const existingPending = this.pendingStateByServerId.get(serverId);
    if (existingPending) {
      this.cleanupPending(existingPending, { ok: false, error: 'OAuth credentials cleared' });
    }
    const doc = readVaultDocument(userDataDir);
    const existed = Boolean(doc.records[serverId]);
    if (existed) {
      delete doc.records[serverId];
      writeVaultDocument(doc, userDataDir);
    }
    return existed;
  }

  createRuntimeProvider(options: {
    serverId: string;
    serverUrl: string;
    oauthConfig?: McpOAuthConfig;
    userDataDir?: string;
    explicitMasterKey?: Buffer;
    fetchFn?: FetchLike;
  }): SteerableMcpOAuthProvider {
    return new SteerableMcpOAuthProvider(options);
  }

  async startAuthorizationFlow(
    options: StartMcpOAuthFlowOptions,
  ): Promise<StartMcpOAuthFlowResult> {
    const prevPendingState = this.pendingStateByServerId.get(options.serverId);
    if (prevPendingState) {
      this.cleanupPending(prevPendingState, {
        ok: false,
        error: 'Superseded by a newer OAuth login attempt',
      });
    }

    const state = randomBytes(32).toString('base64url');
    let ephemeralServer: Server | undefined;
    let callbackUrl: string;

    if (this.hostLoopbackBaseUrl) {
      callbackUrl = `${this.hostLoopbackBaseUrl}${MCP_OAUTH_CALLBACK_PATH}`;
    } else {
      const bound = await this.startEphemeralCallbackServer();
      ephemeralServer = bound.server;
      callbackUrl = bound.callbackUrl;
    }

    let capturedAuthUrl: URL | null = null;
    const provider = new SteerableMcpOAuthProvider({
      serverId: options.serverId,
      serverUrl: options.serverUrl,
      oauthConfig: options.oauthConfig,
      redirectUrl: callbackUrl,
      expectedState: state,
      userDataDir: options.userDataDir,
      explicitMasterKey: options.explicitMasterKey,
      fetchFn: options.fetchFn,
      onRedirect: (url) => {
        capturedAuthUrl = url;
      },
    });

    let authResult: 'AUTHORIZED' | 'REDIRECT';
    try {
      authResult = await auth(provider, {
        serverUrl: options.serverUrl,
        scope: options.oauthConfig?.scope,
        fetchFn: options.fetchFn,
      });
    } catch (err) {
      ephemeralServer?.close();
      throw err;
    }

    if (authResult === 'AUTHORIZED') {
      ephemeralServer?.close();
      await options.onAuthorized?.();
      return {
        status: 'authorized',
        waitForCompletion: Promise.resolve({ ok: true }),
      };
    }

    if (!capturedAuthUrl) {
      ephemeralServer?.close();
      throw new Error('MCP OAuth flow requested redirect without producing an authorization URL');
    }

    let resolveCompletion!: (res: { ok: boolean; error?: string }) => void;
    const completion = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      resolveCompletion = resolve;
    });

    const ttlMs = Math.max(5_000, options.timeoutMs ?? PENDING_OAUTH_TTL_MS);
    const timer = setTimeout(() => {
      this.cleanupPending(state, { ok: false, error: 'MCP OAuth login timed out waiting for browser callback' });
    }, ttlMs);
    timer.unref?.();

    this.pendingByState.set(state, {
      state,
      serverId: options.serverId,
      serverUrl: options.serverUrl,
      provider,
      fetchFn: options.fetchFn,
      createdAtMs: Date.now(),
      timer,
      ephemeralServer,
      onAuthorized: options.onAuthorized,
      resolveCompletion,
      completion,
    });
    this.pendingStateByServerId.set(options.serverId, state);

    const authorizationUrl = (capturedAuthUrl as URL).toString();
    const browserOpened =
      options.openBrowser !== false ? openSystemBrowserUrl(authorizationUrl) : false;

    return {
      status: 'redirect',
      authorizationUrl,
      callbackUrl,
      state,
      browserOpened,
      waitForCompletion: completion,
    };
  }

  async handleLoopbackCallback(params: {
    state: string | null;
    code: string | null;
    error: string | null;
    errorDescription?: string | null;
  }): Promise<{ ok: boolean; status: number; html: string; serverId?: string }> {
    const state = params.state?.trim() ?? '';
    if (!state) {
      return {
        ok: false,
        status: 400,
        html: renderCallbackHtml(false, 'Missing OAuth state parameter.'),
      };
    }
    const flow = this.pendingByState.get(state);
    if (!flow) {
      return {
        ok: false,
        status: 400,
        html: renderCallbackHtml(
          false,
          'This authorization session is invalid or has already expired. Please try signing in again.',
        ),
      };
    }

    // Single-use state consumption before network exchange prevents replay.
    this.pendingByState.delete(state);
    if (this.pendingStateByServerId.get(flow.serverId) === state) {
      this.pendingStateByServerId.delete(flow.serverId);
    }
    clearTimeout(flow.timer);

    if (params.error) {
      const msg = params.errorDescription
        ? `${params.error}: ${params.errorDescription}`
        : params.error;
      this.closeEphemeral(flow.ephemeralServer);
      flow.resolveCompletion({ ok: false, error: msg });
      return {
        ok: false,
        status: 400,
        html: renderCallbackHtml(false, `Authorization declined (${msg}).`),
        serverId: flow.serverId,
      };
    }

    const code = params.code?.trim() ?? '';
    if (!code) {
      this.closeEphemeral(flow.ephemeralServer);
      flow.resolveCompletion({ ok: false, error: 'Missing authorization code' });
      return {
        ok: false,
        status: 400,
        html: renderCallbackHtml(false, 'Missing authorization code in callback.'),
        serverId: flow.serverId,
      };
    }

    try {
      const outcome = await auth(flow.provider, {
        serverUrl: flow.serverUrl,
        authorizationCode: code,
        fetchFn: flow.fetchFn,
      });
      if (outcome !== 'AUTHORIZED') {
        throw new Error('Token exchange did not complete authorization');
      }
      await flow.onAuthorized?.();
      this.closeEphemeral(flow.ephemeralServer);
      flow.resolveCompletion({ ok: true });
      return {
        ok: true,
        status: 200,
        html: renderCallbackHtml(
          true,
          'You are now signed in. You may close this browser tab and return to the application.',
        ),
        serverId: flow.serverId,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.closeEphemeral(flow.ephemeralServer);
      flow.resolveCompletion({ ok: false, error: msg });
      return {
        ok: false,
        status: 500,
        html: renderCallbackHtml(false, 'Token exchange failed. Please retry from the application.'),
        serverId: flow.serverId,
      };
    }
  }

  private cleanupPending(state: string, outcome: { ok: boolean; error?: string }): void {
    const flow = this.pendingByState.get(state);
    if (!flow) return;
    this.pendingByState.delete(state);
    if (this.pendingStateByServerId.get(flow.serverId) === state) {
      this.pendingStateByServerId.delete(flow.serverId);
    }
    clearTimeout(flow.timer);
    this.closeEphemeral(flow.ephemeralServer);
    flow.resolveCompletion(outcome);
  }

  private closeEphemeral(server?: Server): void {
    if (!server) return;
    try {
      server.close();
    } catch {
      // Ignore already-closed ephemeral listener.
    }
  }

  private async startEphemeralCallbackServer(): Promise<{
    server: Server;
    callbackUrl: string;
  }> {
    const server = createServer((req, res) => {
      void (async () => {
        const host = req.headers.host ?? '';
        if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden host');
          return;
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method !== 'GET' || url.pathname !== MCP_OAUTH_CALLBACK_PATH) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const result = await this.handleLoopbackCallback({
          state: url.searchParams.get('state'),
          code: url.searchParams.get('code'),
          error: url.searchParams.get('error'),
          errorDescription: url.searchParams.get('error_description'),
        });
        res.writeHead(result.status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(result.html);
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.unref();
    const port = (server.address() as AddressInfo).port;
    return {
      server,
      callbackUrl: `http://127.0.0.1:${port}${MCP_OAUTH_CALLBACK_PATH}`,
    };
  }
}

export const mcpOAuthManager = new McpOAuthManager();
