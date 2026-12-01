import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  h,
  makeBroadcast,
  makeEmitCapture,
  makeProjectRegistry,
  makeSupervisor,
  makeToolRouter,
  resetRouterTestkit,
} from '../local-backend/router-testkit.js';
import { LocalBackendRouter } from '../../src/local-backend/router.js';
import { createToolInvokeHandler } from '../../src/sidecar/reverse-tools.js';
import { MemoryStore } from '../../src/memory/store.js';
import {
  bumpSessionCompactionEpoch,
  resetMemorySnapshotsForTests,
} from '../../src/memory/injector.js';
import {
  autoExtractTurnMemory,
  detectMemoryTurnSignal,
} from '../../src/memory/auto-extractor.js';
import {
  extractSavedMemoriesFromActions,
  executeMemoryTool,
  MEMORY_TOOL_SCHEMAS,
} from '../../src/memory/tools.js';
import type { ToolExecContext, ToolRouter } from '../../src/tool-router.js';
import { SecretRedactor } from '../../src/auth/credentials.js';

describe('Phase 18: Long-Term Memory Read/Write Closure, Workspace Routing, 3-State Gating & Auto-Extractor', () => {
  let tempDir = '';
  let prevUserDataDir: string | undefined;

  beforeEach(async () => {
    resetRouterTestkit();
    resetMemorySnapshotsForTests();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steerable-phase18-mem-'));
    h.userDataDir = tempDir;
    prevUserDataDir = process.env.DEEPPATH_USER_DATA_DIR;
    process.env.DEEPPATH_USER_DATA_DIR = tempDir;
  });

  afterEach(async () => {
    if (prevUserDataDir === undefined) delete process.env.DEEPPATH_USER_DATA_DIR;
    else process.env.DEEPPATH_USER_DATA_DIR = prevUserDataDir;
    resetMemorySnapshotsForTests();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  function makeRouterWithMemoryTools(options: {
    projectFolderPath?: string;
    broadcast?: ReturnType<typeof makeBroadcast>['broadcast'];
  } = {}) {
    const projectRegistry = options.projectFolderPath
      ? makeProjectRegistry([
          {
            id: 'proj-1',
            name: 'Project Alpha',
            folderPath: options.projectFolderPath,
            sourceFolders: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ])
      : undefined;
    const tr = makeToolRouter({
      schemas: [
        ...MEMORY_TOOL_SCHEMAS,
        {
          name: 'local_read_file',
          description: 'Read file',
          mode: 'read',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      projectRegistry,
    });
    return new LocalBackendRouter(tr as unknown as ToolRouter, {
      store: h.store,
      broadcast: options.broadcast,
    });
  }

  function installStreamCapture(
    script: (options: Record<string, any>) => void | Promise<void> = () => {},
  ) {
    const supervisor = makeSupervisor();
    h.supervisor = supervisor;
    const seen: Array<Record<string, any>> = [];
    h.streamImpl = async (options) => {
      seen.push(options);
      await script(options);
      return { status: 'completed' };
    };
    return { seen };
  }

  it('T18-01 & T18-02: injects Turn-1 <untrusted_memory_note> outside systemPrompt, keeps prefix frozen mid-session, emits [memory delta] on Turn 2, and refreshes after compactionEpoch bump', async () => {
    const projectPath = path.join(tempDir, 'alpha-repo');
    await fs.mkdir(projectPath, { recursive: true });
    const router = makeRouterWithMemoryTools({ projectFolderPath: projectPath });
    const memStore = new MemoryStore(h.store);

    await memStore.proposeRefinement({
      scope: 'user',
      content: '- Prefer concise Chinese conclusions first.',
      evidence: { chatId: 'seed', turnId: 't0' },
    });
    await memStore.proposeRefinement({
      scope: 'workspace',
      scopeId: projectPath,
      content: '- Run pnpm test:unit before opening PRs.',
      evidence: { chatId: 'seed', turnId: 't0' },
    });

    const chat = await h.store.createChat('新建任务', 'agent-a', 'proj-1');
    const { seen } = installStreamCapture((opts) => {
      opts.onContentDelta?.('Understood.');
    });

    const emit1 = makeEmitCapture();
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'Hello Turn 1' } },
      emit1.emit,
    );

    expect(seen).toHaveLength(1);
    const turn1 = seen[0];
    expect(String(turn1.systemPrompt)).not.toContain('untrusted_memory_note');
    expect(turn1.messages[0].role).toBe('user');
    expect(turn1.messages[0].content).toContain('<untrusted_memory_note trust="untrusted">');
    expect(turn1.messages[0].content).toContain('Prefer concise Chinese conclusions first.');
    expect(turn1.messages[0].content).toContain('Run pnpm test:unit before opening PRs.');
    const frozenPrefix = turn1.messages[0].content;

    // Mid-session write via /api/v2/memory/propose
    const proposeRes = await router.handle({
      method: 'POST',
      path: '/api/v2/memory/propose',
      body: {
        scope: 'workspace',
        scopeId: projectPath,
        chatId: chat.id,
        turnId: 't1',
        content: '- Avoid default exports in new modules.',
      },
    });
    expect(proposeRes.status).toBe(200);

    const emit2 = makeEmitCapture();
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'Hello Turn 2' } },
      emit2.emit,
    );
    expect(seen).toHaveLength(2);
    const turn2 = seen[1];
    // Turn-1 anchored prefix stays byte-for-byte identical; delta rides on latest user message
    expect(turn2.messages[0].content).toBe(frozenPrefix);
    const lastUser2 = turn2.messages[turn2.messages.length - 1].content as string;
    expect(lastUser2).toContain('[memory delta] saved workspace paragraph');
    expect(lastUser2).toContain('Hello Turn 2');

    // Compaction epoch bump refreshes the anchored snapshot with the new rule
    bumpSessionCompactionEpoch(chat.id);
    const emit3 = makeEmitCapture();
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'Hello Turn 3' } },
      emit3.emit,
    );
    expect(seen[2].messages[0].content).toContain('Avoid default exports in new modules.');
  });

  it('T18-03 & T18-04: normalizes unbound chat workspace memory to "default" and blocks memory_propose in forked chats & subagents', async () => {
    const tr = makeToolRouter({
      schemas: MEMORY_TOOL_SCHEMAS,
      execute: async (
        call: { name: string; arguments?: Record<string, unknown> },
        context?: ToolExecContext,
      ) =>
        executeMemoryTool(call.name, call.arguments ?? {}, {
          store: h.store,
          chatId: context?.chatId,
          workspaceId: context?.memoryWorkspaceId ?? (context?.projectRoot ?? undefined),
          principal: context?.principal,
          isSubagent: context?.isSubagent,
          isFork: context?.isFork,
        }),
    }) as unknown as ToolRouter;
    const router = new LocalBackendRouter(tr, { store: h.store });

    const unboundChat = await h.store.createChat('新建任务', 'agent-a', null);
    const invokeHandler = createToolInvokeHandler({
      toolRouter: tr,
      store: h.store,
      resolveProjectRoot: async (cid) => router.resolveChatWorkspaceRoot(cid),
      resolveMemoryWorkspaceId: async (cid) =>
        (await router.resolveChatProject(cid))?.folderPath ?? 'default',
    });

    const saveRes = (await invokeHandler({
      name: 'memory_propose',
      arguments: { scope: 'workspace', content: '- Unbound default workspace convention.' },
      context: { chatId: unboundChat.id, mode: 'agent' },
    })) as { success: boolean; refinement?: { scopeId: string } };
    expect(saveRes.success).toBe(true);
    expect(saveRes.refinement?.scopeId).toBe('default');

    // Settings GET /api/v2/memory?scope=workspace (without scopeId) reads the exact same 'default' bucket!
    const getRes = await router.handle({
      method: 'GET',
      path: '/api/v2/memory?scope=workspace',
    });
    expect(getRes.status).toBe(200);
    expect((getRes.data as { contentMarkdown: string }).contentMarkdown).toContain(
      'Unbound default workspace convention.',
    );

    // Forked chat cannot call memory_propose via reverse-tools
    const forkedChat = await h.store.createChat('分叉任务', 'agent-a', null);
    await h.store.updateChat(forkedChat.id, { forkedFrom: unboundChat.id });
    const forkWrite = (await invokeHandler({
      name: 'memory_propose',
      arguments: { scope: 'user', content: '- Should be rejected in fork.' },
      context: { chatId: forkedChat.id, mode: 'agent' },
    })) as { success: boolean; error?: string };
    expect(forkWrite.success).toBe(false);
    expect(forkWrite.error).toBe('subagent_memory_write_forbidden');

    // Subagent cannot call memory_propose via reverse-tools
    const subWrite = (await invokeHandler({
      name: 'memory_propose',
      arguments: { scope: 'user', content: '- Should be rejected in subagent.' },
      context: { chatId: unboundChat.id, mode: 'agent', childId: 'child-1' },
    })) as { success: boolean; error?: string };
    expect(subWrite.success).toBe(false);
    expect(subWrite.error).toBe('subagent_memory_write_forbidden');
  });

  it('T18-05..T18-07: enforces off / ask / auto 3-state tool modes and persists savedMemories metadata', async () => {
    const router = makeRouterWithMemoryTools();
    const memStore = new MemoryStore(h.store);
    const chat = await h.store.createChat('新建任务', 'agent-a', null);

    // 1. mode = 'off' -> zero memory tools exposed
    await memStore.setPermissionMode('off');
    const capOff = installStreamCapture((opts) => opts.onContentDelta?.('off reply'));
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'turn off' } },
      makeEmitCapture().emit,
    );
    const offToolNames = (capOff.seen[0].tools as Array<{ name: string }>).map((t) => t.name);
    expect(offToolNames).not.toContain('memory_propose');
    expect(offToolNames).not.toContain('memory_read');
    expect(offToolNames).not.toContain('memory_search');

    // 2. mode = 'ask' -> memory_propose has mode='local' & approvalCategory='memory'
    await memStore.setPermissionMode('ask');
    const capAsk = installStreamCapture((opts) => opts.onContentDelta?.('ask reply'));
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'turn ask' } },
      makeEmitCapture().emit,
    );
    const askPropose = (
      capAsk.seen[0].tools as Array<{ name: string; mode?: string; approvalCategory?: string }>
    ).find((t) => t.name === 'memory_propose');
    expect(askPropose).toMatchObject({
      name: 'memory_propose',
      mode: 'local',
      approvalCategory: 'memory',
    });

    // 3. mode = 'auto' -> memory_propose switches to mode='safe_write' (no approval popup)
    //    and persists savedMemories on the assistant message when executed!
    await memStore.setPermissionMode('auto');
    const capAuto = installStreamCapture((opts) => {
      opts.onToolStart?.({
        id: 'tc-mem-1',
        tool: 'memory_propose',
        arguments: { scope: 'user', content: '- Always answer in Chinese.' },
      });
      opts.onToolAction?.({
        id: 'tc-mem-1',
        tool: 'memory_propose',
        arguments: { scope: 'user', content: '- Always answer in Chinese.' },
        success: true,
        result: {
          success: true,
          event: 'memory_saved',
          refinement: { id: 'r001', scope: 'user', scopeId: 'local-user' },
        },
      });
      opts.onText?.('Saved your preference.');
    });
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message: 'turn auto' } },
      makeEmitCapture().emit,
    );
    const autoPropose = (
      capAuto.seen[0].tools as Array<{ name: string; mode?: string; approvalCategory?: string }>
    ).find((t) => t.name === 'memory_propose');
    expect(autoPropose?.mode).toBe('auto_local');
    expect(autoPropose?.approvalCategory).toBe('memory');

    // listMessages returns DESC order (newest first)
    const storedMessages = await h.store.listMessages(chat.id);
    const lastAssistant = storedMessages.find((m) => m.role === 'assistant');
    const meta = JSON.parse(String(lastAssistant?.messageMetadata ?? '{}')) as {
      savedMemories?: Array<{ refinementId: string; scope: string; summary: string }>;
    };
    expect(meta.savedMemories).toEqual([
      {
        refinementId: 'r001',
        scope: 'user',
        scopeId: 'local-user',
        summary: 'Always answer in Chinese.',
      },
    ]);
  });

  it('T18-09..T18-13: signal-gated auto-extractor incurs 0 LLM calls on ordinary turns, extracts preferences/lessons in auto mode, redacts secrets, and honors Tombstone revocations', async () => {
    const memStore = new MemoryStore(h.store);
    await memStore.setPermissionMode('auto');

    // T18-09: Ordinary turn -> 0 LLM calls
    const generateSpy = vi.fn(async () => ({
      content: '{"shouldSave":true,"scope":"user","content":"- Should never be called"}',
    }));
    const ordinary = await autoExtractTurnMemory({
      memoryStore: memStore,
      chatId: 'c1',
      turnId: 't1',
      workspaceId: 'default',
      userText: '帮我算一下 128 * 256 等于多少',
      assistantText: '32768',
      completionStatus: 'completed',
      executedActions: [],
      generateFn: generateSpy,
    });
    expect(ordinary.triggered).toBe(false);
    expect(generateSpy).not.toHaveBeenCalled();

    // T18-11: Skip if memory_propose already succeeded in turn
    const alreadySaved = await autoExtractTurnMemory({
      memoryStore: memStore,
      chatId: 'c1',
      turnId: 't2',
      workspaceId: 'default',
      userText: '记住以后一律用 pnpm',
      assistantText: '好的，已记住。',
      completionStatus: 'completed',
      executedActions: [{ tool: 'memory_propose', success: true }],
      generateFn: generateSpy,
    });
    expect(alreadySaved.triggered).toBe(false);
    expect(generateSpy).not.toHaveBeenCalled();

    // T18-10: Explicit preference signal -> saves via MemoryStore, Tombstone blocks re-learning after withdraw
    const prefGenerate = vi.fn(async () => ({
      content: '{"shouldSave":true,"scope":"user","content":"- 统一使用 pnpm 管理包依赖"}',
    }));
    const extracted = await autoExtractTurnMemory({
      memoryStore: memStore,
      chatId: 'c1',
      turnId: 't3',
      workspaceId: 'default',
      userText: '以后统一用 pnpm，不要再用 npm 了',
      assistantText: '明白，后续统一使用 pnpm。',
      completionStatus: 'completed',
      executedActions: [],
      generateFn: prefGenerate,
    });
    expect(extracted.triggered).toBe(true);
    expect(extracted.signal).toBe('explicit_preference');
    expect(extracted.saved).toHaveLength(1);
    expect(extracted.saved[0]?.summary).toBe('统一使用 pnpm 管理包依赖');

    // Withdraw -> Tombstone blocks identical re-extraction (T18-13)
    await memStore.withdrawRefinement({ refinementId: extracted.saved[0]!.refinementId });
    const reExtracted = await autoExtractTurnMemory({
      memoryStore: memStore,
      chatId: 'c1',
      turnId: 't4',
      workspaceId: 'default',
      userText: '记住统一用 pnpm',
      assistantText: '好的。',
      completionStatus: 'completed',
      executedActions: [],
      generateFn: prefGenerate,
    });
    expect(reExtracted.saved).toEqual([]);

    // T18-10b: Repeated tool failure recovery signal
    expect(
      detectMemoryTurnSignal({
        userText: '运行单元测试',
        assistantText: '已定位到需要指定 tsconfig 后通过。',
        completionStatus: 'completed',
        executedActions: [
          { tool: 'local_exec_shell', success: false, error: 'exit 1' },
          { tool: 'local_exec_shell', success: false, error: 'exit 1' },
          { tool: 'local_exec_shell', success: true },
        ],
      }),
    ).toBe('failure_recovery');

    // T18-12: Secret redaction & secret-like output rejection
    const redactor = new SecretRedactor();
    redactor.registerSecret('sk-proj-supersecretvalue1234567890');
    let capturedPrompt = '';
    const secretGenerate = vi.fn(async (req: { messages: Array<{ content: string }> }) => {
      capturedPrompt = req.messages.map((m) => m.content).join('\n');
      return {
        content:
          '{"shouldSave":true,"scope":"user","content":"- Use API key sk-abcdefghijklmnopqrstuvwxyz123456"}',
      };
    });
    const secretRes = await autoExtractTurnMemory({
      memoryStore: memStore,
      chatId: 'c1',
      turnId: 't5',
      workspaceId: 'default',
      userText: '记住我的 key 是 sk-proj-supersecretvalue1234567890',
      assistantText: '收到',
      completionStatus: 'completed',
      executedActions: [],
      redactor,
      generateFn: secretGenerate,
    });
    expect(capturedPrompt).not.toContain('sk-proj-supersecretvalue1234567890');
    expect(secretRes.saved).toEqual([]);
    expect(extractSavedMemoriesFromActions([])).toEqual([]);
  });
});
