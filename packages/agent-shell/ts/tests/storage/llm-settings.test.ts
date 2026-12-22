import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  apiKeyMatchesFingerprint,
  DEFAULT_LLM_SETTINGS,
  EXPIRED_BAKED_API_KEY_SHA256,
  OLLAMA_DEFAULTS,
  OPENAI_COMPAT_DEFAULTS,
  findCapabilityReferences,
  llmSettingsCarryExpiredBakedKey,
  llmSettingsCarryRetiredDeepSeekModel,
  llmSettingsMatchOllamaDefaults,
  mergeLlmSettings,
  normalizeLlmSettingsDocument,
  removeConnectionWithCleanup,
  resolveAntiHallucinationPolicy,
  resolveConnectionSettings,
  resolveHelperBinding,
  resolveImageGenBinding,
  sanitizeCompatOverrides,
  sanitizeLlmProvider,
  sanitizePresetsChoice,
  resolveLockedLlmSettings,
  sidecarWireProvider,
  vendorModelsListUrl,
  type LlmSettings,
} from '../../src/storage/llm-settings';

describe('factory defaults ship no baked-in apiKey', () => {
  it('neither DEFAULT_LLM_SETTINGS nor the OpenAI-compat preset carries a key', () => {
    expect(DEFAULT_LLM_SETTINGS.apiKey).toBeUndefined();
    expect(OPENAI_COMPAT_DEFAULTS.apiKey).toBeUndefined();
    expect(DEFAULT_LLM_SETTINGS.model).toBe('deepseek-flash');
  });
});

