/**
 * BS 模式 HTTP server：把 CS（Electron）模式下挂在 IPC 后面的同一组服务
 * 暴露成真正的 HTTP 接口，并托管 apps/web/dist 静态产物。
 *
 * 路由分三层：
 *   - `/api/v2/*`        → LocalBackendRouter（chat / 设置 / 技能 / MCP …），
 *                          与 Electron 下 `local-backend:request` 同一入口；
 *                          流式路径（chats/:id/run|send|agent、…/regenerate）
 *                          走 handleStream，响应即标准 SSE。
 *   - `GET /api/v2/events` → SseBus 事件总线（替代 webContents.send 广播）。
 *   - `/host/*`          → preload 里 direct-IPC 能力的 HTTP 等价物
 *                          （terminal / local / approval 为宿主自带；
 *                          场景包路由经 host/http-routes 注册表匹配）。
 *
 * 安全约定：默认绑定 127.0.0.1。仅绑回环挡不住 DNS rebinding（恶意网站
 * 重绑定后受害者浏览器即同源驱动本服务），所以有两道门：
 *   1. Host 白名单——所有请求（含静态）的 Host 必须是 127.0.0.1 /
 *      localhost / [::1]，浏览器无法伪造 Host，rebinding 在此被拒；
 *   2. Bearer token——每次启动随机生成，经 index.html 注入
 *      `window.__DEEPPATH_BS__.token`；`/api/v2/*` 与 `/host/*` 全部要求
 *      `Authorization: Bearer <token>`（EventSource 不能设头，SSE 走
 *      `?token=` query）。静态资源不验 token（浏览器要靠它拿到 token）。
 * 不要绑到非回环地址，那会把 shell / 文件读写 / 场景包工具控制暴露给整个
 * 网络（token 只能挡没有 token 的人）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import type { LocalBackendRouter } from '../local-backend/router.js';
import type { PackBackendBinaryResponse } from '../local-backend/pack-backend-routes.js';
import { getActiveCoreLoopStreamId } from '../local-backend/coreloop-stream.js';
import { getSidecarSupervisor } from '../llm/index.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import type { LocalExecutor, LocalExecRequest, LocalExecResult, LocalFileReadRequest, LocalFileWriteRequest, LocalOpenRequest, CommandSafetyConfigPayload } from '../local-executor.js';
import type { LocalScriptRegistry, CreateLocalScriptInput } from '../local-script-registry.js';
import type { TerminalManager, TerminalSpawnOptions } from '../terminal-manager.js';
import { matchPackHttpRoute } from '../host/http-routes.js';
import type { createApprovalBridge } from '../sidecar/reverse-approval.js';
import type { createAskUserBridge } from '../sidecar/reverse-ask-user.js';
import { appearanceBootstrapScript } from '../storage/appearance-settings.js';
import { getBrand } from '../brand.js';
import { saveAttachmentFiles } from '../attachments.js';
import { selectNativeDirectory } from '../native-folder-dialog.js';
import type { SseBus } from './sse-bus.js';
import {
  LOCAL_DEFAULT_PRINCIPAL,
  getAuthProvider,
  parseOriginChannel,
  resolvePublicBootstrap,
  type OriginChannel,
  type Principal,
} from '../auth/index.js';
import { getHostActivitySnapshot } from '../local-backend/turn-security-context.js';
import { isHostRouteAllowed } from '../host-tools.js';
import { getResolvedHostTools } from '../host-tools-runtime.js';
import { MCP_OAUTH_CALLBACK_PATH, mcpOAuthManager } from '../mcp-oauth.js';

/** 与 router.handleStream 内部的路由正则保持一致——只有这些路径是流式。 */
const STREAM_PATH_PATTERNS = [
  /^\/api\/v2\/chats\/[^/]+\/(send|run|agent)$/,
  /^\/api\/v2\/chats\/[^/]+\/messages\/[^/]+\/(regenerate|edit)$/,
];

/**
 * 请求体上限。会话附件（`/host/attachments/save`）在浏览器模式走 base64，
 * 相对原始字节膨胀约 4/3，所以这里必须比 `ATTACHMENT_MAX_BYTES`（25MB，
 * 按**解码后**字节校验）留出足够 headroom，否则一个合法的 20MB 文件也会
 * 在进到 saveAttachmentFiles 之前就被 body 上限挡掉。批量多个文件共享同一
 * 上限（超出返回 413，前端据此提示用户分开上传）。
 */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** body 超限专用错误：外层据此回 413 + 可读原因，而不是笼统的 500。 */
