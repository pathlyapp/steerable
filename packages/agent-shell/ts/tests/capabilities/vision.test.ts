import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultCapabilityRegistry,
  INSPECT_VISUAL_TOOL_NAME,
  VisionInspectService,
} from '../../src/capabilities/index.js';
import { LocalBackendRouter } from '../../src/local-backend/router.js';
import { LocalExecutor } from '../../src/local-executor.js';
import { LocalScriptRegistry } from '../../src/local-script-registry.js';
import {
  factoryLlmSettingsDocument,
  findCapabilityReferences,
  normalizeLlmSettingsDocument,
  removeConnectionWithCleanup,
  type LlmSettingsDocument,
} from '../../src/storage/llm-settings.js';
import { ToolRouter } from '../../src/tool-router.js';

const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  'base64',
);

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startMockVisionServer(verdict: object): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(verdict) } }],
        }),
      );
      return;
    }
    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify(verdict) }],
        }),
      );
      return;
    }
    if (req.url?.includes(':generateContent')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` }],
              },
            },
          ],
        }),
      );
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

describe('Phase 30 Vision capability slot, routes, and inspect_visual tool', () => {
  it('registers vision in CapabilityRegistry and evaluates across OpenAI, Anthropic, and Gemini protocols', async () => {
    const descriptor = defaultCapabilityRegistry.get('vision');
    expect(descriptor).toMatchObject({
      kind: 'vision',
      supportsTest: true,
    });

    const baseUrl = await startMockVisionServer({
      status: 'failed',
      summary: 'Chart legend overlaps X-axis labels',
      issues: [
        {
          severity: 'blocking',
          code: 'overlapping_chart_labels',
          message: 'Legend box overlaps bottom axis labels by 24px',
          location: 'bottom-right',
        },
      ],
    });

    const service = new VisionInspectService();
    const img = { bytes: MINIMAL_PNG, mimeType: 'image/png', label: 'slide.png' };

    for (const [provider, protocol] of [
      ['openai-compat', 'openai-vision'],
      ['anthropic', 'anthropic-vision'],
      ['google', 'gemini-vision'],
    ] as const) {
      const verdict = await service.inspect({
        connection: {
          id: `conn_${provider}`,
          provider,
          model: 'vision-pro',
          baseUrl,
          apiKey: 'sk-test',
          enabled: true,
        },
        model: 'vision-pro',
        images: [img],
      });
      expect(verdict.protocol).toBe(protocol);
      expect(verdict.status).toBe('failed');
      expect(verdict.issues).toEqual([
        expect.objectContaining({
          severity: 'blocking',
          code: 'overlapping_chart_labels',
        }),
      ]);
    }
  });

  it('wires GET/PATCH/test /api/v2/llm/capabilities for vision, enforces fence-path on inspect_visual, and cleans up removed connections', async () => {
    const baseUrl = await startMockVisionServer({
      status: 'verified',
      summary: 'Clean layout and typography',
      issues: [],
    });
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-vision-ws-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-vision-out-'));
    tempDirs.push(workspace, outside);

    const insideImg = path.join(workspace, 'dashboard.png');
    const outsideImg = path.join(outside, 'outside.png');
    await fs.writeFile(insideImg, MINIMAL_PNG);
    await fs.writeFile(outsideImg, MINIMAL_PNG);

    let doc: LlmSettingsDocument = normalizeLlmSettingsDocument({
      ...factoryLlmSettingsDocument(),
      defaultConnectionId: 'c_chat',
      connections: [
        {
          id: 'c_chat',
          provider: 'openai-compat',
          model: 'deepseek-flash',
          baseUrl: `${baseUrl}/v1`,
          enabled: true,
        },
        {
          id: 'c_vlm',
          provider: 'openai-compat',
          model: 'qwen-vl-max',
          baseUrl: `${baseUrl}/v1`,
          enabled: false,
        },
      ],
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
      visionInspectService: new VisionInspectService(),
    });

    expect(toolRouter.listSchemas().some((s) => s.name === INSPECT_VISUAL_TOOL_NAME)).toBe(false);

    const patchRes = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/capabilities',
      body: {
        vision: {
          enabled: true,
          mode: 'custom',
          connectionId: 'c_vlm',
          model: 'qwen-vl-max',
        },
      },
    });
    expect(patchRes.status).toBe(200);
    expect(toolRouter.listSchemas().some((s) => s.name === INSPECT_VISUAL_TOOL_NAME)).toBe(true);

    const testRes = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/capabilities/vision/test',
      body: { connectionId: 'c_vlm', model: 'qwen-vl-max' },
    });
    expect(testRes.status).toBe(200);
    expect((testRes.data as { ok: boolean }).ok).toBe(true);

    // Reject path outside workspace
    const denied = (await toolRouter.execute(
      { name: INSPECT_VISUAL_TOOL_NAME, arguments: { paths: [outsideImg] } },
      { projectRoot: workspace },
    )) as { success: boolean };
    expect(denied.success).toBe(false);

    // Succeed on workspace screenshot
    const inspected = (await toolRouter.execute(
      { name: INSPECT_VISUAL_TOOL_NAME, arguments: { paths: ['dashboard.png'] } },
      { projectRoot: workspace },
    )) as { success: boolean; status: string; summary: string };
    expect(inspected).toMatchObject({
      success: true,
      status: 'verified',
      summary: 'Clean layout and typography',
    });

    // Cascade cleanup when custom VLM provider is deleted
    expect(findCapabilityReferences(doc, 'c_vlm')).toContain('vision');
    const cleaned = removeConnectionWithCleanup(doc, 'c_vlm');
    expect(cleaned.capabilities?.vision).toBeUndefined();
  });
});
