/**
 * AgentPage — 对话主页面（落地页 /agent 与会话页 /agent/:chatId）：
 *   - 落地页：输入即建会话并跳转，首条消息经 pending-first-message 接力自动发出；
 *     创建失败展示错误；浏览器预览模式禁用输入并提示；
 *   - 水合层：加载态 → 历史消息按时间正序渲染（后端返回 DESC，前端翻正）；
 *     失败时横幅提示、输入框仍可用；预览模式跳过水合；
 *   - 发送流程：真实 useChatStream + mock transport——用户消息与流式回复都渲染，
 *     流式中停止按钮经 transport.cancelActive 真正取消后端回合，错误落进消息；
 *   - W7-1 中断恢复卡（继续走 resume 通道 / 忽略仅本次挂载隐藏）；
 *   - plan 模式回合结束后的「开始执行计划」操作条；
 *   - 助手回复后的 3 条下一轮输入建议（历史 metadata 水合 / 广播到达）；
 *   - 切走再切回时用 live-stream 快照叠出远端运行中的回合。
 * 子组件自身的交互（ChatInput 排队、ChatHeader 分支菜单、ModelPicker 目录）
 * 由各自的测试覆盖，这里只验页面级接线。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSEEvent } from '@steerable/agent-protocol';
import type { AgentOutletContext } from '@/layouts/AgentLayout';
import { getChatProjectContext, type LocalChat, type LocalChatAgent } from '@/lib/local-api';
import { resetProjectsStoreForTests } from '@/hooks/useProjects';
import { clearChatModeStoreForTests } from '@/lib/chat-mode-store';
import * as packRegistry from '@/packs/registry';
import * as demoFlag from '@/lib/demo-flag';
import { resetWebHostToolsForTests } from '@/lib/host-tools';
import { resetChatDraftsForTests } from '@/lib/chat-draft-store';

const electronState = { active: true };
const bridgeRequest = vi.fn();
const captureScreenshot = vi.fn();
const selectDirectory = vi.fn();
const createProject = vi.fn();
const updateChatProject = vi.fn();
const streamMock = vi.fn();
const steerMock = vi.fn();
const cancelActiveMock = vi.fn();
const attachmentsSave = vi.fn();
let suggestedRepliesHandler:
  | ((payload: { chatId: string; messageId: string; suggestions: string[] }) => void)
  | null = null;
const regenerateChatMessage = vi.fn();
const getChatLiveStream = vi.fn();
const listProjects = vi.fn();
const listChatTasks = vi.fn();
const getLlmModels = vi.fn();
const getLlmSettings = vi.fn();
const setLlmSettings = vi.fn();
const getLlmCredential = vi.fn();
const trackBehavior = vi.fn();
const packEventHandlers = new Map<string, (value: unknown) => void>();

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => electronState.active,
  getHostBridge: () =>
    electronState.active
      ? {
          runtime: 'local',
          platform: 'darwin',
          local: { captureScreenshot: (rect?: unknown) => captureScreenshot(rect), selectDirectory },
          localBackend: {
            request: (input: { method: string; path: string; body?: unknown }) =>
              bridgeRequest(input),
            startStream: vi.fn(async () => null),
            cancelStream: vi.fn(),
            steerChat: (_chatId: string, content: string) => steerMock(content),
          },
          attachments: {
            save: (input: {
              chatId: string;
              files: Array<{ path?: string; name?: string; data?: string }>;
            }) => attachmentsSave(input),
          },
          onSuggestedReplies: (callback: (payload: {
            chatId: string;
            messageId: string;
            suggestions: string[];
          }) => void) => {
            suggestedRepliesHandler = callback;
            return () => {
              if (suggestedRepliesHandler === callback) suggestedRepliesHandler = null;
            };
          },
          onPackEvent: (event: string, callback: (value: unknown) => void) => {
            packEventHandlers.set(event, callback);
            return () => {
              if (packEventHandlers.get(event) === callback) packEventHandlers.delete(event);
            };
          },
        }
      : null,
}));

vi.mock('@/lib/local-api', () => ({
  getChatLiveStream: (chatId: string) => getChatLiveStream(chatId),
  openLocalPath: vi.fn(async () => ({ success: true })),
  revealLocalPath: vi.fn(async () => ({ success: true })),
  getLocalFileDownload: vi.fn(async () => ({
    fileName: '报告.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 1024,
    base64: 'QkFTRTY0',
  })),
  listProjects: () => listProjects(),
  listChatTasks: (chatId: string) => listChatTasks(chatId),
  LLM_SETTINGS_CHANGED_EVENT: 'steerable:llm-settings-changed',
  getLlmModels: (draft?: unknown) => getLlmModels(draft),
  getLlmSettings: () => getLlmSettings(),
  setLlmSettingsDocument: async (document: {
    defaultConnectionId: string;
    connections: Array<Record<string, unknown> & { id: string }>;
    systemPrompt?: string;
    execTimeoutSeconds?: number;
  }) => {
    const connection = document.connections.find((item) => item.id === document.defaultConnectionId)
      ?? document.connections[document.connections.length - 1];
    await setLlmSettings({
      ...connection,
      systemPrompt: document.systemPrompt,
      execTimeoutSeconds: document.execTimeoutSeconds,
    });
    return document;
  },
  getLlmSettingsDocument: async () => {
    const settings = await getLlmSettings();
    return {
      defaultConnectionId: 'demo',
      connections: [{
        id: 'demo',
        enabled: true,
        provider: settings.provider ?? 'openai-compat',
        vendorId: settings.vendorId,
        model: settings.model,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
      }],
    };
  },
  setLlmSettings: (s: unknown) => setLlmSettings(s),
  getLlmCredential: () => getLlmCredential(),
  getCompatFlags: vi.fn(async () => ({ flags: [] })),
  getProviderPresets: vi.fn(async () => ({ presets: [] })),
  getCatalogProviders: vi.fn(async () => ({ providers: [] })),
  resolveProviderPreset: vi.fn(async () => ({ preset: null })),
  getChatProjectContext: vi.fn(async () => ({ project: null, ruleFileCount: 0 })),
  setProjectTrusted: vi.fn(async () => ({ success: true })),
  updateChatProject: (...args: unknown[]) => updateChatProject(...args),
  createProject: (...args: unknown[]) => createProject(...args),
  updateProject: vi.fn(async () => ({ success: true })),
  getChat: vi.fn(async () => ({ id: 'chat-1', title: 'Chat', forkedFrom: null })),
  getChatBranches: vi.fn(async () => ({ activeRecordId: 'r1', lineage: [], children: [] })),
  activateChatBranch: vi.fn(async () => ({ activeRecordId: 'r1', messageCount: 0 })),
  getChatBranchTree: vi.fn(async () => ({
    activeRecordId: 'r1',
    tree: null,
    nodeCount: 0,
    truncated: false,
  })),
  mergeTaskWorktree: vi.fn(),
  discardTaskWorktree: vi.fn(),
}));

vi.mock('@/lib/chat-transport', () => ({
  createHostChatTransport: () => ({
    stream: (
      input: { content: string; metadata?: Record<string, unknown> },
      onEvent: (event: SSEEvent) => void,
    ) => streamMock(input, onEvent),
    steer: (content: string, options?: { execPolicy?: string }) => steerMock(content, options),
    cancelActive: () => cancelActiveMock(),
  }),
  regenerateChatMessage: (chatId: string, messageId: string) =>
    regenerateChatMessage(chatId, messageId),
}));

vi.mock('@/lib/insights', () => ({
  trackBehavior: (name: string, props?: Record<string, unknown>) => trackBehavior(name, props),
}));

const { AgentPage } = await import('./AgentPage');

const AGENT: LocalChatAgent = {
  id: 'local-assistant',
  slug: 'local-assistant',
  name: '本地助手',
  icon: null,
  color: '#4f46e5',
  description: null,
  rolePrompt: null,
  isBuiltin: true,
};

const CHAT: LocalChat = {
  id: 'chat-1',
  projectId: null,
  userId: 'local',
  title: '示例对话',
  agentId: AGENT.id,
  createdAt: '2026-09-01T08:00:00.000Z',
  updatedAt: '2026-09-01T08:05:00.000Z',
  isPinned: false,
  systemPrompt: null,
  pinnedRefs: null,
};

function makeCtx(overrides: Partial<AgentOutletContext> = {}): AgentOutletContext {
  return {
    chats: [CHAT],
    agents: [AGENT],
    isLoading: false,
    error: null,
    selectedAgentId: AGENT.id,
    setSelectedAgentId: vi.fn(),
    refreshChats: vi.fn(async () => {}),
    refreshAgents: vi.fn(async () => {}),
    createChat: vi.fn(async () => 'chat-new'),
    deleteChat: vi.fn(async () => true),
    patchChatTitle: vi.fn(),
    patchChatUpdatedAt: vi.fn(),
    isLoadingMoreChats: false,
    hasMoreChats: false,
    loadMoreChats: vi.fn(async () => {}),
    registerChatMessageSender: vi.fn(),
    sendChatMessage: vi.fn(),
    inspectTask: vi.fn(),
    chatSlots: [],
    rightPanel: null,
    openPanelIds: [],
    hiddenPanelCount: 0,
    hiddenPanelTitle: null,
    onOpenRightPanel: vi.fn(),
    ...overrides,
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}{loc.search}</div>;
}

function renderPage(entry: string, ctx: AgentOutletContext) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          element={
            <>
              <Outlet context={ctx} />
              <LocationProbe />
            </>
          }
        >
          <Route path="/" element={<AgentPage />} />
          <Route path="/agent" element={<AgentPage />} />
          <Route path="/agent/:chatId" element={<AgentPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

/** 历史消息水合的默认应答；各用例可按路径覆盖。 */
function defaultBridgeRequest(input: { method: string; path: string }): Promise<unknown> {
  if (input.path.includes('/messages')) {
    return Promise.resolve({ messages: [], interrupted: false });
  }
  if (input.path.endsWith('/chat-agents/skills')) return Promise.resolve({ skills: [] });
  if (input.path.endsWith('/chat-agents/mcp-tools')) return Promise.resolve({ mcpTools: [] });
  return Promise.resolve({});
}

