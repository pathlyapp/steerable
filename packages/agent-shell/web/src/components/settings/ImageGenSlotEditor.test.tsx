import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmSettingsDocument } from '@/lib/local-api';
import { FALLBACK_VENDORS, mergeVendorOptions } from './llm-vendors';
import { LlmConnectionList } from './LlmConnectionList';
import {
  AsrSlotEditor,
  EmbeddingSlotEditor,
  TtsSlotEditor,
  VisionSlotEditor,
} from './CapabilitySlotEditors';
import { ImageGenSlotEditor } from './ImageGenSlotEditor';
import { ProviderLogo } from './ProviderLogo';
import {
  connectionRoleLabels,
  findClientCapabilityReferences,
  removeConnectionWithClientCleanup,
} from './capability-slots';

const getLlmModelsMock = vi.fn();
const testImageGenCapabilityMock = vi.fn();
const testVisionCapabilityMock = vi.fn();
const testEmbeddingCapabilityMock = vi.fn();
const testAsrCapabilityMock = vi.fn();
const testTtsCapabilityMock = vi.fn();
const getModelCatalogStatusMock = vi.fn();
const refreshModelCatalogMock = vi.fn();
const setModelCatalogSyncConfigMock = vi.fn();

vi.mock('@/lib/local-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/local-api')>('@/lib/local-api');
  return {
    ...actual,
    getLlmModels: (...args: unknown[]) => getLlmModelsMock(...args),
    testImageGenCapability: (...args: unknown[]) => testImageGenCapabilityMock(...args),
    testVisionCapability: (...args: unknown[]) => testVisionCapabilityMock(...args),
    testEmbeddingCapability: (...args: unknown[]) => testEmbeddingCapabilityMock(...args),
    testAsrCapability: (...args: unknown[]) => testAsrCapabilityMock(...args),
    testTtsCapability: (...args: unknown[]) => testTtsCapabilityMock(...args),
    getModelCatalogStatus: (...args: unknown[]) => getModelCatalogStatusMock(...args),
    refreshModelCatalog: (...args: unknown[]) => refreshModelCatalogMock(...args),
    setModelCatalogSyncConfig: (...args: unknown[]) => setModelCatalogSyncConfigMock(...args),
  };
});

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  getLlmModelsMock.mockResolvedValue({
    models: [
      { id: 'gpt-image-1', contextWindow: 0, outputModalities: ['image'] },
      { id: 'gpt-4o', contextWindow: 128000, outputModalities: ['text'] },
    ],
    source: 'live',
    fetchedAt: '2026-12-09T00:00:00Z',
  });
  testImageGenCapabilityMock.mockResolvedValue({
    ok: true,
    durationMs: 1230,
    width: 1024,
    height: 1024,
    previewDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    protocolUsed: 'openai_images',
  });
  testVisionCapabilityMock.mockResolvedValue({
    ok: true,
    protocol: 'openai-vision',
    durationMs: 340,
    summary: 'Swatch verified ok',
  });
  testEmbeddingCapabilityMock.mockResolvedValue({
    ok: true,
    protocol: 'openai-embeddings',
    durationMs: 190,
    dimensions: 1536,
  });
  testAsrCapabilityMock.mockResolvedValue({
    ok: true,
    protocol: 'openai-audio-transcriptions',
    durationMs: 260,
    text: 'Recognized audio phrase',
  });
  testTtsCapabilityMock.mockResolvedValue({
    ok: true,
    protocol: 'openai-audio-speech',
    durationMs: 280,
    sizeBytes: 8192,
    mimeType: 'audio/mpeg',
  });
  getModelCatalogStatusMock.mockResolvedValue({
    source: 'bundled',
    schemaVersion: 2,
    modelCount: 10007,
    providerCount: 329,
    refreshedAt: '2026-12-09T00:00:00Z',
    autoUpdate: true,
    checking: false,
  });
});

function sampleDoc(): LlmSettingsDocument {
  return {
    defaultConnectionId: 'conn_chat',
    connections: [
      {
        id: 'conn_chat',
        enabled: true,
        vendorId: 'anthropic',
        provider: 'anthropic',
        label: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-1234567890',
        model: 'claude-sonnet-4-5',
      },
      {
        id: 'conn_img',
        enabled: false,
        vendorId: 'openai',
        provider: 'openai-compat',
        label: 'OpenAI Images',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-img-9876543210',
        model: 'gpt-image-1',
      },
    ],
    capabilities: {
      imageGen: {
        enabled: true,
        connectionId: 'conn_img',
        model: 'gpt-image-1',
        defaults: { aspectRatio: '16:9', quality: 'standard' },
      },
    },
  };
}

