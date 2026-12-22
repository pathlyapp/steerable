import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AsrService,
  cosineSimilarity,
  defaultCapabilityRegistry,
  EMBED_TEXT_TOOL_NAME,
  EmbeddingService,
  executeEmbedTextTool,
  executeSynthesizeSpeechTool,
  executeTranscribeAudioTool,
  makeSilentWavBuffer,
  resolveAsrProtocol,
  resolveEmbeddingProtocol,
  resolveTtsProtocol,
  SYNTHESIZE_SPEECH_TOOL_NAME,
  TRANSCRIBE_AUDIO_TOOL_NAME,
  TtsService,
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

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function startServer(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => handler(req, Buffer.concat(chunks), res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
  return `http://127.0.0.1:${addr.port}`;
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-cap-ext-'));
  tempDirs.push(dir);
  return dir;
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

describe('CapabilityRegistry descriptors & reference cleanup', () => {
  it('registers embedding, asr, and tts builtin capability descriptors', () => {
    const kinds = defaultCapabilityRegistry.list().map((d) => d.kind);
    expect(kinds).toEqual(expect.arrayContaining(['embedding', 'asr', 'tts']));
    expect(defaultCapabilityRegistry.get('embedding')?.supportsTest).toBe(true);
    expect(defaultCapabilityRegistry.get('asr')?.supportsTest).toBe(true);
    expect(defaultCapabilityRegistry.get('tts')?.supportsTest).toBe(true);
  });

  it('tracks and cleans up embedding, asr, and tts connection references on provider deletion', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c_main',
      connections: [
        { id: 'c_main', provider: 'openai-compat', model: 'deepseek-flash', enabled: true },
        { id: 'c_media', provider: 'openai-compat', model: 'text-embedding-3-small', enabled: false },
      ],
      capabilities: {
        embedding: { enabled: true, connectionId: 'c_media', model: 'text-embedding-3-small', dimensions: 256 },
        asr: { enabled: true, connectionId: 'c_media', model: 'whisper-1', language: 'zh' },
        tts: { enabled: true, connectionId: 'c_media', model: 'tts-1', voice: 'nova', outputFormat: 'mp3' },
      },
    });

    expect(findCapabilityReferences(doc, 'c_media')).toEqual(
      expect.arrayContaining(['embedding', 'asr', 'tts']),
    );
    const cleaned = removeConnectionWithCleanup(doc, 'c_media');
    expect(cleaned.capabilities?.embedding).toBeUndefined();
    expect(cleaned.capabilities?.asr).toBeUndefined();
    expect(cleaned.capabilities?.tts).toBeUndefined();
  });
});