/**
 * 模拟真实 transport 的事件序列（见 lib/chat-transport.ts 的 LocalBackendSseAdapter）：
 * 每个 content 增量都会同步合成一条 turn_timeline 事件，助手气泡的正文靠它渲染。
 */
function emitTextReply(onEvent: (event: SSEEvent) => void, text: string) {
  onEvent({ type: 'content', content: text });
  onEvent({
    type: 'agent',
    event: 'turn_timeline',
    payload: { blocks: [{ type: 'text', content: text }] },
  });
  onEvent({ type: 'done' });
}

/**
 * 往输入框键入文本并等受控值同步完成（发送按钮可用即同步完成）。
 * 必须先 focus：ChatInput 的布局副作用只在编辑器聚焦时才跳过重写 DOM，
 * 不聚焦时任何重渲染都会把键入内容清掉（真实用户打字时编辑器必然聚焦）。
 *
 * 全量并行跑时，水合/skills/直播快照等异步应答落地触发的重渲染可能恰好
 * 打在 fireEvent.input 与 setTimeout(0) 同步之间，把 textContent 重置回
 * 受控空值——键入就此丢失。真实用户遇到会重打，测试也按重试建模：
 * 最多 3 次，消除这类时序抖动。
 */
async function typeComposer(text: string) {
  const editor = screen.getByRole('textbox') as HTMLElement;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    editor.focus();
    editor.textContent = text;
    fireEvent.input(editor);
    // 编辑器同步经 setTimeout(0) 推受控值；全量并行跑时定时器调度较慢，给足轮询预算。
    const synced = await waitFor(
      () => {
        const send = screen.getByTestId('chat-send') as HTMLButtonElement;
        expect(send.disabled).toBe(false);
      },
      { timeout: 2000 },
    )
      .then(() => true)
      .catch(() => false);
    if (synced) return;
  }
  // 三次都被重渲染清掉：按最终状态断言失败，把 DOM 打出来便于诊断。
  const send = screen.getByTestId('chat-send') as HTMLButtonElement;
  expect(send.disabled).toBe(false);
}

/** 预览模式（输入禁用）下键入：发送按钮永不放行，只等一个事件循环让同步落地。 */
async function typeComposerDisabled(text: string) {
  const editor = screen.getByRole('textbox') as HTMLElement;
  editor.focus();
  editor.textContent = text;
  fireEvent.input(editor);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

function pressEnter() {
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
}

beforeEach(() => {
  resetProjectsStoreForTests();
  clearChatModeStoreForTests();
  resetChatDraftsForTests();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  electronState.active = true;
  suggestedRepliesHandler = null;
  packEventHandlers.clear();
  bridgeRequest.mockImplementation(defaultBridgeRequest);
  getChatLiveStream.mockResolvedValue({ active: false });
  listProjects.mockResolvedValue({ projects: [] });
  listChatTasks.mockResolvedValue({ tasks: [] });
  getLlmModels.mockResolvedValue({ models: [], catalogStatus: 'offline' });
  getLlmSettings.mockResolvedValue({ provider: 'openai-compat', model: 'acme-chat' });
  setLlmSettings.mockImplementation(async (s: unknown) => s);
  getLlmCredential.mockResolvedValue({
    ok: true,
    source: 'config',
    envNames: ['DEEPSEEK_API_KEY'],
    provider: 'openai-compat',
    vendorId: 'deepseek',
    model: 'acme-chat',
  });
  streamMock.mockImplementation(
    async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
      emitTextReply(onEvent, '默认回复');
    },
  );
  steerMock.mockResolvedValue(true);
  attachmentsSave.mockResolvedValue({ files: [] });
});

afterEach(cleanup);