describe('llmSettingsCarryRetiredDeepSeekModel', () => {
  it('matches retired deepseek-chat on official DeepSeek endpoint', () => {
    expect(
      llmSettingsCarryRetiredDeepSeekModel({
        provider: 'openai-compat',
        vendorId: 'deepseek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com',
      }),
    ).toBe(true);
    expect(
      llmSettingsCarryRetiredDeepSeekModel({
        provider: 'openai-compat',
        model: 'deepseek-chat',
      }),
    ).toBe(true);
  });

  it('does not match active DeepSeek models or third-party gateways', () => {
    expect(llmSettingsCarryRetiredDeepSeekModel(OPENAI_COMPAT_DEFAULTS)).toBe(false);
    expect(
      llmSettingsCarryRetiredDeepSeekModel({
        provider: 'openai-compat',
        model: 'deepseek-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
    ).toBe(false);
  });
});

describe('llmSettingsCarryExpiredBakedKey', () => {
  it('matches keys by one-way fingerprint without storing the original credential', () => {
    const syntheticKey = 'synthetic-expired-key';
    const fingerprint = createHash('sha256').update(syntheticKey).digest('hex');
    expect(apiKeyMatchesFingerprint(syntheticKey, fingerprint)).toBe(true);
    expect(EXPIRED_BAKED_API_KEY_SHA256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not match a user-provided key', () => {
    expect(
      llmSettingsCarryExpiredBakedKey({ ...OPENAI_COMPAT_DEFAULTS, apiKey: 'sk-user-own-key' }),
    ).toBe(false);
  });

  it('does not match empty / absent keys', () => {
    expect(llmSettingsCarryExpiredBakedKey(OPENAI_COMPAT_DEFAULTS)).toBe(false);
    expect(llmSettingsCarryExpiredBakedKey({ ...OPENAI_COMPAT_DEFAULTS, apiKey: '' })).toBe(false);
  });
});

describe('llmSettingsMatchOllamaDefaults', () => {
  it('matches a fresh, untouched Ollama-default install', () => {
    expect(OLLAMA_DEFAULTS).not.toHaveProperty('systemPrompt');
    expect(OPENAI_COMPAT_DEFAULTS).not.toHaveProperty('systemPrompt');
    expect(llmSettingsMatchOllamaDefaults(OLLAMA_DEFAULTS)).toBe(true);
    expect(llmSettingsMatchOllamaDefaults({
      ...OLLAMA_DEFAULTS,
      systemPrompt: '你是 Agent，A local desktop AI partner，优先给出可执行建议并在需要时调用本地工具。',
    })).toBe(true);
  });

  it('still matches when optional fields are simply absent (older saved rows)', () => {
    const bare: LlmSettings = { provider: 'ollama', model: 'llama3.1:8b', baseUrl: 'http://127.0.0.1:11434' };
    expect(llmSettingsMatchOllamaDefaults(bare)).toBe(true);
  });

  it('does not match once the user changes the model', () => {
    expect(
      llmSettingsMatchOllamaDefaults({ ...OLLAMA_DEFAULTS, model: 'qwen2.5:14b' }),
    ).toBe(false);
  });

  it('does not match once the user changes maxTotalTokens (previously the missed fingerprint field)', () => {
    // Regression: before maxTotalTokens was added to the fingerprint, a user
    // who customized *only* this field looked identical to a fresh install
    // and got silently migrated back to the DeepSeek preset on every boot.
    expect(
      llmSettingsMatchOllamaDefaults({ ...OLLAMA_DEFAULTS, maxTotalTokens: 20000 }),
    ).toBe(false);
  });

  it('does not match a non-Ollama provider', () => {
    expect(llmSettingsMatchOllamaDefaults(OPENAI_COMPAT_DEFAULTS)).toBe(false);
  });

  it('still matches installs that persisted the legacy factory temperature 0.3', () => {
    // The factory default switched from an explicit 0.3 to "auto" (field
    // absent); rows saved before that change carry 0.3 and must keep
    // migrating.
    expect(
      llmSettingsMatchOllamaDefaults({ ...OLLAMA_DEFAULTS, temperature: 0.3 }),
    ).toBe(true);
  });
});

describe('mergeLlmSettings', () => {
  it('merges Ollama settings against the Ollama preset, not the DeepSeek preset', () => {
    const incoming: LlmSettings = {
      provider: 'ollama',
      model: 'llama3.1:8b',
      baseUrl: 'http://127.0.0.1:11434',
    };
    const merged = mergeLlmSettings(incoming);
    // Regression: previously always merged against OPENAI_COMPAT_DEFAULTS,
    // so switching to Ollama without an explicit `apiKey` silently carried
    // the baked-in DeepSeek key over.
    expect(merged.apiKey).toBeUndefined();
    expect(merged.provider).toBe('ollama');
  });

  it('merges OpenAI-compat settings against the DeepSeek preset, which carries no baked-in apiKey', () => {
    const incoming: LlmSettings = { provider: 'openai-compat', model: 'deepseek-chat' };
    const merged = mergeLlmSettings(incoming);
    // 出厂预设不再打包内置 key（旧内置 key 已过期，且打包 = 公开泄露）：
    // 未显式填 key 时合并结果必须是没有 key，而不是悄悄带上一把死 key。
    expect(merged.apiKey).toBeUndefined();
    expect(OPENAI_COMPAT_DEFAULTS.apiKey).toBeUndefined();
  });

  it('lets an explicit apiKey override the preset for either provider', () => {
    const merged = mergeLlmSettings({
      provider: 'openai-compat',
      model: 'deepseek-chat',
      apiKey: 'sk-user-provided',
    });
    expect(merged.apiKey).toBe('sk-user-provided');
  });

  it('does not carry the DeepSeek key onto Anthropic / Google settings', () => {
    const merged = mergeLlmSettings({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    });
    expect(merged.apiKey).toBeUndefined();
    expect(merged.provider).toBe('anthropic');
  });

  it('fully replacing with DEFAULT_LLM_SETTINGS round-trips unchanged', () => {
    expect(mergeLlmSettings(DEFAULT_LLM_SETTINGS)).toEqual(DEFAULT_LLM_SETTINGS);
  });
});

describe('sanitizeCompatOverrides (W1.3.2)', () => {
  it('keeps only known keys with coerced types', () => {
    expect(
      sanitizeCompatOverrides({
        supportsTemperature: false,
        maxTokensField: 'max_completion_tokens',
        reasoningDeltaFields: ['reasoning_content', ' reasoning '],
        unknownFutureFlag: true,
        supportsUsageInStreaming: 'yes',
      }),
    ).toEqual({
      supportsTemperature: false,
      maxTokensField: 'max_completion_tokens',
      reasoningDeltaFields: ['reasoning_content', 'reasoning'],
    });
  });

  it('keeps echoEmptyReasoningForToolCalls (DeepSeek empty-reasoning round-trip)', () => {
    expect(sanitizeCompatOverrides({ echoEmptyReasoningForToolCalls: true })).toEqual({
      echoEmptyReasoningForToolCalls: true,
    });
    // Non-boolean is dropped like every other bool flag.
    expect(sanitizeCompatOverrides({ echoEmptyReasoningForToolCalls: 'yes' })).toBeUndefined();
  });

  it('returns undefined for empty / non-object / all-invalid input', () => {
    expect(sanitizeCompatOverrides(undefined)).toBeUndefined();
    expect(sanitizeCompatOverrides('x')).toBeUndefined();
    expect(sanitizeCompatOverrides({ unknown: 1 })).toBeUndefined();
    expect(sanitizeCompatOverrides({ reasoningDeltaFields: [] })).toBeUndefined();
  });

  it('round-trips through mergeLlmSettings without losing compat', () => {
    const merged = mergeLlmSettings({
      provider: 'openai-compat',
      model: 'kimi-k2.6',
      compat: { supportsTemperature: false },
    });
    expect(merged.compat).toEqual({ supportsTemperature: false });
  });
});

describe('factory defaults carry no explicit temperature (auto = vendor preset)', () => {
  it('neither provider preset pins a temperature', () => {
    expect(OPENAI_COMPAT_DEFAULTS.temperature).toBeUndefined();
    expect(OLLAMA_DEFAULTS.temperature).toBeUndefined();
  });

  it('an explicit temperature still survives the merge', () => {
    const merged = mergeLlmSettings({
      provider: 'openai-compat',
      model: 'deepseek-chat',
      temperature: 0.9,
    });
    expect(merged.temperature).toBe(0.9);
  });
});

describe('sanitizePresetsChoice', () => {
  it('keeps enabled and a typed override, dropping unknown keys', () => {
    expect(
      sanitizePresetsChoice({
        enabled: false,
        override: {
          temperature: 0.6,
          topP: 0.95,
          maxTokens: 8192,
          reasoningEffort: 'medium',
          extraBody: { top_k: 20 },
          bogusKey: 1,
        },
        unknownFutureKey: true,
      }),
    ).toEqual({
      enabled: false,
      override: {
        temperature: 0.6,
        topP: 0.95,
        maxTokens: 8192,
        reasoningEffort: 'medium',
        extraBody: { top_k: 20 },
      },
    });
  });

  it('returns undefined for empty / non-object / all-invalid input', () => {
    expect(sanitizePresetsChoice(undefined)).toBeUndefined();
    expect(sanitizePresetsChoice('auto')).toBeUndefined();
    expect(sanitizePresetsChoice({ unknown: 1 })).toBeUndefined();
    expect(sanitizePresetsChoice({ override: { bogus: 1 } })).toBeUndefined();
    expect(sanitizePresetsChoice({ override: 'x' })).toBeUndefined();
  });

  it('round-trips through mergeLlmSettings without losing presets', () => {
    const merged = mergeLlmSettings({
      provider: 'openai-compat',
      model: 'deepseek-chat',
      presets: { enabled: false },
    });
    expect(merged.presets).toEqual({ enabled: false });
  });
});

describe('sidecarWireProvider / sanitizeLlmProvider', () => {
  it('maps persisted providers onto sidecar factory kinds', () => {
    expect(sidecarWireProvider('openai-compat')).toBe('openai_compat');
    expect(sidecarWireProvider('ollama')).toBe('ollama');
    expect(sidecarWireProvider('anthropic')).toBe('anthropic');
    expect(sidecarWireProvider('google')).toBe('google');
    expect(sidecarWireProvider('openai-responses')).toBe('openai-responses');
  });

  it('coerces unknown persisted providers to openai-compat', () => {
    expect(sanitizeLlmProvider('nope')).toBe('openai-compat');
    expect(sanitizeLlmProvider('anthropic')).toBe('anthropic');
  });
});

describe('vendorModelsListUrl', () => {
  it('builds the vendor listing URL for each wire kind', () => {
    expect(vendorModelsListUrl('openai-compat', 'https://api.deepseek.com')).toBe(
      'https://api.deepseek.com/models',
    );
    expect(vendorModelsListUrl('anthropic', 'https://api.anthropic.com')).toBe(
      'https://api.anthropic.com/v1/models',
    );
    expect(vendorModelsListUrl('google', 'https://generativelanguage.googleapis.com')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(vendorModelsListUrl('ollama', 'http://127.0.0.1:11434')).toBe(
      'http://127.0.0.1:11434/v1/models',
    );
  });
});

describe('resolveLockedLlmSettings', () => {
  it('钉死 product.json 的 model / baseUrl，密钥走 apiKeyEnv', () => {
    const settings = resolveLockedLlmSettings(
      {
        provider: 'openai-compat',
        vendorId: 'deepseek',
        model: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
      },
      { DEEPSEEK_API_KEY: 'sk-from-env' },
      { ...OPENAI_COMPAT_DEFAULTS, model: 'old-model', apiKey: 'sk-old' },
    );
    expect(settings).toMatchObject({
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-from-env',
    });
  });

  it('没有环境变量时回落已存 key', () => {
    const settings = resolveLockedLlmSettings(
      { model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY' },
      {},
      { ...OPENAI_COMPAT_DEFAULTS, apiKey: 'sk-saved' },
    );
    expect(settings.apiKey).toBe('sk-saved');
  });

  it('缺 llm.model 时 fail loud', () => {
    expect(() => resolveLockedLlmSettings({})).toThrow(/llm.model/);
    expect(() => resolveLockedLlmSettings(undefined)).toThrow(/must declare llm/);
  });
});

describe('resolveAntiHallucinationPolicy & preTurnRouting', () => {
  it('defaults to routing off and heuristic grounding', () => {
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'openai-compat',
        baseUrl: 'https://api.deepseek.com',
      }),
    ).toEqual({
      enableRouting: false,
      enableDeferred: true,
      enableGrounding: true,
      enableNarration: true,
      groundingMode: 'heuristic',
    });
  });

  it('auto mode enables routing only for ollama / loopback endpoints', () => {
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        preTurnRouting: 'auto',
      }).enableRouting,
    ).toBe(true);
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'openai-compat',
        baseUrl: 'http://localhost:8000/v1',
        preTurnRouting: 'auto',
      }).enableRouting,
    ).toBe(true);
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        preTurnRouting: 'auto',
      }).enableRouting,
    ).toBe(false);
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        preTurnRouting: 'on',
      }).enableRouting,
    ).toBe(true);
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'openai-compat',
        baseUrl: 'https://api.openai.com/v1',
        preTurnRouting: 'on',
        compat: { supportsForcedToolChoice: false },
      }).enableRouting,
    ).toBe(false);
    expect(
      resolveAntiHallucinationPolicy({
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        preTurnRouting: 'auto',
        compat: { supportsForcedToolChoice: false },
      }).enableRouting,
    ).toBe(false);
  });

  it('preserves preTurnRouting and supportsPromptCacheKey through document normalization', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c1',
      connections: [
        {
          id: 'c1',
          provider: 'openai-compat',
          model: 'gpt-5',
          preTurnRouting: 'auto',
          compat: { supportsPromptCacheKey: true },
          enabled: true,
        },
      ],
    });
    const resolved = resolveConnectionSettings(doc, 'c1');
    expect(resolved.preTurnRouting).toBe('auto');
    expect(resolved.compat?.supportsPromptCacheKey).toBe(true);
  });

  it('T-DATA-01: projects legacy helperConnectionId and preserves defaults without capabilities', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c1',
      connections: [
        { id: 'c1', provider: 'openai-compat', model: 'kimi/k3.1-pro', helperConnectionId: 'c2', enabled: true },
        { id: 'c2', provider: 'ollama', model: 'qwen3:8b', enabled: false },
      ],
    });
    expect(doc.defaultConnectionId).toBe('c1');
    expect(doc.capabilities?.helper).toEqual({ mode: 'custom', connectionId: 'c2', model: 'qwen3:8b' });
    expect(resolveHelperBinding(doc).connection?.id).toBe('c2');
  });

  it('T-DATA-02: allows disabled image-only providers alongside an enabled chat provider', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'chat1',
      connections: [
        { id: 'chat1', provider: 'openai-compat', model: 'deepseek-flash', enabled: true },
        { id: 'img1', provider: 'openai-compat', model: 'gpt-image-1', baseUrl: 'http://127.0.0.1:3425/v1', enabled: false },
      ],
      capabilities: {
        imageGen: {
          enabled: true,
          connectionId: 'img1',
          model: 'gpt-image-1',
          protocol: 'openai-images',
          defaults: { aspectRatio: '16:9', quality: 'high', count: 9 },
        },
      },
    });
    expect(doc.connections.find((c) => c.id === 'img1')?.enabled).toBe(false);
    const resolved = resolveImageGenBinding(doc);
    expect(resolved?.connection.id).toBe('img1');
    expect(resolved?.binding.defaults?.count).toBe(4);
    expect(resolved?.binding.defaults?.aspectRatio).toBe('16:9');
  });

  it('T-DATA-03: reports capability references and unbinds cleanly when removing a provider', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c1',
      connections: [
        { id: 'c1', provider: 'openai-compat', model: 'deepseek-flash', enabled: true },
        { id: 'c2', provider: 'openai-compat', model: 'gpt-image-1', enabled: false },
      ],
      capabilities: {
        imageGen: { enabled: true, connectionId: 'c2', model: 'gpt-image-1' },
        helper: { mode: 'custom', connectionId: 'c2', model: 'mini-helper' },
      },
    });
    expect(findCapabilityReferences(doc, 'c2')).toEqual(['image_gen', 'helper']);
    const after = removeConnectionWithCleanup(doc, 'c2');
    expect(after.connections.map((c) => c.id)).toEqual(['c1']);
    expect(after.capabilities?.imageGen).toBeUndefined();
    expect(after.capabilities?.helper).toEqual({ mode: 'follow_chat' });
  });

  it('T-DATA-04: passes unknown future capability keys through verbatim', () => {
    const doc = normalizeLlmSettingsDocument({
      defaultConnectionId: 'c1',
      connections: [{ id: 'c1', provider: 'openai-compat', model: 'deepseek-flash', enabled: true }],
      capabilities: {
        videoGen: { enabled: true, connectionId: 'c1', aspectRatio: '16:9' },
        rerank: { model: 'bge-reranker-v2-m3' },
      },
    });
    expect(doc.capabilities?.videoGen).toEqual({ enabled: true, connectionId: 'c1', aspectRatio: '16:9' });
    expect(doc.capabilities?.rerank).toEqual({ model: 'bge-reranker-v2-m3' });
  });
});
