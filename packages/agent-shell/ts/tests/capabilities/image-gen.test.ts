import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ImageGenService,
  probeImageDimensions,
  resolveImageGenProtocol,
  resolveSafeOutputFilePath,
  validateImageEndpointUrl,
} from '../../src/capabilities/index.js';

// Minimal valid 2x3 PNG header + bytes (enough for IHDR dimension probe).
function makeFakePng(width = 2, height = 3): Buffer {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-imggen-'));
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

describe('resolveImageGenProtocol & validation', () => {
  it('T-IMG-05: infers protocol from provider, baseUrl, and model name', () => {
    expect(resolveImageGenProtocol({ provider: 'google' }, 'imagen-3')).toBe('gemini-native');
    expect(
      resolveImageGenProtocol(
        { provider: 'openai-compat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
        'gemini-2.5-flash-image',
      ),
    ).toBe('gemini-native');
    expect(
      resolveImageGenProtocol(
        { provider: 'openai-compat', baseUrl: 'https://openrouter.ai/api/v1' },
        'google/gemini-2.5-flash-image-preview',
      ),
    ).toBe('openai-chat-image');
    expect(
      resolveImageGenProtocol(
        { provider: 'openai-compat', baseUrl: 'http://127.0.0.1:3425/v1' },
        'gpt-image-1',
      ),
    ).toBe('openai-images');
    expect(
      resolveImageGenProtocol({ provider: 'google' }, 'custom', 'openai-images'),
    ).toBe('openai-images');
  });

  it('T-IMG-06: rejects disallowed URL protocols and path traversal outputPath', () => {
    expect(() => validateImageEndpointUrl('file:///etc/passwd')).toThrow(/Disallowed/);
    expect(() => validateImageEndpointUrl('ftp://example.com')).toThrow(/Disallowed/);
    expect(() =>
      resolveSafeOutputFilePath({
        outputPath: '../../escape.png',
        projectRoot: '/tmp/proj-root',
        userDataDir: '/tmp/userdata',
        mimeType: 'image/png',
        index: 0,
        total: 1,
      }),
    ).toThrow(/outside allowed root/);
    expect(probeImageDimensions(makeFakePng(512, 768), 'image/png')).toEqual({
      width: 512,
      height: 768,
    });
  });
});

describe('ImageGenService adapters', () => {
  it('T-IMG-01: openai-images handles both b64_json and temporary url download', async () => {
    const pngA = makeFakePng(1024, 1024);
    const pngB = makeFakePng(640, 480);
    const seenBodies: Array<Record<string, unknown>> = [];
    let baseUrl = '';
    baseUrl = await startServer((req, body, res) => {
      if (req.url === '/v1/images/generations') {
        seenBodies.push(JSON.parse(body.toString('utf-8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { b64_json: pngA.toString('base64'), revised_prompt: 'clean cube' },
              { url: `${baseUrl}/tmp/out.png` },
            ],
          }),
        );
        return;
      }
      if (req.url === '/tmp/out.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngB);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const userDataDir = await makeTempDir();
    const projectRoot = await makeTempDir();
    const service = new ImageGenService();
    const result = await service.generate({
      connection: {
        id: 'llmconn_magpie',
        provider: 'openai-compat',
        baseUrl: `${baseUrl}/v1`,
        apiKey: 'sk-test',
      },
      model: 'gpt-image-1',
      prompt: 'A minimalist blue cube',
      count: 9, // clamped to 4
      aspectRatio: '16:9',
      projectRoot,
      userDataDir,
    });

    expect(seenBodies[0].n).toBe(4);
    expect(seenBodies[0].size).toBe('1536x1024');
    expect(seenBodies[0].response_format).toBeUndefined(); // gpt-image-* omits response_format
    expect(result.images).toHaveLength(2);
    expect(result.revisedPrompt).toBe('clean cube');
    expect(result.images[0].width).toBe(1024);
    expect(result.images[1].width).toBe(640);
    expect(result.images[0].relativePath?.startsWith(path.join('.steerable', 'generated'))).toBe(true);
    const written = await fs.readFile(result.images[0].path);
    expect(written.equals(pngA)).toBe(true);
  });

  it('T-IMG-02: openai-images sends reference images via multipart /images/edits', async () => {
    const pngOut = makeFakePng(256, 256);
    let capturedUrl = '';
    let capturedContentType = '';
    let capturedBody = '';
    const baseUrl = await startServer((req, body, res) => {
      capturedUrl = req.url ?? '';
      capturedContentType = String(req.headers['content-type'] ?? '');
      capturedBody = body.toString('utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: pngOut.toString('base64') }] }));
    });

    const dir = await makeTempDir();
    const refFile = path.join(dir, 'sketch.png');
    await fs.writeFile(refFile, makeFakePng(64, 64));

    const service = new ImageGenService();
    const result = await service.generate({
      connection: { id: 'c1', provider: 'openai-compat', baseUrl: `${baseUrl}/v1` },
      model: 'dall-e-2',
      prompt: 'Make it orange',
      referenceImagePaths: [refFile],
      userDataDir: dir,
    });

    expect(capturedUrl).toBe('/v1/images/edits');
    expect(capturedContentType).toContain('multipart/form-data');
    expect(capturedBody).toContain('sketch.png');
    expect(result.images).toHaveLength(1);
  });

  it('T-IMG-03: gemini-native generates image via generateContent with x-goog-api-key', async () => {
    const png = makeFakePng(512, 512);
    let capturedApiKey = '';
    let capturedUrl = '';
    let capturedPayload: Record<string, unknown> = {};
    const baseUrl = await startServer((req, body, res) => {
      capturedApiKey = String(req.headers['x-goog-api-key'] ?? '');
      capturedUrl = req.url ?? '';
      capturedPayload = JSON.parse(body.toString('utf-8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Here is your blue cube.' },
                  { inlineData: { mimeType: 'image/png', data: png.toString('base64') } },
                ],
              },
            },
          ],
        }),
      );
    });

    const dir = await makeTempDir();
    const service = new ImageGenService();
    const result = await service.generate({
      connection: { id: 'g1', provider: 'google', baseUrl: `${baseUrl}/v1beta`, apiKey: 'AIza-test' },
      model: 'gemini-2.5-flash-image',
      prompt: 'Blue cube',
      aspectRatio: '1:1',
      userDataDir: dir,
    });

    expect(capturedApiKey).toBe('AIza-test');
    expect(capturedUrl).toBe('/v1beta/models/gemini-2.5-flash-image:generateContent');
    expect((capturedPayload.generationConfig as Record<string, unknown>).responseModalities).toEqual([
      'IMAGE',
      'TEXT',
    ]);
    expect(result.protocol).toBe('gemini-native');
    expect(result.revisedPrompt).toBe('Here is your blue cube.');
    expect(result.images[0].width).toBe(512);
  });

  it('T-IMG-04: openai-chat-image extracts image data URI from chat/completions', async () => {
    const png = makeFakePng(320, 240);
    const baseUrl = await startServer((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'Done!',
                images: [
                  {
                    type: 'image_url',
                    image_url: { url: `data:image/png;base64,${png.toString('base64')}` },
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    const dir = await makeTempDir();
    const service = new ImageGenService();
    const result = await service.generate({
      connection: { id: 'or1', provider: 'openai-compat', baseUrl: `${baseUrl}/v1` },
      model: 'google/gemini-2.5-flash-image-preview',
      prompt: 'Draw a star',
      userDataDir: dir,
    });

    expect(result.protocol).toBe('openai-chat-image');
    expect(result.images[0].width).toBe(320);
    expect(result.images[0].height).toBe(240);
  });

  it('T-IMG-07: testConnection returns previewDataUrl on success and structured error on 404/abort', async () => {
    const png = makeFakePng(128, 128);
    let failMode = false;
    const baseUrl = await startServer((_req, _body, res) => {
      if (failMode) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Not Found' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    });

    const service = new ImageGenService();
    const ok = await service.testConnection({
      connection: { provider: 'openai-compat', baseUrl: `${baseUrl}/v1` },
      model: 'gpt-image-1',
    });
    expect(ok.ok).toBe(true);
    expect(ok.width).toBe(128);
    expect(ok.previewDataUrl?.startsWith('data:image/png;base64,')).toBe(true);

    failMode = true;
    const err = await service.testConnection({
      connection: { provider: 'openai-compat', baseUrl: `${baseUrl}/v1` },
      model: 'gpt-image-1',
    });
    expect(err.ok).toBe(false);
    expect(err.error).toContain('404');
    expect(err.error).toContain('switching protocol');
  });
});