describe('AgentPage 落地页（EmptyChatGate）', () => {
  it('无 chatId 时渲染落地页：品牌 logo、副标题与输入框', async () => {
    renderPage('/agent', makeCtx());
    await screen.findByTestId('empty-chat-home');
    expect(screen.getByRole('img', { name: 'Steerable Shell' })).toBeTruthy();
    expect(screen.queryByText('Steerable Shell')).toBeNull();
    expect(screen.getByText('Type a message to start a new chat.')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('输入消息：创建会话、暂存首条消息并跳转，新页面自动接力发出', async () => {
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    await typeComposer('你好，帮我看看日志');
    pressEnter();

    await waitFor(() =>
      expect(ctx.createChat).toHaveBeenCalledWith(expect.objectContaining({ agentId: AGENT.id })),
    );
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/agent/chat-new'));
    expect(trackBehavior).toHaveBeenCalledWith(
      'composer_send',
      expect.objectContaining({ home: true, mode: 'agent' }),
    );
    // 接力：新会话视图挂载后自动把暂存的首条消息发出去。
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: '你好，帮我看看日志' }),
        expect.any(Function),
      ),
    );
    expect(await screen.findByText('默认回复')).toBeTruthy();
  });

  it('落地页带附件：先建会话再落盘，正文写落盘路径而不是空引用', async () => {
    attachmentsSave.mockResolvedValue({
      files: [{ name: '纪要.docx', path: '/data/attachments/chat-new/纪要.docx', size: 12 }],
    });
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    await typeComposer('这是什么文件');
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File(['hello-docx'], '纪要.docx')] },
      });
    });
    pressEnter();

    await waitFor(() => expect(ctx.createChat).toHaveBeenCalled());
    await waitFor(() =>
      expect(attachmentsSave).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'chat-new',
          files: [expect.objectContaining({ name: '纪要.docx', data: expect.any(String) })],
        }),
      ),
    );
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: '这是什么文件\n\n---\nRelated files:\n- `/data/attachments/chat-new/纪要.docx`',
        }),
        expect.any(Function),
      ),
    );
  });

  it('空输入不创建会话', async () => {
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    pressEnter();
    expect(ctx.createChat).not.toHaveBeenCalled();
  });

  it('创建会话失败时展示错误并恢复可交互', async () => {
    const ctx = makeCtx({
      createChat: vi.fn(async () => {
        throw new Error('磁盘已满');
      }),
    });
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    await typeComposer('hello');
    pressEnter();
    expect((await screen.findByRole('alert')).textContent).toContain('磁盘已满');
    expect(screen.queryByText('Creating chat…')).toBeNull();
    // 未跳转
    expect(screen.getByTestId('loc').textContent).toBe('/agent');
  });

  it('创建会话返回空 id 时提示重试', async () => {
    const ctx = makeCtx({ createChat: vi.fn(async () => null) });
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    await typeComposer('hello');
    pressEnter();
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to create the chat. Please try again.');
  });

  it('带 ?projectId= 进入时创建会话携带项目', async () => {
    const ctx = makeCtx();
    renderPage('/agent?projectId=proj-9', ctx);
    await screen.findByTestId('empty-chat-home');
    await typeComposer('看下构建');
    pressEnter();
    await waitFor(() =>
      expect(ctx.createChat).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj-9' })),
    );
  });

  it('浏览器预览模式提示无 IPC 桥接，输入不创建会话', async () => {
    electronState.active = false;
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    expect(screen.getByText(/Browser preview mode/)).toBeTruthy();
    await typeComposerDisabled('hello');
    pressEnter();
    expect(ctx.createChat).not.toHaveBeenCalled();
  });

  it('未配置 API Key 时首屏展示引导卡与模型未配置点，点击发送弹窗拦截并在保存密钥后自动续发', async () => {
    let hasSavedKey = false;
    getLlmCredential.mockImplementation(async () => ({
      ok: hasSavedKey,
      source: hasSavedKey ? 'config' : 'missing',
      envNames: ['DEEPSEEK_API_KEY'],
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-flash',
    }));
    getLlmSettings.mockResolvedValue({
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
    });
    setLlmSettings.mockImplementation(async (s: Record<string, unknown>) => {
      if (typeof s.apiKey === 'string' && s.apiKey.trim()) {
        hasSavedKey = true;
      }
      window.dispatchEvent(new Event('steerable:llm-settings-changed'));
      return s;
    });

    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    expect(await screen.findByTestId('llm-onboarding-card')).toBeTruthy();
    expect(screen.getByTestId('model-picker-missing-key')).toBeTruthy();

    await typeComposer('帮我整理当前目录');
    pressEnter();

    // 未建空废会话，而是弹出带续发提示的模型配置弹窗（高级项默认收起）
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(await screen.findByTestId('llm-settings-dialog')).toBeTruthy();
    expect(screen.getByTestId('llm-intercept-notice').textContent).toContain(
      'your message will be sent automatically',
    );
    expect(await screen.findByTestId('llm-advanced-disclosure')).toBeTruthy();

    // 未填 Key 直接点保存：留在弹窗并给出提示，不误发必败请求
    fireEvent.click(await screen.findByTestId('llm-settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('llm-intercept-notice').getAttribute('role')).toBe('alert'),
    );
    expect(ctx.createChat).not.toHaveBeenCalled();

    // 填入 Key 并按回车直接保存 → 自动关闭弹窗并把刚才的消息发出去
    const keyInput = document.querySelector<HTMLInputElement>(
      '[data-settings-field="llm-api-key"]',
    )!;
    fireEvent.change(keyInput, { target: { value: 'sk-live-new-user-key' } });
    fireEvent.keyDown(keyInput, { key: 'Enter' });

    await waitFor(() => expect(ctx.createChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/agent/chat-new'));
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: '帮我整理当前目录' }),
        expect.any(Function),
      ),
    );
  });

  it('opens model setup from the picker and saves a key from the fixed footer', async () => {
    getLlmCredential.mockResolvedValue({ ok: false, source: 'missing' });
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('model-picker-missing-key');
    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-picker-setup-key'));
    const dialog = await screen.findByRole('dialog', { name: 'Set up model service' });
    expect(screen.getByTestId('llm-onboarding-notice')).toBeTruthy();
    expect(screen.queryByTestId('llm-intercept-notice')).toBeNull();
    const key = await screen.findByLabelText('API Key');
    expect(document.activeElement).toBe(key);
    fireEvent.click(screen.getByTestId('llm-advanced-disclosure'));
    const save = screen.getByTestId('llm-settings-save');
    expect(save.closest('footer')).toBeTruthy();
    expect(dialog.querySelector('footer')).toBe(save.closest('footer'));
    expect(key.closest('footer')).toBeNull();
    fireEvent.change(key, { target: { value: 'test-key' } });
    getLlmCredential.mockResolvedValue({ ok: true, source: 'config' });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByTestId('llm-settings-dialog')).toBeNull());
    expect(setLlmSettings).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'test-key' }));
    expect(ctx.createChat).not.toHaveBeenCalled();
  });

  it('未配置 API Key 发送被拦截后按 Esc 关闭弹窗：保留输入框草稿且不建空会话', async () => {
    getLlmCredential.mockResolvedValue({
      ok: false,
      source: 'missing',
      envNames: ['DEEPSEEK_API_KEY'],
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-flash',
    });
    const ctx = makeCtx();
    renderPage('/agent', ctx);
    await screen.findByTestId('empty-chat-home');
    await screen.findByTestId('llm-onboarding-card');

    await typeComposer('保留我的草稿');
    pressEnter();
    expect(await screen.findByTestId('llm-settings-dialog')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('llm-settings-dialog')).toBeNull());
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox').textContent).toBe('保留我的草稿');
  });

  it('会话内未配置 API Key 时展示横幅拦截发送：Esc 还原草稿，保存密钥后自动发出', async () => {
    let hasSavedKey = false;
    getLlmCredential.mockImplementation(async () => ({
      ok: hasSavedKey,
      source: hasSavedKey ? 'config' : 'missing',
      envNames: ['DEEPSEEK_API_KEY'],
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-flash',
    }));
    getLlmSettings.mockResolvedValue({
      provider: 'openai-compat',
      vendorId: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
    });
    setLlmSettings.mockImplementation(async (s: Record<string, unknown>) => {
      if (typeof s.apiKey === 'string' && s.apiKey.trim()) {
        hasSavedKey = true;
      }
      window.dispatchEvent(new Event('steerable:llm-settings-changed'));
      return s;
    });

    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) return Promise.resolve({
        messages: [{ id: 'previous', chatId: 'chat-1', role: 'user', content: '已有问题', createdAt: '2026-09-01T08:00:00Z' }],
        interrupted: false,
      });
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    expect(await screen.findByTestId('llm-onboarding-banner')).toBeTruthy();

    await typeComposer('会话内待发送问题');
    pressEnter();
    expect(await screen.findByTestId('llm-settings-dialog')).toBeTruthy();
    expect(streamMock).not.toHaveBeenCalled();

    // 先按 Esc 取消：草稿自动还原回输入框
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('llm-settings-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('会话内待发送问题'));
    expect(streamMock).not.toHaveBeenCalled();

    // 再次发送并保存密钥：自动续发本轮消息
    pressEnter();
    expect(await screen.findByTestId('llm-settings-dialog')).toBeTruthy();
    const keyInput = await screen.findByLabelText('API Key');
    fireEvent.change(keyInput, { target: { value: 'sk-session-key' } });
    fireEvent.keyDown(keyInput, { key: 'Enter' });

    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: '会话内待发送问题' }),
        expect.any(Function),
      ),
    );
    expect(await screen.findByText('默认回复')).toBeTruthy();
  });
});

