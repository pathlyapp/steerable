import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LLM_SETTINGS,
  factoryLlmSettingsDocument,
  normalizeLlmSettingsDocument,
  patchDefaultConnection,
  resolveConnectionSettings,
  startupLlmSettingsDocument,
} from '../../src/storage/llm-settings.js';

describe('llm settings document', () => {
  it('空记录收成出厂 DeepSeek，扁平旧设置收成同一条连接', () => {
    expect(resolveConnectionSettings(normalizeLlmSettingsDocument(null))).toEqual(DEFAULT_LLM_SETTINGS);
    const once = normalizeLlmSettingsDocument({
      provider: 'openai-compat',
      vendorId: 'acme',
      model: 'acme-chat',
      apiKey: 'sk-old',
    });
    const twice = normalizeLlmSettingsDocument({
      provider: 'openai-compat',
      vendorId: 'acme',
      model: 'acme-chat',
      apiKey: 'sk-old',
    });
    expect(once.connections).toHaveLength(1);
    expect(once.connections[0].id).toBe(twice.connections[0].id);
    expect(once.connections[0].apiKey).toBe('sk-old');
  });

  it('默认必须是一条启用的连接，最后一条不能被关掉', () => {
    const document = normalizeLlmSettingsDocument({
      defaultConnectionId: 'gone',
      connections: [
        { id: 'a', provider: 'openai-compat', model: 'a', enabled: false },
        { id: 'b', provider: 'ollama', model: 'b', enabled: true },
      ],
    });
    expect(document.defaultConnectionId).toBe('b');
    expect(document.connections[0].enabled).toBe(false);

    const only = normalizeLlmSettingsDocument({
      defaultConnectionId: 'a',
      connections: [{ id: 'a', provider: 'openai-compat', model: 'a', enabled: false }],
    });
    expect(only.connections[0].enabled).toBe(true);
    expect(only.defaultConnectionId).toBe('a');
  });

  it('扁平保存只改默认连接', () => {
    const document = factoryLlmSettingsDocument();
    document.connections.push({
      id: 'other',
      provider: 'anthropic',
      model: 'claude',
      apiKey: 'sk-other',
      enabled: true,
    });
    const saved = patchDefaultConnection(document, {
      ...resolveConnectionSettings(document),
      model: 'deepseek-pro',
      apiKey: 'sk-new',
    });
    expect(saved.connections.find((connection) => connection.id === 'other')?.apiKey).toBe('sk-other');
    expect(resolveConnectionSettings(saved).model).toBe('deepseek-pro');
    expect(resolveConnectionSettings(saved).apiKey).toBe('sk-new');
  });

  it('点名的连接不存在时回到默认，且不把默认地址写进结果以外的字段', () => {
    const document = normalizeLlmSettingsDocument({
      defaultConnectionId: 'a',
      connections: [
        { id: 'a', provider: 'openai-compat', model: 'a', baseUrl: 'https://a.example', enabled: true },
        { id: 'b', provider: 'anthropic', model: 'b', baseUrl: 'https://b.example', enabled: false },
      ],
    });
    expect(resolveConnectionSettings(document, 'missing').model).toBe('a');
    expect(resolveConnectionSettings(document, 'b').baseUrl).toBe('https://a.example');
  });

  it('启动时只移除出厂身份，保留自定义身份', () => {
    const defaults = factoryLlmSettingsDocument();
    expect(defaults).not.toHaveProperty('systemPrompt');
    const factoryPrompt = '你是 Agent，A local desktop AI partner，优先给出可执行建议并在需要时调用本地工具。';
    expect(startupLlmSettingsDocument({ ...defaults, systemPrompt: factoryPrompt })).toEqual({
      document: defaults, changed: true,
    });
    const custom = { ...defaults, systemPrompt: factoryPrompt.replace('Agent', '编辑') };
    expect(startupLlmSettingsDocument(custom)).toEqual({ document: custom, changed: false });
    expect(startupLlmSettingsDocument(defaults).changed).toBe(false);
  });

  it('启动时把单条没改过的 Ollama 换成出厂 DeepSeek', () => {
    const current = normalizeLlmSettingsDocument({
      provider: 'ollama',
      model: 'llama3.1:8b',
      baseUrl: 'http://127.0.0.1:11434',
    });
    const migrated = startupLlmSettingsDocument(current);
    expect(migrated.changed).toBe(true);
    expect(resolveConnectionSettings(migrated.document).model).toBe(DEFAULT_LLM_SETTINGS.model);
  });
});