describe('Phase 30 Plan A — LlmConnectionList & capability slots', () => {
  it('T-UI-01: renders Providers, Capabilities & default models, and role badges', async () => {
    const doc = sampleDoc();
    render(
      <LlmConnectionList
        doc={doc}
        vendors={mergeVendorOptions(FALLBACK_VENDORS)}
        saving={false}
        onNavigate={vi.fn()}
        onSave={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('llm-providers-section')).toBeTruthy();
    expect(screen.getByTestId('llm-capabilities-section')).toBeTruthy();
    expect(screen.getAllByTestId('llm-connection-row')).toHaveLength(2);
    expect(screen.getByTestId('llm-cap-slot-chat')).toBeTruthy();
    expect(screen.getByTestId('llm-cap-slot-image-gen')).toBeTruthy();
    expect(screen.getByTestId('llm-cap-slot-helper')).toBeTruthy();

    // Image generation slot displays bound provider, model, and aspect ratio
    expect(screen.getByTestId('llm-cap-slot-image-gen').textContent).toContain(
      'OpenAI Images · gpt-image-1 · 16:9',
    );
  });

  it('T-UI-02: ImageGenSlotEditor loads image_gen models, tests image generation, and saves binding', async () => {
    const doc = sampleDoc();
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onAddNewProvider = vi.fn();

    render(
      <ImageGenSlotEditor
        connections={doc.connections}
        vendors={mergeVendorOptions(FALLBACK_VENDORS)}
        binding={undefined}
        saving={false}
        onSave={onSave}
        onCancel={vi.fn()}
        onAddNewProvider={onAddNewProvider}
      />,
    );

    await waitFor(() => {
      expect(getLlmModelsMock).toHaveBeenCalledWith(
        expect.objectContaining({ capability: 'image_gen' }),
      );
    });

    // Switch provider to OpenAI Images
    fireEvent.change(screen.getByTestId('llm-cap-imagegen-provider'), {
      target: { value: 'conn_img' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-imagegen-model'), {
      target: { value: 'gpt-image-1' },
    });

    // Expand advanced settings and choose protocol + aspectRatio + quality
    fireEvent.click(screen.getByTestId('llm-cap-imagegen-advanced-toggle'));
    fireEvent.change(screen.getByTestId('llm-cap-imagegen-protocol'), {
      target: { value: 'openai-images' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-imagegen-aspect'), {
      target: { value: '16:9' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-imagegen-quality'), {
      target: { value: 'high' },
    });

    // Click test image generation
    fireEvent.click(screen.getByTestId('llm-cap-imagegen-test'));
    await waitFor(() => {
      expect(testImageGenCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: 'conn_img',
          model: 'gpt-image-1',
          protocol: 'openai-images',
        }),
      );
      expect(screen.getByTestId('llm-cap-imagegen-test-result')).toBeTruthy();
    });

    // Save binding
    fireEvent.click(screen.getByTestId('llm-cap-imagegen-save'));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          connectionId: 'conn_img',
          model: 'gpt-image-1',
          protocol: 'openai-images',
          defaults: { aspectRatio: '16:9', quality: 'high' },
        }),
      );
    });

    // New provider shortcut
    fireEvent.click(screen.getByTestId('llm-cap-imagegen-new-provider'));
    expect(onAddNewProvider).toHaveBeenCalledTimes(1);
  });

  it('T-UI-04: capability-slots pure helpers report references, role badges, and cascade cleanup', () => {
    const doc = sampleDoc();
    expect(findClientCapabilityReferences(doc, 'conn_img')).toEqual(['image_gen']);
    expect(findClientCapabilityReferences(doc, 'conn_chat')).toEqual(['chat']);

    expect(connectionRoleLabels(doc, doc.connections[0])).toEqual([
      { kind: 'chat', isDefault: true },
    ]);
    expect(connectionRoleLabels(doc, doc.connections[1])).toEqual([{ kind: 'image_gen' }]);

    const cleaned = removeConnectionWithClientCleanup(doc, 'conn_img');
    expect(cleaned.connections.map((c) => c.id)).toEqual(['conn_chat']);
    expect(cleaned.capabilities?.imageGen).toBeUndefined();
  });

  it('renders real SVG brand logos for featured providers and monogram fallback for unknown vendors', () => {
    render(
      <div>
        <ProviderLogo vendorId="deepseek" label="DeepSeek" />
        <ProviderLogo vendorId="openai" label="OpenAI" />
        <ProviderLogo vendorId="ollama" label="Ollama" />
        <ProviderLogo vendorId="my-private-gateway" label="Magpie" />
      </div>,
    );

    expect(screen.getByTestId('provider-logo-deepseek').querySelector('svg')).toBeTruthy();
    expect(screen.getByTestId('provider-logo-openai').querySelector('svg')).toBeTruthy();
    expect(screen.getByTestId('provider-logo-ollama').querySelector('svg')).toBeTruthy();
    expect(screen.getByTestId('provider-logo-my-private-gateway').textContent).toBe('M');
  });

  it('T-UI-05: renders vision, embedding, asr, and tts slot cards and tracks role badges + cleanup', () => {
    const doc = sampleDoc();
    doc.capabilities = {
      ...doc.capabilities,
      vision: {
        enabled: true,
        mode: 'custom',
        connectionId: 'conn_img',
        model: 'gpt-4o',
        protocol: 'openai-vision',
      },
      embedding: {
        enabled: true,
        connectionId: 'conn_img',
        model: 'text-embedding-3-small',
        dimensions: 1536,
      },
      asr: {
        enabled: true,
        connectionId: 'conn_img',
        model: 'whisper-1',
        language: 'zh',
      },
      tts: {
        enabled: true,
        connectionId: 'conn_img',
        model: 'gpt-4o-mini-tts',
        voice: 'nova',
        outputFormat: 'opus',
      },
    };

    render(
      <LlmConnectionList
        doc={doc}
        vendors={mergeVendorOptions(FALLBACK_VENDORS)}
        saving={false}
        onNavigate={vi.fn()}
        onSave={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('llm-cap-slot-vision').textContent).toContain('OpenAI Images · gpt-4o');
    expect(screen.getByTestId('llm-cap-slot-embedding').textContent).toContain(
      'OpenAI Images · text-embedding-3-small · 1536d',
    );
    expect(screen.getByTestId('llm-cap-slot-asr').textContent).toContain(
      'OpenAI Images · whisper-1 · zh',
    );
    expect(screen.getByTestId('llm-cap-slot-tts').textContent).toContain(
      'OpenAI Images · gpt-4o-mini-tts · nova · OPUS',
    );

    expect(findClientCapabilityReferences(doc, 'conn_img')).toEqual([
      'image_gen',
      'vision',
      'embedding',
      'asr',
      'tts',
    ]);
    expect(connectionRoleLabels(doc, doc.connections[1])).toEqual([
      { kind: 'image_gen' },
      { kind: 'vision' },
      { kind: 'embedding' },
      { kind: 'asr' },
      { kind: 'tts' },
    ]);

    const cleaned = removeConnectionWithClientCleanup(doc, 'conn_img');
    expect(cleaned.capabilities).toBeUndefined();
  });

  it('T-UI-06: Vision, Embedding, ASR, and TTS slot editors run test probes and save bindings', async () => {
    const doc = sampleDoc();
    const vendors = mergeVendorOptions(FALLBACK_VENDORS);

    // 1. VisionSlotEditor (custom mode)
    const onSaveVision = vi.fn().mockResolvedValue(undefined);
    const visionView = render(
      <VisionSlotEditor
        connections={doc.connections}
        defaultConnectionId={doc.defaultConnectionId}
        vendors={vendors}
        binding={undefined}
        saving={false}
        onSave={onSaveVision}
        onCancel={vi.fn()}
        onAddNewProvider={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('llm-cap-vision-mode-custom'));
    await waitFor(() => {
      expect(getLlmModelsMock).toHaveBeenCalledWith(
        expect.objectContaining({ capability: 'vision' }),
      );
    });
    fireEvent.change(screen.getByTestId('llm-cap-vision-provider'), {
      target: { value: 'conn_img' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-vision-model'), {
      target: { value: 'gpt-4o' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-vision-test'));
    await waitFor(() => {
      expect(testVisionCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: 'conn_img', model: 'gpt-4o' }),
      );
      expect(screen.getByTestId('llm-cap-vision-test-result').textContent).toContain(
        'Swatch verified ok',
      );
    });
    fireEvent.click(screen.getByTestId('llm-cap-vision-save'));
    await waitFor(() => {
      expect(onSaveVision).toHaveBeenCalledWith({
        enabled: true,
        mode: 'custom',
        connectionId: 'conn_img',
        model: 'gpt-4o',
      });
    });
    visionView.unmount();

    // 2. EmbeddingSlotEditor
    const onSaveEmbedding = vi.fn().mockResolvedValue(undefined);
    const embedView = render(
      <EmbeddingSlotEditor
        connections={doc.connections}
        vendors={vendors}
        binding={undefined}
        saving={false}
        onSave={onSaveEmbedding}
        onCancel={vi.fn()}
        onAddNewProvider={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('llm-cap-embedding-provider'), {
      target: { value: 'conn_img' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-embedding-model'), {
      target: { value: 'text-embedding-3-small' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-embedding-advanced-toggle'));
    fireEvent.change(screen.getByTestId('llm-cap-embedding-dimensions'), {
      target: { value: '1536' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-embedding-test'));
    await waitFor(() => {
      expect(testEmbeddingCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: 'conn_img',
          model: 'text-embedding-3-small',
          dimensions: 1536,
        }),
      );
      expect(screen.getByTestId('llm-cap-embedding-test-result').textContent).toContain('1536d');
    });
    fireEvent.click(screen.getByTestId('llm-cap-embedding-save'));
    await waitFor(() => {
      expect(onSaveEmbedding).toHaveBeenCalledWith({
        enabled: true,
        connectionId: 'conn_img',
        model: 'text-embedding-3-small',
        dimensions: 1536,
      });
    });
    embedView.unmount();

    // 3. AsrSlotEditor
    const onSaveAsr = vi.fn().mockResolvedValue(undefined);
    const asrView = render(
      <AsrSlotEditor
        connections={doc.connections}
        vendors={vendors}
        binding={undefined}
        saving={false}
        onSave={onSaveAsr}
        onCancel={vi.fn()}
        onAddNewProvider={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('llm-cap-asr-provider'), {
      target: { value: 'conn_img' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-asr-model'), {
      target: { value: 'whisper-1' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-asr-advanced-toggle'));
    fireEvent.change(screen.getByTestId('llm-cap-asr-language'), {
      target: { value: 'zh' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-asr-test'));
    await waitFor(() => {
      expect(testAsrCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: 'conn_img',
          model: 'whisper-1',
          language: 'zh',
        }),
      );
      expect(screen.getByTestId('llm-cap-asr-test-result').textContent).toContain(
        'Recognized audio phrase',
      );
    });
    fireEvent.click(screen.getByTestId('llm-cap-asr-save'));
    await waitFor(() => {
      expect(onSaveAsr).toHaveBeenCalledWith({
        enabled: true,
        connectionId: 'conn_img',
        model: 'whisper-1',
        language: 'zh',
      });
    });
    asrView.unmount();

    // 4. TtsSlotEditor
    const onSaveTts = vi.fn().mockResolvedValue(undefined);
    const ttsView = render(
      <TtsSlotEditor
        connections={doc.connections}
        vendors={vendors}
        binding={undefined}
        saving={false}
        onSave={onSaveTts}
        onCancel={vi.fn()}
        onAddNewProvider={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('llm-cap-tts-provider'), {
      target: { value: 'conn_img' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-tts-model'), {
      target: { value: 'gpt-4o-mini-tts' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-tts-advanced-toggle'));
    fireEvent.change(screen.getByTestId('llm-cap-tts-voice'), {
      target: { value: 'nova' },
    });
    fireEvent.change(screen.getByTestId('llm-cap-tts-format'), {
      target: { value: 'opus' },
    });
    fireEvent.click(screen.getByTestId('llm-cap-tts-test'));
    await waitFor(() => {
      expect(testTtsCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: 'conn_img',
          model: 'gpt-4o-mini-tts',
          voice: 'nova',
          outputFormat: 'opus',
        }),
      );
      expect(screen.getByTestId('llm-cap-tts-test-result').textContent).toContain('8 KB');
    });
    fireEvent.click(screen.getByTestId('llm-cap-tts-save'));
    await waitFor(() => {
      expect(onSaveTts).toHaveBeenCalledWith({
        enabled: true,
        connectionId: 'conn_img',
        model: 'gpt-4o-mini-tts',
        voice: 'nova',
        outputFormat: 'opus',
      });
    });
    ttsView.unmount();
  });
});