describe('Home starters', () => {
  const project = { id: 'folder-project', name: 'mock-repo', folderPath: '/tmp/mock-repo' };
  const projectSlot = '[the change I want to make]';

  async function expectSlot(editor: HTMLElement, slot: string) {
    await waitFor(() => {
      expect(document.activeElement).toBe(editor);
      const range = window.getSelection()?.getRangeAt(0);
      expect(range?.toString()).toBe(slot);
    });
  }

  it.each(['/', '/agent/chat-1'])('preserves even the last pending keystroke when switching cards at %s', async (entry) => {
    const ctx = makeCtx();
    renderPage(entry, ctx);
    expect(await screen.findAllByTestId('home-starter-card')).toHaveLength(4);
    const editor = screen.getByRole('textbox');
    fireEvent.click(screen.getByRole('button', { name: /Plan a task/ }));
    await expectSlot(editor, '[my goal]');
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Draft a document/ }));
    await expectSlot(editor, '[my audience and purpose]');
    expect(editor.textContent).not.toContain('my goal');

    editor.textContent = '我手写的半句需求';
    fireEvent.input(editor);
    fireEvent.click(screen.getByRole('button', { name: /Compare options/ }));
    await expectSlot(editor, '[the options I am considering]');
    expect(editor.textContent).toMatch(/^我手写的半句需求\n\nCompare /);
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('selects the suggested expert and puts the caret at the end of a pack template without a slot', async () => {
    const template = 'Review these notes.';
    const pack = vi.spyOn(packRegistry, 'getPackHomeStarters').mockReturnValue([
      { id: 'expert', title: 'Review notes', tag: 'Review', summary: 'Get feedback', prompt: template, agentId: 'reviewer' },
    ]);
    try {
      const ctx = makeCtx({ agents: [AGENT, { ...AGENT, id: 'reviewer', name: 'Reviewer' }] });
      renderPage('/', ctx);
      fireEvent.click(await screen.findByRole('button', { name: /Review notes/ }));
      const editor = screen.getByRole('textbox');
      await waitFor(() => {
        const range = window.getSelection()?.getRangeAt(0);
        expect(range?.collapsed).toBe(true);
        expect(range?.startContainer).toBe(editor.firstChild);
        expect(range?.startOffset).toBe(template.length);
        expect(document.activeElement).toBe(editor);
      });
      expect(ctx.setSelectedAgentId).toHaveBeenCalledWith('reviewer');
      expect(ctx.createChat).not.toHaveBeenCalled();
      expect(streamMock).not.toHaveBeenCalled();
    } finally {
      pack.mockRestore();
    }
  });

  it('submits a demo scenario directly even when the pack supplies normal starters', async () => {
    const demo = vi.spyOn(demoFlag, 'isDemoMode').mockReturnValue(true);
    const pack = vi.spyOn(packRegistry, 'getPackHomeStarters');
    try {
      const ctx = makeCtx();
      renderPage('/', ctx);
      const grid = await screen.findByTestId('demo-playbook-starters');
      expect(pack).not.toHaveBeenCalled();
      fireEvent.click(grid.querySelector('button')!);
      await waitFor(() => expect(ctx.createChat).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(streamMock).toHaveBeenCalledTimes(1));
    } finally {
      demo.mockRestore();
      pack.mockRestore();
    }
  });

  it('keeps the supported mode and current expert when a pack recommends unavailable choices', async () => {
    vi.stubEnv('VITE_CHAT_MODES', '["agent"]');
    resetWebHostToolsForTests();
    const pack = vi.spyOn(packRegistry, 'getPackHomeStarters').mockReturnValue([
      { id: 'plan', title: 'Make a plan', tag: 'Research', summary: 'Outline a task', prompt: '[first] then [last]', mode: 'plan', agentId: 'removed' },
    ]);
    try {
      const ctx = makeCtx();
      renderPage('/', ctx);
      fireEvent.click(await screen.findByRole('button', { name: /Make a plan/ }));
      await expectSlot(screen.getByRole('textbox'), '[last]');
      expect(screen.queryByTestId('mode-plan')).toBeNull();
      expect(ctx.setSelectedAgentId).not.toHaveBeenCalled();
      expect(ctx.createChat).not.toHaveBeenCalled();
      pressEnter();
      await waitFor(() => expect(streamMock).toHaveBeenCalled());
      expect(streamMock.mock.calls[0][0].metadata?.mode).toBeUndefined();
    } finally {
      pack.mockRestore();
      vi.unstubAllEnvs();
      resetWebHostToolsForTests();
    }
  });

  it('binds a newly chosen folder on the homepage and creates the chat only on Enter', async () => {
    selectDirectory.mockResolvedValueOnce({ canceled: false, filePaths: [project.folderPath] });
    createProject.mockImplementationOnce(async () => {
      listProjects.mockResolvedValue({ projects: [project] });
      return { project };
    });
    const ctx = makeCtx();
    renderPage('/', ctx);
    const card = await screen.findByRole('button', { name: /Explore a project/ });
    fireEvent.click(card);
    await screen.findByRole('button', { name: project.name });
    const editor = screen.getByRole('textbox');
    await expectSlot(editor, projectSlot);
    expect(createProject).toHaveBeenCalledWith({ name: project.name, folderPath: project.folderPath });
    fireEvent.click(card);
    expect(selectDirectory).toHaveBeenCalledTimes(1);
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
    pressEnter();
    await waitFor(() => expect(ctx.createChat).toHaveBeenCalledWith(expect.objectContaining({ projectId: project.id })));
  });

  it('reuses a chosen folder and binds the existing empty session', async () => {
    listProjects.mockResolvedValue({ projects: [project] });
    selectDirectory.mockResolvedValueOnce({ canceled: false, filePaths: [`${project.folderPath}/`] });
    const ctx = makeCtx();
    renderPage('/agent/chat-1', ctx);
    fireEvent.click(await screen.findByRole('button', { name: /Explore a project/ }));
    await expectSlot(screen.getByRole('textbox'), projectSlot);
    expect(updateChatProject).toHaveBeenCalledWith(CHAT.id, project.id);
    expect(ctx.refreshChats).toHaveBeenCalled();
    expect(createProject).not.toHaveBeenCalled();
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('keeps the existing project when a directly opened empty chat is outside the loaded sidebar page', async () => {
    vi.mocked(getChatProjectContext).mockResolvedValueOnce({ project: { ...project, trusted: false } });
    renderPage('/agent/chat-1', makeCtx({ chats: [] }));
    fireEvent.click(await screen.findByRole('button', { name: /Explore a project/ }));
    await expectSlot(screen.getByRole('textbox'), projectSlot);
    expect(selectDirectory).not.toHaveBeenCalled();
    expect(updateChatProject).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it.each(['/', '/agent/chat-1'])('still prefills and focuses after canceling the native folder picker at %s', async (entry) => {
    selectDirectory.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    const ctx = makeCtx();
    renderPage(entry, ctx);
    fireEvent.click(await screen.findByRole('button', { name: /Explore a project/ }));
    await expectSlot(screen.getByRole('textbox'), projectSlot);
    expect(selectDirectory).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(createProject).not.toHaveBeenCalled();
    expect(updateChatProject).not.toHaveBeenCalled();
    expect(ctx.createChat).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });
});

describe('AgentPage 水合层（AgentChatLoader）', () => {
  it('水合期间显示加载态，完成后按时间正序渲染历史消息', async () => {
    let resolveMessages: (value: unknown) => void = () => {};
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return new Promise((resolve) => {
          resolveMessages = resolve;
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    expect(await screen.findByText('Loading chat history…')).toBeTruthy();

    // 后端按 createdAt DESC 返回（最新在前），页面应翻正为 ASC。
    resolveMessages({
      messages: [
        {
          id: 'm2',
          chatId: 'chat-1',
          role: 'assistant',
          content: '助手回复',
          createdAt: '2026-09-01T08:01:00.000Z',
        },
        {
          id: 'm1',
          chatId: 'chat-1',
          role: 'user',
          content: '用户提问',
          createdAt: '2026-09-01T08:00:00.000Z',
        },
      ],
      interrupted: false,
    });
    const userBubble = await screen.findByText('用户提问');
    const assistantBubble = await screen.findByText('助手回复');
    expect(
      userBubble.compareDocumentPosition(assistantBubble) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // 水合请求打在会话消息端点上
    expect(
      bridgeRequest.mock.calls.some(([input]) =>
        String(input.path).includes('/api/v2/chats/chat-1/messages'),
      ),
    ).toBe(true);
  });

  it('历史消息加载失败时显示错误横幅，输入框仍可用', async () => {
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) return Promise.reject(new Error('数据库锁定'));
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    expect((await screen.findByText(/Failed to load chat history/)).textContent).toContain('数据库锁定');
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('浏览器预览模式跳过水合直接渲染输入框', async () => {
    electronState.active = false;
    renderPage('/agent/chat-1', makeCtx());
    expect(await screen.findByRole('textbox')).toBeTruthy();
    expect(screen.queryByText('Loading chat history…')).toBeNull();
    expect(bridgeRequest).not.toHaveBeenCalled();
  });

  it('刷新后从助手 metadata 水合子代理：顶栏显示名而非 slug，且不再画看板', async () => {
    const researcher: LocalChatAgent = {
      ...AGENT,
      id: 'agent-researcher',
      slug: 'researcher',
      name: '调研员',
      color: '#2563eb',
    };
    const engineer: LocalChatAgent = {
      ...AGENT,
      id: 'agent-engineer',
      slug: 'script-engineer',
      name: '脚本工程师',
      color: '#16a34a',
    };
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm2',
              chatId: 'chat-1',
              role: 'assistant',
              content: '两位都做完了。',
              createdAt: '2026-09-20T08:01:00.000Z',
              messageMetadata: JSON.stringify({
                agentId: AGENT.id,
                orchestrationChildEvents: [
                  {
                    kind: 'child_spawned',
                    childId: '0.1',
                    task: '调研 PDF 方案',
                    profile: 'researcher',
                  },
                  {
                    kind: 'child_spawned',
                    childId: '0.2',
                    task: '写汇总脚本',
                    profile: 'script-engineer',
                  },
                  { kind: 'child_completed', childId: '0.1', status: 'completed' },
                  { kind: 'child_completed', childId: '0.2', status: 'completed' },
                ],
              }),
            },
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'user',
              content: '@调研员 @脚本工程师 拆开做',
              createdAt: '2026-09-20T08:00:00.000Z',
            },
          ],
          interrupted: false,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx({ agents: [AGENT, researcher, engineer] }));
    expect((await screen.findAllByText('调研员')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('脚本工程师').length).toBeGreaterThan(0);
    expect(screen.queryByText('researcher')).toBeNull();
    expect(screen.queryByText('script-engineer')).toBeNull();
    // 水合出来的子代理只喂顶栏徽章：看板与 `委派 · X` 工具行重复，已撤掉。
    const badges = await screen.findByTestId('turn-agent-badges');
    expect(badges.textContent).toContain('调研员');
    expect(badges.textContent).toContain('脚本工程师');
    expect(document.querySelector('.steerable-orchestration-plan')).toBeNull();
  });
});

describe('AgentPage 发送流程', () => {
  it('发送消息：transport 收到内容，用户消息与流式回复都渲染', async () => {
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        emitTextReply(onEvent, '这是回复');
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('你好');
    pressEnter();

    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: '你好' }),
        expect.any(Function),
      ),
    );
    expect(await screen.findByText('这是回复')).toBeTruthy();
    // 用户气泡落地（输入框已清空，剩下的文本节点即消息）
    expect(screen.getByText('你好')).toBeTruthy();
    expect(trackBehavior).toHaveBeenCalledWith(
      'composer_send',
      expect.objectContaining({ mode: 'agent', empty: false }),
    );
  });

  it('流式中显示停止按钮，点击经 cancelActive 取消后端回合', async () => {
    let finishStream: () => void = () => {};
    streamMock.mockImplementation((_input: unknown, onEvent: (event: SSEEvent) => void) => {
      onEvent({ type: 'content', content: '部分回复' });
      onEvent({
        type: 'agent',
        event: 'turn_timeline',
        payload: { blocks: [{ type: 'text', content: '部分回复' }] },
      });
      return new Promise<void>((resolve) => {
        finishStream = resolve;
      });
    });
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('讲个故事');
    pressEnter();

    const stop = await screen.findByRole('button', { name: 'Stop generating' });
    expect(await screen.findByText('部分回复')).toBeTruthy();
    fireEvent.click(stop);
    expect(cancelActiveMock).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeTruthy();
    await act(async () => {
      finishStream();
    });
    await screen.findByRole('button', { name: 'Send message' });
  });

  it('排队和插队读取当前命令沙箱档', async () => {
    let finishStream: () => void = () => {};
    streamMock.mockImplementation((_input: unknown, onEvent: (event: SSEEvent) => void) => {
      if (streamMock.mock.calls.length === 1) {
        onEvent({ type: 'content', content: '部分回复' });
        onEvent({
          type: 'agent',
          event: 'turn_timeline',
          payload: { blocks: [{ type: 'text', content: '部分回复' }] },
        });
        return new Promise<void>((resolve) => {
          finishStream = resolve;
        });
      }
      emitTextReply(onEvent, '下一条');
    });
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('先说');
    pressEnter();
    await screen.findByText('部分回复');

    fireEvent.click(screen.getByTestId('exec-policy-picker'));
    fireEvent.click(screen.getByTestId('exec-policy-full'));

    await typeComposer('排队这条');
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('排队这条'));
    pressEnter();
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe(''));

    await typeComposer('插一句');
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('插一句'));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', metaKey: true });
    await waitFor(() =>
      expect(steerMock).toHaveBeenCalledWith('插一句', { execPolicy: 'full' }),
    );

    await act(async () => {
      finishStream();
    });
    await waitFor(() => expect(streamMock).toHaveBeenCalledTimes(2));
    expect(streamMock.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ metadata: expect.objectContaining({ execPolicy: 'workspace' }) }),
    );
    expect(streamMock.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        content: '排队这条',
        metadata: expect.objectContaining({ execPolicy: 'full' }),
      }),
    );
  });

  it('流式传输出错时错误落进助手消息', async () => {
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        onEvent({ type: 'error', message: '网关超时' });
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('你好');
    pressEnter();
    // useChatStream 把错误打成 "[stream error] ..." 内容，AssistantMessage 的
    // readTurnFailure 剥掉前缀后渲染失败卡片。live 路径没有分类信息，所以
    // 显示通用标题，原始文本在「详情」里（这里是唯一能看到它的地方）。
    expect(await screen.findByText('Reply failed')).toBeTruthy();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByTestId('turn-failure-details').textContent).toContain('网关超时');
  });

  it('挂载时向布局注册发送器，卸载时注销', async () => {
    const ctx = makeCtx();
    const { unmount } = renderPage('/agent/chat-1', ctx);
    await screen.findByRole('textbox');
    expect(ctx.registerChatMessageSender).toHaveBeenCalledWith(expect.any(Function));
    unmount();
    expect(ctx.registerChatMessageSender).toHaveBeenLastCalledWith(null);
  });

  it('点击分享调用主进程截图', async () => {
    captureScreenshot.mockResolvedValue({ success: true, width: 100, height: 80 });
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'assistant',
              content: '历史回复',
              createdAt: '2026-09-01T08:00:00.000Z',
            },
          ],
          interrupted: false,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    fireEvent.click(await screen.findByRole('button', { name: 'Share chat screenshot' }));
    await waitFor(() => expect(captureScreenshot).toHaveBeenCalled());
  });
});

