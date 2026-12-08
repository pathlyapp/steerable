/**
 * ModelPicker 交互测试：
 *   - 目录行渲染 + 选模型（换模型清掉旧档位）；
 *   - 有 reasoningLevels 的模型才出档位选择器；
 *   - 「跟随设置」回到 null（全局设置）；
 *   - offline/stale 状态如实披露（目录不可用 / 缓存），offline 时仍可选择。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModelCatalog } from '@/lib/local-api';

const getLlmModels = vi.fn();
const getLlmSettings = vi.fn();
const getLlmSettingsDocument = vi.fn();

vi.mock('@/lib/local-api', () => ({
  LLM_SETTINGS_CHANGED_EVENT: 'steerable:llm-settings-changed',
  getLlmModels: () => getLlmModels(),
  getLlmSettings: () => getLlmSettings(),
  getLlmSettingsDocument: () => getLlmSettingsDocument(),
}));

const { ModelPicker } = await import('./ModelPicker');

const CATALOG: GatewayModelCatalog = {
  models: [
    {
      id: 'z-ai/glm-5.3-flash',
      name: 'GLM 5.3 Flash',
      window: 131072,
      modalities: ['text'],
      reasoningLevels: ['low', 'high', 'max'],
      pricing: { promptPerMtok: 0.2, completionPerMtok: 0.8 },
      joinedFrom: 'z-ai/glm-5.3-flash',
      capabilities: 'known',
    },
    {
      id: 'openai/qwen/qwen3.8-27b',
      name: null,
      window: null,
      modalities: ['text'],
      reasoningLevels: [],
      pricing: null,
      joinedFrom: null,
      capabilities: 'unknown',
    },
  ],
  catalogStatus: 'live',
  fetchedAt: 1_757_000_000,
  current: { model: null, reasoningEffort: null },
};

function renderPicker(overrides: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
  const props = {
    model: null as string | null,
    reasoningEffort: null as string | null,
    onSelectModel: vi.fn(),
    onSelectEffort: vi.fn(),
    ...overrides,
  };
  const utils = render(<ModelPicker {...props} />);
  return { ...utils, props };
}

describe('ModelPicker', () => {
  beforeEach(() => {
    getLlmModels.mockResolvedValue(CATALOG);
    getLlmSettings.mockResolvedValue({ provider: 'openai-compat', model: 'deepseek-chat' });
  });
  afterEach(() => cleanup());

  it('shows the settings model by default and lists catalog rows', async () => {
    const { props } = renderPicker();
    // 默认展示设置里的模型
    const trigger = await screen.findByText('deepseek-chat');
    fireEvent.click(trigger);

    // 目录行 + 跟随设置行
    expect(await screen.findByText('z-ai/glm-5.3-flash')).toBeTruthy();
    expect(screen.getByText('openai/qwen/qwen3.8-27b')).toBeTruthy();
    expect(screen.getByText(/Follow settings/)).toBeTruthy();
    expect(screen.getByText('Thinking')).toBeTruthy();
    expect(screen.getByText('131K')).toBeTruthy();
    expect(screen.getByText('Unrecognized')).toBeTruthy();

    fireEvent.click(screen.getByText('z-ai/glm-5.3-flash'));
    expect(props.onSelectModel).toHaveBeenCalledWith('z-ai/glm-5.3-flash');
    // 换模型清档位，让 sidecar 按新模型校验
    expect(props.onSelectEffort).toHaveBeenCalledWith(null);
  });

  it('offers the effort picker only for models with reasoning levels', async () => {
    const { props, rerender } = renderPicker({ model: 'z-ai/glm-5.3-flash' });
    // 等目录到达后档位按钮出现
    const effortTrigger = await screen.findByText('Auto');
    fireEvent.click(effortTrigger);
    for (const level of ['low', 'high', 'max']) {
      expect(screen.getByText(level)).toBeTruthy();
    }
    fireEvent.click(screen.getByText('max'));
    expect(props.onSelectEffort).toHaveBeenCalledWith('max');

    // 切到未识别模型：档位选择器消失
    rerender(
      <ModelPicker
        model="openai/qwen/qwen3.8-27b"
        reasoningEffort={null}
        onSelectModel={props.onSelectModel}
        onSelectEffort={props.onSelectEffort}
      />,
    );
    expect(screen.queryByText('Auto')).toBeNull();
  });

  it('discloses the offline state and still allows manual selection', async () => {
    getLlmModels.mockResolvedValue({
      models: [],
      catalogStatus: 'offline',
      error: 'connect refused',
    });
    renderPicker();
    const trigger = await screen.findByText('deepseek-chat');
    fireEvent.click(trigger);
    expect(await screen.findByText('Catalog unavailable')).toBeTruthy();
    expect(screen.getByText(/The gateway is unreachable/)).toBeTruthy();
  });

  it('badges a stale catalog as cache', async () => {
    getLlmModels.mockResolvedValue({ ...CATALOG, catalogStatus: 'stale' });
    renderPicker();
    fireEvent.click(await screen.findByText('deepseek-chat'));
    expect(await screen.findByText('Cached')).toBeTruthy();
    // 缓存目录的模型行照常可选
    expect(screen.getByText('z-ai/glm-5.3-flash')).toBeTruthy();
  });

  it('omits a leading icon on the trigger', async () => {
    renderPicker({ model: 'z-ai/glm-5.3-flash' });
    const trigger = (await screen.findByText('z-ai/glm-5.3-flash')).closest('button');
    expect(trigger).toBeTruthy();
    expect(screen.getByText('This chat')).toBeTruthy();
    // Chevron only — no CPU / vendor logo in the chip.
    expect(trigger!.querySelectorAll('svg')).toHaveLength(1);
  });

  it('resets to the global settings model via 跟随设置', async () => {
    const { props } = renderPicker({ model: 'z-ai/glm-5.3-flash' });
    fireEvent.click(await screen.findByText('z-ai/glm-5.3-flash'));
    fireEvent.click(await screen.findByText(/Follow settings/));
    expect(props.onSelectModel).toHaveBeenCalledWith(null);
  });

  it('renders LLM settings button in menu when onOpenSettings is provided and calls it on click', async () => {
    const onOpenSettings = vi.fn();
    renderPicker({ onOpenSettings });
    const trigger = await screen.findByTestId('model-picker');
    fireEvent.click(trigger);

    const settingsButton = screen.getByTestId('chat-llm-settings');
    expect(settingsButton).toBeTruthy();
    expect(settingsButton.getAttribute('title')).toBe('LLM settings');

    fireEvent.click(settingsButton);
    expect(onOpenSettings).toHaveBeenCalledWith('manual');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('omits LLM settings button in menu when onOpenSettings is not provided', async () => {
    renderPicker();
    const trigger = await screen.findByTestId('model-picker');
    fireEvent.click(trigger);
    expect(screen.queryByTestId('chat-llm-settings')).toBeNull();
  });

  it('shows missing-key indicator dot and pinned setup action when missingCredential is true', async () => {
    const onOpenSettings = vi.fn();
    renderPicker({ missingCredential: true, onOpenSettings });
    const trigger = await screen.findByTitle('API key not configured — click to set up (deepseek-chat)');
    expect(screen.getByTestId('model-picker-missing-key')).toBeTruthy();
    expect(trigger.querySelectorAll('svg')).toHaveLength(1);

    fireEvent.click(trigger);
    const setupItem = screen.getByTestId('model-picker-setup-key');
    expect(screen.getByRole('menu').firstElementChild).toBe(setupItem);
    expect(setupItem.textContent).toContain('API key not configured');
    expect(setupItem.textContent).toContain('Set up now');
    fireEvent.click(setupItem);
    expect(onOpenSettings).toHaveBeenCalledWith('onboarding');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('can switch to another connection while the selected one is missing its key', async () => {
    getLlmSettingsDocument.mockResolvedValue({
      defaultConnectionId: 'cloud',
      connections: [
        { id: 'cloud', enabled: true, label: 'Cloud', model: 'cloud-model' },
        { id: 'local', enabled: true, label: 'Local', model: 'local-model' },
      ],
    });
    getLlmModels.mockResolvedValue({ models: [], catalogStatus: 'offline' });
    const onSelectConnectionModel = vi.fn();
    const onOpenSettings = vi.fn();
    renderPicker({ missingCredential: true, onOpenSettings, onSelectConnectionModel });
    fireEvent.click(await screen.findByText('cloud-model'));
    expect(screen.getByTestId('model-picker-setup-key')).toBeTruthy();
    fireEvent.click(screen.getByText('local-model'));
    expect(onSelectConnectionModel).toHaveBeenCalledWith({ connectionId: 'local', model: 'local-model' });
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('shows a WorkBuddy-style detail card on hover and lets users set thinking effort on uncatalogued models', async () => {
    getLlmModels.mockResolvedValue({
      models: [
        {
          id: 'kimi/k3.1-pro',
          name: 'K3.1 Pro',
          window: 1_048_576,
          modalities: ['text'],
          reasoningLevels: [],
          pricing: { promptPerMtok: 2, completionPerMtok: 10 },
          joinedFrom: null,
          capabilities: 'unknown',
        },
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          window: 131_072,
          modalities: ['text'],
          reasoningLevels: [],
          pricing: null,
          joinedFrom: 'deepseek/deepseek-chat',
          capabilities: 'known',
        },
      ],
      catalogStatus: 'live',
      current: { model: null, reasoningEffort: null },
    });
    getLlmSettings.mockResolvedValue({ provider: 'openai-compat', model: 'kimi/k3.1-pro' });

    const { props, rerender } = renderPicker();
    const trigger = await screen.findByText('kimi/k3.1-pro');
    fireEvent.click(trigger);

    const card = await screen.findByTestId('model-detail-card');
    expect(card.textContent).toContain('K3.1 Pro');
    expect(card.textContent).toContain('1M');
    expect(card.textContent).toContain('$2 / $10 / M');
    expect(card.textContent).toContain('Thinking effort');

    // Expand thinking effort inside the detail card and pick "high".
    fireEvent.click(screen.getByTestId('model-detail-effort-trigger'));
    fireEvent.click(screen.getByTestId('model-detail-effort-high'));

    // Already on default model kimi/k3.1-pro -> sets effort without forcing a chat-level model override.
    expect(props.onSelectModel).not.toHaveBeenCalled();
    expect(props.onSelectEffort).toHaveBeenCalledWith('high');
    expect(screen.queryByRole('menu')).toBeNull();

    // Once effort is set on an uncatalogued model, the quick effort trigger surfaces it.
    rerender(
      <ModelPicker
        model={null}
        reasoningEffort="high"
        onSelectModel={props.onSelectModel}
        onSelectEffort={props.onSelectEffort}
      />,
    );
    expect(screen.getByTestId('reasoning-effort-picker').textContent).toContain('high');

    // Hovering a known non-reasoning model shows "Not supported" instead of an effort toggle.
    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.mouseEnter(screen.getByText('deepseek-chat'));
    expect(screen.getByTestId('model-detail-card').textContent).toContain('Not supported');
    expect(screen.queryByTestId('model-detail-effort-trigger')).toBeNull();
  });

  it('switches both model and thinking effort when picking effort from another hovered model card', async () => {
    getLlmSettingsDocument.mockResolvedValue({
      defaultConnectionId: 'gw',
      connections: [
        { id: 'gw', enabled: true, label: 'Gateway', model: 'kimi/k3.1-pro' },
      ],
    });
    getLlmModels.mockResolvedValue({
      models: [
        {
          id: 'kimi/k3.1-pro',
          name: 'K3.1 Pro',
          window: 1_048_576,
          modalities: ['text'],
          reasoningLevels: [],
          pricing: null,
          joinedFrom: null,
          capabilities: 'unknown',
        },
        {
          id: 'z-ai/glm-5.3-flash',
          name: 'GLM 5.3 Flash',
          window: 131_072,
          modalities: ['text'],
          reasoningLevels: ['low', 'high', 'max'],
          pricing: null,
          joinedFrom: 'z-ai/glm-5.3-flash',
          capabilities: 'known',
        },
      ],
      catalogStatus: 'live',
      current: { model: null, reasoningEffort: null },
    });

    const onSelectConnectionModel = vi.fn();
    const { props } = renderPicker({ onSelectConnectionModel });
    fireEvent.click(await screen.findByText('kimi/k3.1-pro'));

    fireEvent.mouseEnter(screen.getByText('z-ai/glm-5.3-flash'));
    fireEvent.click(screen.getByTestId('model-detail-effort-trigger'));
    fireEvent.click(screen.getByTestId('model-detail-effort-max'));

    expect(props.onSelectModel).toHaveBeenCalledWith('z-ai/glm-5.3-flash');
    expect(onSelectConnectionModel).toHaveBeenCalledWith({
      connectionId: 'gw',
      model: 'z-ai/glm-5.3-flash',
    });
    expect(props.onSelectEffort).toHaveBeenCalledWith('max');
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
