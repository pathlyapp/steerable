import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  executeGenerateImageTool,
  GENERATE_IMAGE_TOOL_NAME,
  ImageGenService,
} from '../../src/capabilities/index.js';
import { LocalBackendRouter } from '../../src/local-backend/router.js';
import {
  factoryLlmSettingsDocument,
  normalizeLlmSettingsDocument,
  type LlmSettingsDocument,
} from '../../src/storage/llm-settings.js';
import { ToolRouter } from '../../src/tool-router.js';
import { LocalExecutor } from '../../src/local-executor.js';
import { LocalScriptRegistry } from '../../src/local-script-registry.js';

function makeFakePng(width = 64, height = 64): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function startMockImageServer(): Promise<string> {
  const png = makeFakePng(128, 128);
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/images/generations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected address');
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Phase 30 capability routes & generate_image tool exposure', () => {
  it('T-API-01/T-API-02/T-TOOL-01: GET/PATCH capabilities, test image-gen, and toggle tool exposure', async () => {
    const baseUrl = await startMockImageServer();
    let doc: LlmSettingsDocument = normalizeLlmSettingsDocument({
      ...factoryLlmSettingsDocument(),
      connections: [
        {
          id: 'c_chat',
          provider: 'openai-compat',
          model: 'deepseek-flash',
          baseUrl: `${baseUrl}/v1`,
          enabled: true,
        },
        {
          id: 'c_img',
          provider: 'openai-compat',
          model: 'gpt-image-1',
          baseUrl: `${baseUrl}/v1`,
          enabled: false,
        },
      ],
      defaultConnectionId: 'c_chat',
    });

    const store = {
      getLlmSettingsDocument: async () => doc,
      setLlmSettingsDocument: async (next: LlmSettingsDocument) => {
        doc = next;
        return doc;
      },
    } as unknown as ConstructorParameters<typeof LocalBackendRouter>[1]['store'];

    const toolRouter = new ToolRouter(new LocalExecutor(), new LocalScriptRegistry());
    const router = new LocalBackendRouter(toolRouter, {
      store,
      imageGenService: new ImageGenService(),
    });

    // Initially imageGen is not configured -> tool is NOT exposed
    const initialGet = await router.handle({ method: 'GET', path: '/api/v2/llm/capabilities' });
    expect(initialGet.status).toBe(200);
    expect((initialGet.data as { resolved: { imageGen: unknown } }).resolved.imageGen).toBeNull();
    expect(toolRouter.listSchemas().some((s) => s.name === GENERATE_IMAGE_TOOL_NAME)).toBe(false);

    // Invalid connectionId rejected with 400
    const badPatch = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/capabilities',
      body: { imageGen: { enabled: true, connectionId: 'missing_conn', model: 'gpt-image-1' } },
    });
    expect(badPatch.status).toBe(400);

    // Valid PATCH enables imageGen and exposes generate_image tool dynamically
    const okPatch = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/capabilities',
      body: {
        imageGen: {
          enabled: true,
          connectionId: 'c_img',
          model: 'gpt-image-1',
          protocol: 'openai-images',
          defaults: { aspectRatio: '1:1' },
        },
        helper: { mode: 'custom', connectionId: 'c_chat', model: 'deepseek-flash' },
      },
    });
    expect(okPatch.status).toBe(200);
    expect(toolRouter.listSchemas().some((s) => s.name === GENERATE_IMAGE_TOOL_NAME)).toBe(true);

    // Test image-gen endpoint succeeds with previewDataUrl
    const testRes = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/capabilities/image-gen/test',
      body: { connectionId: 'c_img', model: 'gpt-image-1' },
    });
    expect(testRes.status).toBe(200);
    expect((testRes.data as { ok: boolean; width: number }).ok).toBe(true);
    expect((testRes.data as { width: number }).width).toBe(128);

    // Disabling imageGen hides tool again
    await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/capabilities',
      body: { imageGen: { enabled: false, connectionId: 'c_img', model: 'gpt-image-1' } },
    });
    expect(toolRouter.listSchemas().some((s) => s.name === GENERATE_IMAGE_TOOL_NAME)).toBe(false);
  });

  it('T-TOOL-02: executeGenerateImageTool returns CAPABILITY_NOT_CONFIGURED when unconfigured and artifacts when configured', async () => {
    const baseUrl = await startMockImageServer();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-tool-'));
    tempDirs.push(userDataDir);

    const unconfigured = await executeGenerateImageTool(
      { prompt: 'Draw a cat' },
      { document: factoryLlmSettingsDocument(), service: new ImageGenService(), userDataDir },
    );
    expect(unconfigured).toMatchObject({
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'image_gen',
    });

    const configuredDoc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c1',
      connections: [
        {
          id: 'c1',
          provider: 'openai-compat',
          model: 'deepseek-flash',
          baseUrl: `${baseUrl}/v1`,
          enabled: true,
        },
      ],
      capabilities: {
        imageGen: { enabled: true, connectionId: 'c1', model: 'gpt-image-1' },
      },
    });
    const ok = await executeGenerateImageTool(
      { prompt: 'Draw a blue cube' },
      { document: configuredDoc, service: new ImageGenService(), userDataDir, chatId: 'chat_1' },
    );
    expect(ok.success).toBe(true);
    expect(Array.isArray(ok.artifacts)).toBe(true);
    expect((ok.artifacts as Array<{ purpose: string }>)[0].purpose).toBe('output');
    expect(typeof ok.path).toBe('string');
  });
});
