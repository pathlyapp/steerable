import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  h,
  makeSupervisor,
  makeToolRouter,
  resetRouterTestkit,
} from './router-testkit.js';
import { LocalBackendRouter } from '../../src/local-backend/router.js';
import { ModelCatalogSyncService } from '../../src/local-backend/model-catalog-sync.js';
import { factoryLlmSettingsDocument } from '../../src/storage/llm-settings.js';
import type { ScopedStore } from '../../src/storage/scoped-store.js';
import type { ToolRouter } from '../../src/tool-router.js';

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-catalog-routes-'));
  tmpDirs.push(dir);
  return dir;
}

const FIXTURE = {
  acme: {
    id: 'acme',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://api.acme.test/v1',
    env: ['ACME_API_KEY'],
    models: {
      'acme-9': {
        id: 'acme-9',
        tool_call: true,
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 256_000 },
      },
    },
  },
  anthropic: {
    id: 'anthropic',
    npm: '@ai-sdk/anthropic',
    env: ['ANTHROPIC_API_KEY'],
    models: {
      'claude-x': {
        id: 'claude-x',
        tool_call: true,
        reasoning: false,
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 1_000_000 },
      },
    },
  },
};

beforeEach(() => {
  resetRouterTestkit();
});

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('LLM catalog HTTP routes', () => {
  it('serves status, refreshes catalog + reloads sidecar, and updates settings with URL validation', async () => {
    const dir = await makeTempDir();
    let doc = factoryLlmSettingsDocument();
    const store = {
      getLlmSettingsDocument: vi.fn(async () => doc),
      setLlmSettingsDocument: vi.fn(async (next) => {
        doc = next;
        return next;
      }),
    } as unknown as ScopedStore;

    const supervisor = makeSupervisor();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    supervisor.call.mockImplementation(async (method: string, params?: unknown) => {
      rpcCalls.push({ method, params });
      if (method === 'catalog.status') {
        return {
          source: 'cache',
          generatedAt: '2026-12-09T12:00:00.000Z',
          modelCount: 2,
          providerCount: 2,
          overrideCount: 0,
          fallbackReason: null,
        };
      }
      if (method === 'catalog.reload') {
        return { source: 'cache', modelCount: 2, providerCount: 2 };
      }
      return {};
    });
    h.supervisor = supervisor;
    h.pendingSupervisor = supervisor;

    const cachePath = path.join(dir, 'cache', 'model-catalog.json');
    const overridesPath = path.join(dir, 'model-catalog-overrides.json');
    const syncService = new ModelCatalogSyncService({
      cachePath,
      overridesPath,
      getSettings: async () => doc.catalogSync,
      onUpdated: async (paths) => {
        await supervisor.call('catalog.reload', paths);
      },
      fetchImpl: async () =>
        new Response(JSON.stringify(FIXTURE), {
          status: 200,
          headers: { ETag: '"r1"' },
        }),
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });

    const router = new LocalBackendRouter(makeToolRouter() as unknown as ToolRouter, {
      store,
      modelCatalogSync: syncService,
    });

    // GET /api/v2/llm/catalog/status
    const statusRes = await router.handle({
      method: 'GET',
      path: '/api/v2/llm/catalog/status',
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.data).toMatchObject({
      source: 'cache',
      modelCount: 2,
      autoUpdate: true,
    });

    // POST /api/v2/llm/catalog/refresh
    const refreshRes = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/catalog/refresh',
    });
    expect(refreshRes.status).toBe(200);
    expect((refreshRes.data as { result: { outcome: string } }).result.outcome).toBe('updated');
    expect(rpcCalls.some((c) => c.method === 'catalog.reload')).toBe(true);

    // PATCH invalid URL -> 400
    const badPatch = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/catalog/settings',
      body: { sourceUrl: 'file:///etc/passwd' },
    });
    expect(badPatch.status).toBe(400);

    // PATCH valid settings -> persisted
    const okPatch = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/catalog/settings',
      body: { autoUpdate: false, sourceUrl: 'https://mirror.corp.example/models.json' },
    });
    expect(okPatch.status).toBe(200);
    expect(doc.catalogSync).toEqual({
      autoUpdate: false,
      sourceUrl: 'https://mirror.corp.example/models.json',
    });
    expect(okPatch.data).toMatchObject({
      autoUpdate: false,
      sourceUrl: 'https://mirror.corp.example/models.json',
      customSourceUrl: 'https://mirror.corp.example/models.json',
    });

    // PATCH clear sourceUrl -> reverts to default
    const clearPatch = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/catalog/settings',
      body: { sourceUrl: '' },
    });
    expect(clearPatch.status).toBe(200);
    expect(clearPatch.data).toMatchObject({
      customSourceUrl: null,
      sourceUrl: 'https://models.dev/api.json',
    });
  });

  it('degrades gracefully on status when sidecar is not ready', async () => {
    const dir = await makeTempDir();
    h.supervisor = null;
    h.pendingSupervisor = null;
    const store = {
      getLlmSettingsDocument: vi.fn(async () => factoryLlmSettingsDocument()),
      setLlmSettingsDocument: vi.fn(async (next) => next),
    } as unknown as ScopedStore;
    const syncService = new ModelCatalogSyncService({
      cachePath: path.join(dir, 'cache', 'model-catalog.json'),
      overridesPath: path.join(dir, 'overrides.json'),
      log: () => {},
    });
    const router = new LocalBackendRouter(makeToolRouter() as unknown as ToolRouter, {
      store,
      modelCatalogSync: syncService,
    });
    const res = await router.handle({
      method: 'GET',
      path: '/api/v2/llm/catalog/status',
    });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ source: 'bundled', autoUpdate: true });
  });
});