describe('EmbeddingService, AsrService, and TtsService protocol adapters', () => {
  it('embeds and ranks passages across OpenAI, Gemini, and Ollama protocols', async () => {
    expect(resolveEmbeddingProtocol({ provider: 'openai-compat' }, 'text-embedding-3-small')).toBe(
      'openai-embeddings',
    );
    expect(resolveEmbeddingProtocol({ provider: 'google' }, 'text-embedding-004')).toBe(
      'gemini-embeddings',
    );
    expect(resolveEmbeddingProtocol({ provider: 'ollama' }, 'nomic-embed-text')).toBe(
      'ollama-embeddings',
    );
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);

    const baseUrl = await startServer((req, body, res) => {
      if (req.url === '/v1/embeddings') {
        const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
        const vectors = parsed.input.map((text, index) => ({
          index,
          embedding: text.includes('git') ? [0.95, 0.05] : [0.05, 0.95],
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: vectors, usage: { prompt_tokens: 12, total_tokens: 12 } }));
        return;
      }
      if (req.url?.endsWith(':batchEmbedContents')) {
        const parsed = JSON.parse(body.toString('utf8')) as { requests: unknown[] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            embeddings: parsed.requests.map(() => ({ values: [0.6, 0.8] })),
          }),
        );
        return;
      }
      if (req.url === '/api/embed') {
        const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: parsed.input.map(() => [0.5, 0.5, 0.5]) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const service = new EmbeddingService();
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c_emb',
      connections: [
        {
          id: 'c_emb',
          provider: 'openai-compat',
          model: 'text-embedding-3-small',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'test-key',
          enabled: true,
        },
      ],
      capabilities: {
        embedding: {
          enabled: true,
          connectionId: 'c_emb',
          model: 'text-embedding-3-small',
        },
      },
    });

    const ranked = await executeEmbedTextTool(
      {
        query: 'git worktree merge',
        texts: ['cooking pasta recipe', 'git worktree merge-back workflow'],
      },
      { document: doc, service },
    );
    expect(ranked.success).toBe(true);
    const rankings = ranked.rankings as Array<{ text: string; score: number }>;
    expect(rankings[0]?.text).toBe('git worktree merge-back workflow');
    expect(rankings[0]!.score).toBeGreaterThan(rankings[1]!.score);

    const geminiRes = await service.embed({
      connection: {
        id: 'c_gem',
        provider: 'google',
        model: 'text-embedding-004',
        baseUrl,
        apiKey: 'gem-key',
        enabled: true,
      },
      model: 'text-embedding-004',
      inputs: ['hello'],
    });
    expect(geminiRes.dimensions).toBe(2);

    const ollamaRes = await service.embed({
      connection: {
        id: 'c_ol',
        provider: 'ollama',
        model: 'nomic-embed-text',
        baseUrl,
        enabled: true,
      },
      model: 'nomic-embed-text',
      inputs: ['local doc'],
    });
    expect(ollamaRes.dimensions).toBe(3);
  });

  it('transcribes audio across OpenAI multipart and Gemini multimodal and enforces workspace read fence', async () => {
    expect(resolveAsrProtocol({ provider: 'openai-compat' }, 'whisper-1')).toBe(
      'openai-audio-transcriptions',
    );
    expect(resolveAsrProtocol({ provider: 'google' }, 'gemini-2.5-flash')).toBe('gemini-audio');

    const baseUrl = await startServer((req, body, res) => {
      if (req.url === '/v1/audio/transcriptions') {
        expect(req.headers['content-type']).toContain('multipart/form-data');
        expect(body.includes(Buffer.from('RIFF'))).toBe(true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            text: '会议确认进入第四阶段开发',
            language: 'zh',
            duration: 1.2,
          }),
        );
        return;
      }
      if (req.url?.endsWith(':generateContent')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Gemini audio transcript' }] } }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const workspace = await makeTempDir();
    const outside = await makeTempDir();
    const audioPath = path.join(workspace, 'meeting.wav');
    const outsideAudio = path.join(outside, 'secret.wav');
    await fs.writeFile(audioPath, makeSilentWavBuffer());
    await fs.writeFile(outsideAudio, makeSilentWavBuffer());

    const service = new AsrService();
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c_asr',
      connections: [
        {
          id: 'c_asr',
          provider: 'openai-compat',
          model: 'whisper-1',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'asr-key',
          enabled: true,
        },
      ],
      capabilities: {
        asr: { enabled: true, connectionId: 'c_asr', model: 'whisper-1', language: 'zh' },
      },
    });

    const okRes = await executeTranscribeAudioTool(
      { path: audioPath },
      { document: doc, service, projectRoot: workspace },
    );
    expect(okRes.success).toBe(true);
    expect(okRes.text).toBe('会议确认进入第四阶段开发');

    const blockedRes = await executeTranscribeAudioTool(
      { path: outsideAudio },
      { document: doc, service, projectRoot: workspace },
    );
    expect(blockedRes.success).toBe(false);

    const geminiCheck = await service.testConnection({
      connection: { provider: 'google', baseUrl, apiKey: 'gem-key' },
      model: 'gemini-2.5-flash',
    });
    expect(geminiCheck.ok).toBe(true);
    expect(geminiCheck.text).toBe('Gemini audio transcript');
  });

  it('synthesizes speech audio to workspace file and rejects path traversal escapes', async () => {
    expect(resolveTtsProtocol({ provider: 'openai-compat' }, 'tts-1')).toBe('openai-audio-speech');

    const fakeMp3 = Buffer.from('ID3-fake-mp3-audio-payload');
    const baseUrl = await startServer((req, _body, res) => {
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(fakeMp3);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const workspace = await makeTempDir();
    const userDataDir = await makeTempDir();
    const service = new TtsService();
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c_tts',
      connections: [
        {
          id: 'c_tts',
          provider: 'openai-compat',
          model: 'tts-1',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'tts-key',
          enabled: true,
        },
      ],
      capabilities: {
        tts: {
          enabled: true,
          connectionId: 'c_tts',
          model: 'tts-1',
          voice: 'nova',
          outputFormat: 'mp3',
        },
      },
    });

    const saved = await executeSynthesizeSpeechTool(
      { text: '欢迎体验多能力语音合成', outputPath: 'out/narration.mp3' },
      { document: doc, service, userDataDir, projectRoot: workspace },
    );
    expect(saved.success).toBe(true);
    const written = await fs.readFile(path.join(workspace, 'out/narration.mp3'));
    expect(written.equals(fakeMp3)).toBe(true);

    const escaped = await executeSynthesizeSpeechTool(
      { text: 'escape', outputPath: '../outside.mp3' },
      { document: doc, service, userDataDir, projectRoot: workspace },
    );
    expect(escaped.success).toBe(false);
    expect(String(escaped.error)).toContain('escapes allowed output directory');
  });

  it('exposes GET/PATCH /api/v2/llm/capabilities, POST test endpoints, and toggles deferred tools in ToolRouter', async () => {
    const baseUrl = await startServer((req, _body, res) => {
      if (req.url === '/v1/embeddings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] }));
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'ok' }));
        return;
      }
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3-probe'));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let doc: LlmSettingsDocument = normalizeLlmSettingsDocument({
      ...factoryLlmSettingsDocument(),
      connections: [
        {
          id: 'c_openai',
          provider: 'openai-compat',
          model: 'gpt-4o-mini',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-test',
          enabled: true,
        },
      ],
      defaultConnectionId: 'c_openai',
    });

    const store = {
      getLlmSettingsDocument: async () => doc,
      setLlmSettingsDocument: async (next: LlmSettingsDocument) => {
        doc = next;
        return doc;
      },
    } as unknown as ConstructorParameters<typeof LocalBackendRouter>[1]['store'];

    const toolRouter = new ToolRouter(new LocalExecutor(), new LocalScriptRegistry());
    const router = new LocalBackendRouter(toolRouter, { store });

    expect(toolRouter.listSchemas().some((s) => s.name === EMBED_TEXT_TOOL_NAME)).toBe(false);
    expect(toolRouter.listSchemas().some((s) => s.name === TRANSCRIBE_AUDIO_TOOL_NAME)).toBe(false);
    expect(toolRouter.listSchemas().some((s) => s.name === SYNTHESIZE_SPEECH_TOOL_NAME)).toBe(false);

    const patchRes = await router.handle({
      method: 'PATCH',
      path: '/api/v2/llm/capabilities',
      body: {
        embedding: { enabled: true, connectionId: 'c_openai', model: 'text-embedding-3-small' },
        asr: { enabled: true, connectionId: 'c_openai', model: 'whisper-1' },
        tts: { enabled: true, connectionId: 'c_openai', model: 'tts-1', voice: 'alloy' },
      },
    });
    expect(patchRes.status).toBe(200);

    expect(toolRouter.listSchemas().some((s) => s.name === EMBED_TEXT_TOOL_NAME)).toBe(true);
    expect(toolRouter.listSchemas().some((s) => s.name === TRANSCRIBE_AUDIO_TOOL_NAME)).toBe(true);
    expect(toolRouter.listSchemas().some((s) => s.name === SYNTHESIZE_SPEECH_TOOL_NAME)).toBe(true);

    const embTest = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/capabilities/embedding/test',
      body: { connectionId: 'c_openai', model: 'text-embedding-3-small' },
    });
    expect(embTest.status).toBe(200);
    expect((embTest.data as { ok: boolean; dimensions: number }).ok).toBe(true);
    expect((embTest.data as { dimensions: number }).dimensions).toBe(4);

    const asrTest = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/capabilities/asr/test',
      body: { connectionId: 'c_openai', model: 'whisper-1' },
    });
    expect(asrTest.status).toBe(200);
    expect((asrTest.data as { ok: boolean }).ok).toBe(true);

    const ttsTest = await router.handle({
      method: 'POST',
      path: '/api/v2/llm/capabilities/tts/test',
      body: { connectionId: 'c_openai', model: 'tts-1' },
    });
    expect(ttsTest.status).toBe(200);
    expect((ttsTest.data as { ok: boolean; sizeBytes: number }).ok).toBe(true);
  });
});