describe('AgentPage 中断恢复卡（W7-1）', () => {
  function hydrateInterrupted() {
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'user',
              content: '之前的问题',
              createdAt: '2026-09-01T08:00:00.000Z',
            },
          ],
          interrupted: true,
        });
      }
      return defaultBridgeRequest(input);
    });
  }

  it('上一轮中断时展示恢复卡，「继续上次回复」走 resume 通道', async () => {
    hydrateInterrupted();
    renderPage('/agent/chat-1', makeCtx());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue last reply' }));
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: '',
          metadata: expect.objectContaining({ resume: true }),
        }),
        expect.any(Function),
      ),
    );
    // resume 不追加用户消息：列表里仍只有「之前的问题」一条用户消息
    expect(screen.getAllByText('之前的问题')).toHaveLength(1);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Continue last reply' })).toBeNull(),
    );
  });

  it('「忽略」仅本次挂载隐藏中断卡，不发起 resume', async () => {
    hydrateInterrupted();
    renderPage('/agent/chat-1', makeCtx());
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Continue last reply' })).toBeNull(),
    );
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('子代理索引迟迟不回也不耽误恢复卡出现', async () => {
    // 注册表是跨进程查询，冷启动时 sidecar 常返回 503 或慢到几秒。它只是
    // 「面板还能列出多少子代理」的增强项；首屏必需的恢复卡排在它后面等，
    // 用户就会看到一段空会话（CI 上直接 20s 超时）。
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/children')) {
        return new Promise(() => {
          // 永不 settle：模拟 sidecar 还没起来。
        });
      }
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'user',
              content: '之前的问题',
              createdAt: '2026-09-01T08:00:00.000Z',
            },
          ],
          interrupted: true,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());

    expect(
      await screen.findByRole('button', { name: 'Continue last reply' }),
    ).toBeTruthy();
  });
});