class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body too large (max ${Math.round(limit / 1024 / 1024)}MB)`);
    this.name = 'BodyTooLargeError';
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/** Runs before built-in routing; `handled` short-circuits the request. */
export interface BsMiddleware {
  (req: IncomingMessage, res: ServerResponse): Promise<'handled' | 'pass'>;
}

export interface BsServerDeps {
  store: ScopedStore;
  localBackendRouter: LocalBackendRouter;
  localExecutor: LocalExecutor;
  localScriptRegistry: LocalScriptRegistry;
  terminalManager: TerminalManager;
  approvalBridge: ReturnType<typeof createApprovalBridge>;
  askUserBridge: ReturnType<typeof createAskUserBridge>;
  maybeExecInTerminal: (req: LocalExecRequest) => Promise<LocalExecResult | null>;
  bus: SseBus;
  /** apps/web/dist 的绝对路径。 */
  webDistDir: string;
  /** Bearer token；缺省每次启动随机生成。测试注入固定值。 */
  authToken?: string;
  /**
   * Trusted product middleware, invoked in order after Host validation and
   * before authentication. This position lets a product own public sign-in
   * and identity-provider callback routes without weakening built-in routes.
   */
  middleware?: readonly BsMiddleware[];
}

/** Host 白名单：仅回环（可带端口）。浏览器禁止伪造 Host，rebinding 到此为止。 */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data ?? null);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

type ParsedByteRange =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number };

function parseByteRange(header: string | string[] | undefined, size: number): ParsedByteRange {
  if (header === undefined) return { kind: 'none' };
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return { kind: 'none' };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
  if (!match) return { kind: 'invalid' };
  const [, startText, endText] = match;
  if (!startText && !endText) return { kind: 'invalid' };
  if (size <= 0) return { kind: 'invalid' };
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const start = Math.max(0, size - suffix);
    return { kind: 'range', start, end: size - 1 };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: 'invalid' };
  if (!endText) return { kind: 'range', start, end: size - 1 };
  const requestedEnd = Number(endText);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return { kind: 'invalid' };
  return { kind: 'range', start, end: Math.min(requestedEnd, size - 1) };
}

function contentDispositionInline(fileName: string | undefined): string | undefined {
  if (!fileName) return undefined;
  const ascii = fileName.replace(/[^\x20-\x7E]+/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName);
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function sendBinaryResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: PackBackendBinaryResponse,
): Promise<void> {
  const disposition = contentDispositionInline(response.fileName);
  if (response.kind === 'bytes') {
    const headers: Record<string, string | number> = {
      'Content-Type': response.contentType,
      'Content-Length': response.body.byteLength,
      'Cache-Control': response.cacheControl ?? 'private, no-store',
    };
    if (disposition) headers['Content-Disposition'] = disposition;
    res.writeHead(response.status, headers);
    res.end(req.method === 'HEAD' ? undefined : response.body);
    return;
  }

  let fileStat;
  try {
    fileStat = await stat(response.filePath);
  } catch {
    sendJson(res, 404, { detail: 'file not found' });
    return;
  }
  if (!fileStat.isFile()) {
    sendJson(res, 404, { detail: 'file not found' });
    return;
  }

  const size = fileStat.size;
  const etag = response.etag ?? `W/"${size}-${Math.round(fileStat.mtimeMs)}"`;
  const range = response.status === 200 ? parseByteRange(req.headers.range, size) : { kind: 'none' as const };
  if (range.kind === 'invalid') {
    res.writeHead(416, {
      'Content-Range': `bytes */${size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }

  const headers: Record<string, string | number> = {
    'Content-Type': response.contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': response.cacheControl ?? 'private, no-cache',
    ETag: etag,
  };
  if (disposition) headers['Content-Disposition'] = disposition;

  if (range.kind === 'range') {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    headers['Content-Length'] = range.end - range.start + 1;
    res.writeHead(206, headers);
  } else {
    headers['Content-Length'] = size;
    res.writeHead(response.status, headers);
  }

  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }

  const stream = createReadStream(
    response.filePath,
    range.kind === 'range' ? { start: range.start, end: range.end } : undefined,
  );
  const onResClose = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on('close', onResClose);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      res.off('close', onResClose);
      resolve();
    };
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      res.off('close', onResClose);
      if (!res.headersSent) {
        sendJson(res, 500, { detail: 'failed to read file' });
        resolve();
        return;
      }
      res.destroy(err);
      reject(err);
    });
    stream.on('close', done);
    res.on('finish', done);
    stream.pipe(res);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError(MAX_BODY_BYTES);
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

function asRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

export function createBsServer(deps: BsServerDeps): Server {
  const {
    localBackendRouter,
    localExecutor,
    localScriptRegistry,
    terminalManager,
    approvalBridge,
    askUserBridge,
    maybeExecInTerminal,
    bus,
    webDistDir,
  } = deps;
  const middleware = deps.middleware ?? [];
  const authToken = deps.authToken ?? randomBytes(24).toString('base64url');

  /** `/api/v2/*` 与 `/host/*` 的 Bearer 门；EventSource 不能设头，收 query token。 */
  function isAuthorized(req: IncomingMessage, url: URL): boolean {
    if (req.headers.authorization === `Bearer ${authToken}`) return true;
    return url.searchParams.get('token') === authToken;
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    principal: Principal | undefined,
    originChannel: OriginChannel,
  ): Promise<void> {
    const isStream = req.method === 'POST' && STREAM_PATH_PATTERNS.some((p) => p.test(pathname));
    const body = req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT'
      ? await readJsonBody(req)
      : undefined;
    const search = new URL(req.url ?? '/', 'http://bs.local').search;
    const request = {
      method: req.method ?? 'GET',
      path: `${pathname}${search}`,
      body,
      originChannel,
      ...(principal ? { principal } : {}),
    };

    if (isStream) {
      const controller = new AbortController();
      // 浏览器关页/取消 fetch → 中止 agent 循环（对齐 Electron 的 cancelStream）。
      req.on('close', () => controller.abort());
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      try {
        const result = await localBackendRouter.handleStream(
          request,
          (chunk) => res.write(chunk),
          { signal: controller.signal },
        );
        log.info(`[bs] stream ${request.method} ${pathname} -> ${result.status}`);
      } catch (err) {
        log.error(`[bs] stream ${request.method} ${pathname} threw`, err);
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ message: 'internal error' })}\n\n`);
        } catch { /* client gone */ }
      } finally {
        res.end();
      }
      return;
    }

    try {
      const response = typeof localBackendRouter.handleRaw === 'function'
        ? await localBackendRouter.handleRaw({ ...request, headers: req.headers })
        : await localBackendRouter.handle(request);
      log.info(`[bs] ${request.method} ${pathname} -> ${response.status}`);
      if ('kind' in response) {
        await sendBinaryResponse(req, res, response);
      } else {
        sendJson(res, response.status, response.data);
      }
    } catch (err) {
      log.error(`[bs] ${request.method} ${pathname} threw`, err);
      if (!res.headersSent) sendJson(res, 500, { detail: 'internal error' });
      else res.end();
    }
  }

  /** `/host/*`：preload direct-IPC 的 HTTP 等价物。全部 POST JSON，除标记 GET 的。 */
  async function handleHost(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    principal: Principal | undefined,
    originChannel: OriginChannel,
  ): Promise<void> {
    const body = asRecord(await readJsonBody(req));
    const method = req.method ?? 'GET';
    if (!isHostRouteAllowed(pathname, getResolvedHostTools())) {
      sendJson(res, 403, { detail: 'Host route is disabled for this product' });
      return;
    }

    if (method === 'GET' && pathname === '/host/health/activity') {
      sendJson(res, 200, getHostActivitySnapshot());
      return;
    }

    if (method === 'GET' && pathname === '/host/info') {
      const brand = getBrand();
      sendJson(res, 200, {
        runtime: 'bs',
        platform: process.platform,
        flavor: brand.flavor,
        brandName: brand.displayName,
      });
      return;
    }

    // ─── terminal（对齐 main.ts 的 terminal:* IPC） ───
    if (method === 'GET' && pathname === '/host/terminal/list') {
      sendJson(res, 200, terminalManager.list());
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/spawn') {
      if (req.headers.accept === 'text/event-stream') {
        // The panel owns this PTY through its response connection, including
        // when the renderer disappears before it receives the session id.
        if (res.destroyed) return;
        const session = terminalManager.spawn(body as TerminalSpawnOptions, 'independent');
        const onExit = (id: string) => {
          if (id === session.id) res.end();
        };
        terminalManager.on('exit', onExit);
        res.once('close', () => {
          terminalManager.off('exit', onExit);
          if (!res.writableEnded) terminalManager.kill(session.id);
        });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          'X-Terminal-Id': session.id,
        });
        res.write(': connected\n\n');
        return;
      }
      sendJson(res, 200, terminalManager.spawn(body as TerminalSpawnOptions));
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/ensure') {
      const session = terminalManager.ensurePrimary(body as TerminalSpawnOptions);
      // 对齐 Electron ensure：附带 attach 前的 replay buffer，前端补写一次。
      const replay = terminalManager.getReplayBuffer(session.id);
      sendJson(res, 200, { session, replay: replay ?? '' });
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/write') {
      sendJson(res, 200, terminalManager.write(String(body.id ?? ''), String(body.data ?? '')));
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/resize') {
      sendJson(res, 200, terminalManager.resize(String(body.id ?? ''), Number(body.cols ?? 80), Number(body.rows ?? 24)));
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/kill') {
      sendJson(res, 200, terminalManager.kill(String(body.id ?? '')));
      return;
    }
    if (method === 'POST' && pathname === '/host/terminal/exec') {
      let id = typeof body.id === 'string' ? body.id : undefined;
      if (!id) id = terminalManager.ensurePrimary().id;
      try {
        const result = await terminalManager.exec(id, String(body.command ?? ''), body.timeoutMs as number | undefined);
        sendJson(res, 200, result);
      } catch (err) {
        log.error('[bs] terminal execution failed', err);
        sendJson(res, 200, {
          success: false,
          exitCode: -1,
          stdout: '',
          stderr: 'terminal execution failed',
          truncated: false,
          durationMs: 0,
        });
      }
      return;
    }

    // ─── 轮中转向（对齐 local-backend:steer IPC；不走 router） ───
    if (method === 'POST' && pathname === '/host/steer') {
      const chatId = typeof body.chatId === 'string' ? body.chatId : '';
      const content = typeof body.content === 'string' ? body.content : '';
      if (!chatId || !content.trim()) {
        sendJson(res, 200, { ok: false, reason: 'invalid_params' });
        return;
      }
      const streamId = getActiveCoreLoopStreamId(chatId);
      const supervisor = getSidecarSupervisor();
      if (!streamId || !supervisor) {
        sendJson(res, 200, { ok: false, reason: 'no_active_coreloop_turn' });
        return;
      }
      const execPolicy =
        body.execPolicy === 'full' || body.execPolicy === 'workspace'
          ? body.execPolicy
          : undefined;
      const ok = await supervisor.steerChat(streamId, content, execPolicy);
      // 与 main.ts 同理：接受即落库，重开对话能看到这条注入的用户消息。
      if (ok) await deps.store.addMessage(chatId, 'user', content);
      sendJson(res, 200, { ok, ...(ok ? {} : { reason: 'stream_not_active' }) });
      return;
    }

    // ─── approval（对齐 approval:decide IPC） ───
    if (method === 'POST' && pathname === '/host/approval/decide') {
      sendJson(res, 200, await approvalBridge.decide(body));
      return;
    }
    if (method === 'GET' && pathname === '/host/approval/pending') {
      sendJson(res, 200, approvalBridge.pending());
      return;
    }

    // ─── ask_user（对齐 ask-user:answer IPC） ───
    if (method === 'POST' && pathname === '/host/ask-user/answer') {
      sendJson(res, 200, askUserBridge.answer(body));
      return;
    }
    if (method === 'GET' && pathname === '/host/ask-user/pending') {
      sendJson(res, 200, askUserBridge.pending());
      return;
    }

    // ─── local（对齐 local:* IPC） ───
    if (method === 'POST' && pathname === '/host/local/select-directory') {
      const title = typeof body.title === 'string' ? body.title : undefined;
      sendJson(res, 200, await selectNativeDirectory({ title }));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/exec-shell') {
      const request = body as unknown as LocalExecRequest;
      const viaTerminal = await maybeExecInTerminal(request);
      sendJson(res, 200, viaTerminal ?? (await localExecutor.executeShell(request)));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/read-file') {
      sendJson(res, 200, await localExecutor.readLocalFile(body as unknown as LocalFileReadRequest));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/write-file') {
      sendJson(res, 200, await localExecutor.writeLocalFile(body as unknown as LocalFileWriteRequest));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/open-path') {
      sendJson(res, 200, await localExecutor.openLocalTarget(body as unknown as LocalOpenRequest));
      return;
    }
    if (method === 'GET' && pathname === '/host/local/scripts') {
      sendJson(res, 200, localScriptRegistry.list());
      return;
    }
    if (method === 'POST' && pathname === '/host/local/scripts/add') {
      sendJson(res, 200, localScriptRegistry.create(body as unknown as CreateLocalScriptInput));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/scripts/update') {
      sendJson(res, 200, localScriptRegistry.update(String(body.id ?? ''), (body.updates ?? {}) as Partial<CreateLocalScriptInput>));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/scripts/delete') {
      localScriptRegistry.delete(String(body.id ?? ''));
      sendJson(res, 200, { success: true });
      return;
    }
    if (method === 'POST' && pathname === '/host/local/scripts/run') {
      const script = localScriptRegistry.getById(String(body.id ?? ''));
      if (!script) {
        sendJson(res, 200, { success: false, error: `Script not found: ${String(body.id ?? '')}` });
        return;
      }
      sendJson(res, 200, await localExecutor.executeShell({
        command: script.command,
        cwd: script.cwd,
        timeout: script.timeout,
      }));
      return;
    }
    if (method === 'POST' && pathname === '/host/local/update-safety-config') {
      localExecutor.updateSafetyConfig(body as unknown as CommandSafetyConfigPayload);
      sendJson(res, 200, { success: true });
      return;
    }

    // ─── 场景包路由（0.4：/host/<pack>/* 由包经 host/http-routes 注册表
    // 贡献；在宿主自带路由之后、404 之前统一匹配，包不能遮蔽宿主路由）。
    // host 端点目前不用 query string，query 先传空表。 ───
    const packMatch = matchPackHttpRoute(method, pathname);
    if (packMatch) {
      const urlObj = new URL(req.url ?? '/', 'http://bs.local');
      sendJson(res, 200, await packMatch.route.handler({
        params: packMatch.params,
        query: Object.fromEntries(urlObj.searchParams.entries()),
        body,
        principal: Object.freeze({ ...(principal ?? LOCAL_DEFAULT_PRINCIPAL) }),
        originChannel,
      }));
      return;
    }

    // ─── 会话附件（对齐 attachments:save IPC；BS 用 base64 字节） ───
    if (method === 'POST' && pathname === '/host/attachments/save') {
      const chatId = typeof body.chatId === 'string' ? body.chatId : '';
      const files = Array.isArray(body.files)
        ? (body.files as Array<{ path?: string; name?: string; data?: string }>).filter(
            (f) => f && (typeof f.path === 'string' || typeof f.data === 'string'),
          )
        : [];
      sendJson(res, 200, await saveAttachmentFiles(chatId, files));
      return;
    }

    log.warn(`[bs] ${method} ${pathname} -> 404`);
    sendJson(res, 404, { detail: `Unknown host endpoint: ${method} ${pathname}` });
  }

  /** 静态托管 + index.html 注入 BS 标记（前端据此切换 http-bridge）。 */
  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const filePath = path.join(webDistDir, path.normalize(rel).replace(/^([/\\])+/, ''));
    if (!filePath.startsWith(webDistDir)) {
      sendJson(res, 403, { detail: 'forbidden' });
      return;
    }
    const target = existsSync(filePath) && !filePath.endsWith(path.sep) ? filePath : path.join(webDistDir, 'index.html');
    try {
      let content: Buffer | string = await readFile(target);
      const ext = path.extname(target).toLowerCase();
      if (ext === '.html') {
        // 注入 BS 引导信息：platform 是 preload 里的同步字段，http-bridge
        // 需要同步可见；brand 让 <title>/favicon 在 bridge 就绪前就正确。
        // 界面选择紧跟这段引导，页面自己的脚本才能在首屏读到。
        const brand = getBrand();
        const bootstrap = `<script>window.__DEEPPATH_BS__=${JSON.stringify({
          platform: process.platform,
          flavor: brand.flavor,
          brandName: brand.displayName,
          token: authToken,
        })};</script>`;
        let appearanceScript = '';
        try {
          appearanceScript = appearanceBootstrapScript(await deps.store.getAppearanceSettings());
        } catch (error) {
          log.warn('[bs] appearance bootstrap skipped', { error });
        }
        content = content.toString('utf8').replace('<head>', `<head>${bootstrap}${appearanceScript}`);
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      });
      res.end(content);
    } catch (err) {
      log.warn('[bs] static read failed', { target, err });
      sendJson(res, 404, { detail: 'not found' });
    }
  }

  const server = createServer((req, res) => {
    void (async () => {
      // 门 1：Host 白名单（含静态——rebound 浏览器连 index.html 里的
      // token 都不许拿到）。
      if (!LOOPBACK_HOST.test(req.headers.host ?? '')) {
        sendJson(res, 403, { detail: 'forbidden host' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://bs.local');
      const pathname = url.pathname;
      for (const handle of middleware) {
        const result = await handle(req, res);
        if (result !== 'handled' && result !== 'pass') {
          throw new Error(`BS middleware returned invalid result: ${String(result)}`);
        }
        if (result === 'handled' || res.writableEnded) return;
        if (res.headersSent) {
          throw new Error('BS middleware returned pass after starting a response');
        }
      }
      if (pathname === MCP_OAUTH_CALLBACK_PATH && req.method === 'GET') {
        const oauthResult = await mcpOAuthManager.handleLoopbackCallback({
          state: url.searchParams.get('state'),
          code: url.searchParams.get('code'),
          error: url.searchParams.get('error'),
          errorDescription: url.searchParams.get('error_description'),
        });
        res.writeHead(oauthResult.status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(oauthResult.html);
        return;
      }
      if (pathname === '/api/v2/auth/bootstrap' && req.method === 'GET') {
        const payload = await resolvePublicBootstrap(req.headers, {
          ...(url.searchParams.get('safe') === '1' ? { safeMode: true } : {}),
        });
        sendJson(res, 200, payload);
        return;
      }
      // 门 2：API 与宿主能力要 Bearer token；静态资源不验（浏览器靠它
      // 拿 token），静态面不暴露任何能力。
      const needsAuth = pathname.startsWith('/api/v2/') || pathname.startsWith('/host/');
      const originChannel = parseOriginChannel(
        req.headers['x-steerable-origin-channel'],
        'web',
      );
      let principal: Principal | undefined;
      if (needsAuth) {
        const authProvider = getAuthProvider();
        if (authProvider) {
          const decision = await authProvider.authenticate(req.headers);
          if (!decision.ok) {
            sendJson(
              res,
              decision.status,
              decision.body ?? { detail: decision.status === 403 ? 'forbidden' : 'unauthorized' },
            );
            return;
          }
          principal = decision.principal;
        } else if (!isAuthorized(req, url)) {
          sendJson(res, 401, { detail: 'unauthorized' });
          return;
        }
      }
      if (pathname === '/api/v2/events' && req.method === 'GET') {
        bus.attach(res);
        return;
      }
      if (pathname.startsWith('/api/v2/')) {
        await handleApi(req, res, pathname, principal, originChannel);
        return;
      }
      if (pathname.startsWith('/host/')) {
        await handleHost(req, res, pathname, principal, originChannel);
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(req, res, pathname);
        return;
      }
      sendJson(res, 404, { detail: 'not found' });
    })().catch((err) => {
      // body 超限是可预期的客户端问题（附件太大/一次传太多），回 413 +
      // 可读原因，让前端把它显示给用户，而不是笼统的 500 "internal error"。
      if (err instanceof BodyTooLargeError) {
        log.warn('[bs] request body too large', { url: req.url, limit: err.limit });
        if (!res.headersSent) sendJson(res, 413, { detail: err.message });
        else res.end();
        return;
      }
      log.error('[bs] unhandled request error', err);
      if (!res.headersSent) sendJson(res, 500, { detail: 'internal error' });
      else res.end();
    });
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
      mcpOAuthManager.setHostLoopbackOrigin(`http://127.0.0.1:${addr.port}`);
    }
  });
  server.on('close', () => {
    mcpOAuthManager.setHostLoopbackOrigin(null);
  });

  return server;
}
