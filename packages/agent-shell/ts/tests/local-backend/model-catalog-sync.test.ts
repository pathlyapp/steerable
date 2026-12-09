import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ModelCatalogSyncService,
  projectUpstreamModelsDev,
  validateCatalogSourceUrl,
  validateCatalogV1,
} from '../../src/local-backend/model-catalog-sync.js';

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-catalog-sync-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const UPSTREAM_FIXTURE = {
  acme: {
    id: 'acme',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://api.acme.test/v1',
    env: ['ACME_API_KEY'],
    models: {
      'acme-large': {
        id: 'acme-large',
        tool_call: true,
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['xhigh', 'low', 'high'] }],
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 200_000 },
      },
      'acme-no-limit': { id: 'acme-no-limit', tool_call: false },
    },
  },
  anthropic: {
    id: 'anthropic',
    npm: '@ai-sdk/anthropic',
    env: ['ANTHROPIC_API_KEY'],
    models: {
      'claude-test': {
        id: 'claude-test',
        tool_call: true,
        reasoning: false,
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 500_000 },
      },
    },
  },
};

describe('validateCatalogSourceUrl', () => {
  it('allows https and localhost http, rejects file/ftp and remote http', () => {
    expect(validateCatalogSourceUrl('https://models.dev/api.json')).toBe('https://models.dev/api.json');
    expect(validateCatalogSourceUrl('http://127.0.0.1:8080/catalog.json')).toBe(
      'http://127.0.0.1:8080/catalog.json',
    );
    expect(() => validateCatalogSourceUrl('file:///etc/passwd')).toThrow(/Disallowed/);
    expect(() => validateCatalogSourceUrl('http://example.com/api.json')).toThrow(/https:\/\//);
  });
});

describe('ModelCatalogSyncService', () => {
  it('syncs upstream api.json, writes atomically, and honors 304 Not Modified without rewriting cache', async () => {
    const dir = await makeTempDir();
    const cachePath = path.join(dir, 'cache', 'model-catalog.json');
    const overridesPath = path.join(dir, 'model-catalog-overrides.json');
    let nowMs = Date.parse('2026-12-09T10:00:00.000Z');
    const seenHeaders: Array<Record<string, string>> = [];
    let reloadCount = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({ ...hdrs });
      if (hdrs['If-None-Match'] === '"etag-v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(UPSTREAM_FIXTURE), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"etag-v1"' },
      });
    };

    const service = new ModelCatalogSyncService({
      cachePath,
      overridesPath,
      fetchImpl,
      now: () => nowMs,
      minModels: 2,
      minProviders: 2,
      onUpdated: () => {
        reloadCount += 1;
      },
      log: () => {},
    });

    const first = await service.sync({ force: true });
    expect(first).toMatchObject({ outcome: 'updated', modelCount: 2, providerCount: 2 });
    expect(reloadCount).toBe(1);

    const written = JSON.parse(await fs.readFile(cachePath, 'utf-8'));
    expect(written.schemaVersion).toBe(2);
    expect(written.models['acme/acme-large']).toEqual([
      200_000,
      ['image', 'text'],
      'openai',
      ['low', 'high', 'xhigh'],
      ['text'],
    ]);
    expect(written.models['anthropic/claude-test']).toEqual([
      500_000,
      ['text'],
      'anthropic',
      [],
      ['text'],
    ]);

    // No temp files left behind
    const cacheDirEntries = await fs.readdir(path.dirname(cachePath));
    expect(cacheDirEntries.some((f) => f.includes('.tmp.'))).toBe(false);

    // Within TTL, background check skips network
    const skipped = await service.maybeSyncInBackground();
    expect(skipped).toEqual({ outcome: 'skipped', reason: 'within_ttl' });
    expect(seenHeaders).toHaveLength(1);

    // Advance past 24h TTL: sends If-None-Match and receives 304 without rewriting cache
    const statBefore = await fs.stat(cachePath);
    nowMs += 25 * 3600_000;
    const second = await service.maybeSyncInBackground();
    expect(second.outcome).toBe('not_modified');
    expect(seenHeaders[1]['If-None-Match']).toBe('"etag-v1"');
    const statAfter = await fs.stat(cachePath);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(reloadCount).toBe(1);
  });

  it('accepts pre-projected catalog_v1 mirror payloads directly', async () => {
    const dir = await makeTempDir();
    const cachePath = path.join(dir, 'model-catalog.json');
    const preProjected = projectUpstreamModelsDev(UPSTREAM_FIXTURE, {
      generatedAt: '2026-12-09T11:00:00.000Z',
      upstreamSha256: 'c'.repeat(64),
      sourceUrl: 'https://mirror.internal/model-catalog.json',
      etag: '"mirror-1"',
    });

    const service = new ModelCatalogSyncService({
      cachePath,
      overridesPath: path.join(dir, 'overrides.json'),
      getSettings: async () => ({ sourceUrl: 'https://mirror.internal/model-catalog.json' }),
      fetchImpl: async () =>
        new Response(JSON.stringify(preProjected), {
          status: 200,
          headers: { ETag: '"mirror-1"' },
        }),
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });

    const res = await service.sync({ force: true });
    expect(res).toMatchObject({ outcome: 'updated', modelCount: 2, providerCount: 2 });
    const parsed = validateCatalogV1(JSON.parse(await fs.readFile(cachePath, 'utf-8')), {
      minModels: 2,
      minProviders: 2,
    });
    expect(parsed.etag).toBe('"mirror-1"');
  });

  it('preserves existing valid cache on HTTP 500 / malformed JSON and enforces failure backoff', async () => {
    const dir = await makeTempDir();
    const cachePath = path.join(dir, 'model-catalog.json');
    let nowMs = Date.parse('2026-12-09T10:00:00.000Z');
    let mode: 'ok' | '500' | 'empty' = 'ok';
    let calls = 0;

    const service = new ModelCatalogSyncService({
      cachePath,
      overridesPath: path.join(dir, 'overrides.json'),
      fetchImpl: async () => {
        calls += 1;
        if (mode === 'ok') {
          return new Response(JSON.stringify(UPSTREAM_FIXTURE), { status: 200 });
        }
        if (mode === '500') {
          return new Response('server error', { status: 500 });
        }
        return new Response('{}', { status: 200 });
      },
      now: () => nowMs,
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });

    expect((await service.sync({ force: true })).outcome).toBe('updated');
    const original = await fs.readFile(cachePath, 'utf-8');

    mode = '500';
    const fail500 = await service.sync({ force: true });
    expect(fail500.outcome).toBe('failed');
    expect(await fs.readFile(cachePath, 'utf-8')).toBe(original);

    // Background retry immediately afterwards is skipped by failure backoff
    const backedOff = await service.maybeSyncInBackground();
    expect(backedOff).toEqual({ outcome: 'skipped', reason: 'failure_backoff' });
    expect(calls).toBe(2);

    // Empty upstream payload rejected by minModels guard, cache preserved
    mode = 'empty';
    const failEmpty = await service.sync({ force: true });
    expect(failEmpty.outcome).toBe('failed');
    expect(await fs.readFile(cachePath, 'utf-8')).toBe(original);
  });

  it('deduplicates concurrent refreshes via singleflight and enforces maxBytes limit', async () => {
    const dir = await makeTempDir();
    let calls = 0;
    const service = new ModelCatalogSyncService({
      cachePath: path.join(dir, 'model-catalog.json'),
      overridesPath: path.join(dir, 'overrides.json'),
      fetchImpl: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(JSON.stringify(UPSTREAM_FIXTURE), { status: 200 });
      },
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });

    const results = await Promise.all([
      service.sync({ force: true }),
      service.sync({ force: true }),
      service.sync({ force: true }),
      service.sync({ force: true }),
    ]);
    expect(calls).toBe(1);
    expect(results.every((r) => r.outcome === 'updated')).toBe(true);

    // Enforce maxBytes guard
    const smallCap = new ModelCatalogSyncService({
      cachePath: path.join(dir, 'capped.json'),
      overridesPath: path.join(dir, 'overrides.json'),
      maxBytes: 64,
      fetchImpl: async () => new Response(JSON.stringify(UPSTREAM_FIXTURE), { status: 200 }),
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });
    const oversized = await smallCap.sync({ force: true });
    expect(oversized.outcome).toBe('failed');
    expect(oversized.error).toMatch(/size limit/);
  });

  it('respects STEERABLE_MODEL_CATALOG_AUTO_UPDATE=0 for background sync', async () => {
    const dir = await makeTempDir();
    let calls = 0;
    const service = new ModelCatalogSyncService({
      cachePath: path.join(dir, 'model-catalog.json'),
      overridesPath: path.join(dir, 'overrides.json'),
      env: { STEERABLE_MODEL_CATALOG_AUTO_UPDATE: '0' },
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify(UPSTREAM_FIXTURE), { status: 200 });
      },
      minModels: 2,
      minProviders: 2,
      log: () => {},
    });

    expect(await service.maybeSyncInBackground()).toEqual({
      outcome: 'skipped',
      reason: 'auto_update_disabled',
    });
    expect(calls).toBe(0);
    const status = await service.getStatus();
    expect(status.autoUpdate).toBe(false);
    expect(status.autoUpdateLockedByEnv).toBe(true);
  });

  it('matches Python scripts/generate_model_catalog.py projection byte-for-byte on models & providers', () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const scriptPath = path.join(repoRoot, 'scripts', 'generate_model_catalog.py');
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, json, sys',
          `spec = importlib.util.spec_from_file_location("gen", ${JSON.stringify(scriptPath)})`,
          'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
          'upstream = json.loads(sys.argv[1])',
          'models, providers, _ = mod.build_entries(upstream)',
          'payload = mod.render_payload(models, providers, fetched_at="2026-12-09T00:00:00Z", upstream_sha256="a"*64)',
          'print(json.dumps({"models": payload["models"], "providers": payload["providers"]}, sort_keys=True))',
        ].join('\n'),
        JSON.stringify(UPSTREAM_FIXTURE),
      ],
      { encoding: 'utf-8' },
    );
    const pyProjected = JSON.parse(pyOut);
    const tsProjected = projectUpstreamModelsDev(UPSTREAM_FIXTURE, {
      generatedAt: '2026-12-09T00:00:00Z',
      upstreamSha256: 'a'.repeat(64),
      sourceUrl: 'https://models.dev/api.json',
      etag: null,
    });
    expect(tsProjected.models).toEqual(pyProjected.models);
    expect(tsProjected.providers).toEqual(pyProjected.providers);
  });
});