describe('AgentPage plan 模式操作条', () => {
  const SAMPLE_PROPOSED_PLAN = [
    '我已经梳理完代码结构，下面是实施方案：',
    '',
    '<proposed_plan>',
    '# 登录模块重构方案',
    '',
    '- [ ] 抽离认证中间件',
    '- [ ] 补充集成测试',
    '',
    '```ts',
    'export function verifyToken(token: string): boolean {',
    '  return token.length > 0;',
    '}',
    '```',
    '</proposed_plan>',
  ].join('\n');

  it('T-WEB-06: Plan 模式纯提问澄清回复不误显操作条；仅含 <proposed_plan> 时展示操作栏并支持原地执行', async () => {
    let callCount = 0;
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        callCount += 1;
        if (callCount === 1) {
          emitTextReply(onEvent, '在给出方案前想确认一下：是否需要兼容旧版 Session Cookie？');
        } else if (callCount === 2) {
          emitTextReply(onEvent, SAMPLE_PROPOSED_PLAN);
        } else {
          emitTextReply(onEvent, '已开始执行方案');
        }
      },
    );

    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByTestId('mode-plan'));
    await typeComposer('先出个计划');
    pressEnter();

    await screen.findByText(/是否需要兼容旧版 Session Cookie/);
    expect(screen.queryByTestId('plan-execute')).toBeNull();

    await typeComposer('不需要兼容旧版 Cookie');
    pressEnter();

    const execute = await screen.findByTestId('plan-execute');
    expect(screen.getByTestId('plan-execute-fresh')).toBeTruthy();
    expect(screen.getByTestId('plan-copy')).toBeTruthy();

    fireEvent.click(execute);
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Start executing the plan above.' }),
        expect.any(Function),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('plan-execute')).toBeNull());
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('false');
  });

  it('T-WEB-07: 点击「新对话执行」创建干净会话并以 Agent 模式发送已审批计划正文', async () => {
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        emitTextReply(onEvent, SAMPLE_PROPOSED_PLAN);
      },
    );
    const ctx = makeCtx({
      chats: [
        CHAT,
        {
          ...CHAT,
          id: 'chat-new',
          title: '新执行对话',
        },
      ],
    });
    renderPage('/agent/chat-1', ctx);
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByTestId('mode-plan'));
    await typeComposer('先出个计划');
    pressEnter();

    const freshBtn = await screen.findByTestId('plan-execute-fresh');
    streamMock.mockClear();
    fireEvent.click(freshBtn);

    await waitFor(() => expect(ctx.createChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/agent/chat-new'));
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Implement the following approved plan:'),
        }),
        expect.any(Function),
      ),
    );
    const sentInput = streamMock.mock.calls[0]?.[0] as {
      content: string;
      metadata?: Record<string, unknown>;
    };
    expect(sentInput.content).toContain('# 登录模块重构方案');
    expect(sentInput.metadata?.mode).toBeUndefined();
  });

  it('「继续打磨」收起操作条且保持在 Plan 模式、不自动发送消息', async () => {
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        emitTextReply(onEvent, SAMPLE_PROPOSED_PLAN);
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByTestId('mode-plan'));
    await typeComposer('先出个计划');
    pressEnter();
    await screen.findByTestId('plan-execute');
    streamMock.mockClear();
    fireEvent.click(screen.getByTestId('plan-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('plan-execute')).toBeNull());
    expect(streamMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('true');
  });

  it('T-WEB-01 & T-WEB-06: 会话级模式隔离不跨会话污染，且刷新重开含 <proposed_plan> 的历史会话仍恢复操作栏', async () => {
    const ctx = makeCtx({
      chats: [
        CHAT,
        {
          ...CHAT,
          id: 'chat-2',
          title: '第二个对话',
        },
      ],
    });
    const first = renderPage('/agent/chat-1', ctx);
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByTestId('mode-plan'));
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('true');
    first.unmount();

    // 新对话落地页默认回到 Agent 模式，不被 chat-1 的 Plan 污染
    const home = renderPage('/agent', ctx);
    await screen.findByRole('textbox');
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('false');
    home.unmount();

    // 另一个历史会话 chat-2 同样保持 Agent 模式
    const second = renderPage('/agent/chat-2', ctx);
    await screen.findByRole('textbox');
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('false');
    second.unmount();

    // 切回 chat-1（且模拟历史水合返回已落库的 <proposed_plan>）：恢复 Plan 模式与可执行操作栏
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/chats/chat-1/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm2',
              chatId: 'chat-1',
              role: 'assistant',
              content: SAMPLE_PROPOSED_PLAN,
              createdAt: '2026-09-01T08:01:00.000Z',
            },
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'user',
              content: '先出个计划',
              messageMetadata: JSON.stringify({ mode: 'plan' }),
              createdAt: '2026-09-01T08:00:00.000Z',
            },
          ],
          interrupted: false,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', ctx);
    expect(await screen.findByTestId('plan-execute')).toBeTruthy();
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('true');
  });

  it('T-WEB-04: 输入 /plan <任务> 自动切入 Plan 模式并剥离斜杠前缀下发本轮规划请求', async () => {
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('false');

    await typeComposer('/plan 梳理数据库迁移步骤');
    pressEnter();

    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          content: '梳理数据库迁移步骤',
          metadata: expect.objectContaining({ mode: 'plan' }),
        }),
        expect.any(Function),
      ),
    );
    expect(screen.getByTestId('mode-plan').getAttribute('aria-checked')).toBe('true');
  });
});

describe('AgentPage 侧栏正在生成指示', () => {
  function listenStreaming(chatId: string) {
    const flags: boolean[] = [];
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ chatId: string; isStreaming: boolean }>).detail;
      if (detail?.chatId === chatId) flags.push(detail.isStreaming);
    };
    window.addEventListener('chat:streaming-change', onChange);
    return {
      flags,
      stop() {
        window.removeEventListener('chat:streaming-change', onChange);
      },
    };
  }

  it('本页回合结束时通知侧栏停止正在生成', async () => {
    const events = listenStreaming('chat-1');
    try {
      renderPage('/agent/chat-1', makeCtx());
      await screen.findByRole('textbox');
      await typeComposer('你好');
      pressEnter();
      await screen.findByText('默认回复');
      await waitFor(() => expect(events.flags.at(-1)).toBe(false));
    } finally {
      events.stop();
    }
  });

  it('切走时回合仍在流式，不把侧栏指示清成结束', async () => {
    let release: (() => void) | undefined;
    streamMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const events = listenStreaming('chat-1');
    try {
      const view = renderPage('/agent/chat-1', makeCtx());
      await screen.findByRole('textbox');
      await typeComposer('做一个自我介绍');
      pressEnter();
      await screen.findByRole('button', { name: 'Stop generating' });
      expect(events.flags.at(-1)).toBe(true);
      view.unmount();
      expect(events.flags.at(-1)).toBe(true);
      release?.();
    } finally {
      events.stop();
    }
  });
});

describe('AgentPage 远端回合恢复', () => {
  it('切回时远端回合仍在运行：叠加显示运行中的部分内容', async () => {
    getChatLiveStream.mockResolvedValue({
      active: true,
      status: 'running',
      content: '远端正在输出',
    });
    renderPage('/agent/chat-1', makeCtx());
    expect(await screen.findByText('远端正在输出')).toBeTruthy();
    // 远端运行中等同流式：输入区显示停止按钮
    expect(await screen.findByRole('button', { name: 'Stop generating' })).toBeTruthy();
  });

  it('后端主动回合广播开始流式状态，结束后重新水合消息', async () => {
    let finished = false;
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: finished
            ? [{
                id: 'a-wake',
                chatId: 'chat-1',
                role: 'assistant',
                content: '后台目标已继续',
                createdAt: '2026-09-01T08:06:00.000Z',
              }]
            : [],
          interrupted: false,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');

    const liveStreamCallsBeforeStart = getChatLiveStream.mock.calls.length;
    getChatLiveStream.mockResolvedValue({ active: false });
    act(() => {
      packEventHandlers.get('chat-turn-started')?.({ chatId: 'chat-1' });
    });
    expect(await screen.findByRole('button', { name: 'Stop generating' })).toBeTruthy();
    await waitFor(() => {
      expect(getChatLiveStream.mock.calls.length).toBeGreaterThan(liveStreamCallsBeforeStart);
    });
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeTruthy();

    finished = true;
    getChatLiveStream.mockResolvedValue({ active: false });
    act(() => {
      packEventHandlers.get('chat-turn-finished')?.({ chatId: 'chat-1' });
    });
    expect(await screen.findByText('后台目标已继续')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Send message' })).toBeTruthy();
  });
});

describe('AgentPage 追问建议', () => {
  it('历史助手消息带 suggestedReplies 时渲染芯片，点击即发出', async () => {
    bridgeRequest.mockImplementation((input: { method: string; path: string }) => {
      if (input.path.includes('/messages')) {
        return Promise.resolve({
          messages: [
            {
              id: 'm2',
              chatId: 'chat-1',
              role: 'assistant',
              content: 'PPT 已生成。如需修改内容或调整样式，请告诉我。',
              createdAt: '2026-09-17T08:01:00.000Z',
              messageMetadata: JSON.stringify({
                suggestedReplies: ['调整封面配色', '把个人简介写得更具体', '再加一页项目案例'],
              }),
            },
            {
              id: 'm1',
              chatId: 'chat-1',
              role: 'user',
              content: '制作自我介绍ppt',
              createdAt: '2026-09-17T08:00:00.000Z',
            },
          ],
          interrupted: false,
        });
      }
      return defaultBridgeRequest(input);
    });
    renderPage('/agent/chat-1', makeCtx());
    expect(await screen.findByTestId('suggested-replies')).toBeTruthy();
    fireEvent.click(screen.getByText('调整封面配色'));
    await waitFor(() =>
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ content: '调整封面配色' }),
        expect.any(Function),
      ),
    );
  });

  it('回合结束后收到 suggested-replies 广播则画出芯片', async () => {
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        onEvent({ type: 'content', content: 'PPT 已生成' });
        onEvent({
          type: 'agent',
          event: 'turn_timeline',
          payload: { blocks: [{ type: 'text', content: 'PPT 已生成' }] },
        });
        onEvent({
          type: 'agent',
          event: 'message_id',
          payload: { messageId: 'asst-db-1' },
        });
        onEvent({ type: 'done' });
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('做个 ppt');
    pressEnter();
    await screen.findByText('PPT 已生成');
    await waitFor(() => expect(suggestedRepliesHandler).toBeTruthy());
    act(() => {
      suggestedRepliesHandler?.({
        chatId: 'chat-1',
        messageId: 'asst-db-1',
        suggestions: ['调整封面配色', '把个人简介写得更具体', '再加一页项目案例'],
      });
    });
    expect(await screen.findByText('调整封面配色')).toBeTruthy();
  });

  it('流式 message_id 携带 messageMetadata 时连续多轮发送不崩溃且保留结构化失败卡片', async () => {
    let call = 0;
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        call += 1;
        if (call === 1) {
          onEvent({ type: 'content', content: 'UI_AUTUMN 回复' });
          onEvent({
            type: 'agent',
            event: 'turn_timeline',
            payload: { blocks: [{ type: 'text', content: 'UI_AUTUMN 回复' }] },
          });
          onEvent({
            type: 'agent',
            event: 'message_id',
            payload: {
              messageId: 'asst-db-autumn',
              messageMetadata: JSON.stringify({ completionStatus: 'completed' }),
            },
          });
          onEvent({ type: 'done' });
        } else {
          onEvent({
            type: 'agent',
            event: 'message_id',
            payload: {
              messageId: 'asst-db-413',
              messageMetadata: JSON.stringify({
                completionStatus: 'failed',
                completionReason: 'HTTP 413 Request Entity Too Large',
                traceId: 'trace-live-413',
                failure: {
                  kind: 'context_overflow',
                  statusCode: 413,
                  provider: 'openai_compat',
                },
              }),
            },
          });
          onEvent({ type: 'error', message: 'HTTP 413 Request Entity Too Large' });
        }
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('第一句');
    pressEnter();
    expect(await screen.findByText('UI_AUTUMN 回复')).toBeTruthy();

    await typeComposer('第二句超大负载');
    pressEnter();
    const card = await screen.findByTestId('turn-failure');
    expect(card.getAttribute('data-failure-kind')).toBe('context_overflow');
  });

  it('认证失败回合点击 Continue 后立即收起为已继续行，不再在成功回复上方残留红色警告卡', async () => {
    let callCount = 0;
    streamMock.mockImplementation(
      async (_input: unknown, onEvent: (event: SSEEvent) => void) => {
        callCount += 1;
        if (callCount === 1) {
          onEvent({
            type: 'agent',
            event: 'message_id',
            payload: {
              messageId: 'msg-auth-fail',
              messageMetadata: JSON.stringify({
                completionStatus: 'failed',
                completionReason: '401 Unauthorized',
                traceId: 'trace-auth-401',
                failure: {
                  kind: 'auth',
                  statusCode: 401,
                  provider: 'deepseek',
                },
              }),
            },
          });
          onEvent({ type: 'error', message: '401 Unauthorized' });
        } else {
          emitTextReply(onEvent, '你好，API Key 已恢复正常。');
        }
      },
    );
    renderPage('/agent/chat-1', makeCtx());
    await screen.findByRole('textbox');
    await typeComposer('hi');
    pressEnter();

    const card = await screen.findByTestId('turn-failure');
    expect(card.getAttribute('data-failure-kind')).toBe('auth');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('你好，API Key 已恢复正常。')).toBeTruthy();
    expect(screen.queryByTestId('turn-failure')).toBeNull();
    const collapsed = screen.getByTestId('continued-here');
    expect(collapsed.textContent).toContain('API key rejected here. Continued.');

    fireEvent.click(screen.getByText('API key rejected here. Continued.'));
    const expandedCard = screen.getByTestId('turn-failure');
    expect(expandedCard.textContent).toContain('Check the API key in settings.');
    expect(expandedCard.textContent).not.toContain('select Continue');
  });
});
