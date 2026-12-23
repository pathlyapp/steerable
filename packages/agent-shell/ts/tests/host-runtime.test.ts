/**
 * HostRuntime（host/runtime.ts）装配与生命周期测试。
 *
 * 这是 CS（Electron）与 BS（headless server）共享的组合根——历史上两处
 * 各自装配导致 BS 漏接 TaskService。钉住的契约：
 *  - 所有服务构造并接线（终端事件 → 广播；任务服务挂到 router）；
 *  - 启动时恢复持久化的命令默认超时；
 *  - start() 幂等、清扫崩溃遗留的 running 任务、sidecar/终端预热不阻塞；
 *  - read_state.seed 处理器校验入参形状并返回 seeded 计数；
 *  - shutdown 逆序停包装配、杀终端、停 sidecar。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.DEEPPATH_USER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'host-runtime-'));

const mocks = vi.hoisted(() => ({
  setDefaultExecTimeoutMs: vi.fn(),
  executorInit: vi.fn(async () => {}),
  seedReadState: vi.fn(() => 0),
  getLlmSettings: vi.fn(async (): Promise<unknown> => undefined),
  setLlmSettings: vi.fn(async (settings: unknown) => settings),
  failRunningTasks: vi.fn(async () => 0),
  getChat: vi.fn(async (): Promise<unknown> => undefined),
  recordUsageEvent: vi.fn(async () => {}),
  terminalOn: vi.fn(),
  terminalKillAll: vi.fn(),
  terminalEnsurePrimary: vi.fn(() => ({ id: 'main' })),
  startHostSidecar: vi.fn(async () => {}),
  shutdownHostSidecar: vi.fn(async () => {}),
  bindWorkspaceSkillRoots: vi.fn(),
  recordInsightTurn: vi.fn(),
  projectGet: vi.fn((): unknown => undefined),
  refreshAllEnabled: vi.fn(async () => {}),
  seedProductServers: vi.fn(),
  setPhase9Store: vi.fn(),
  setTaskServices: vi.fn(),
  setLoopMonitor: vi.fn(),
  setHookRunner: vi.fn(),
  loopMonitorConstructed: vi.fn(),
  loopMonitorDispose: vi.fn(),
  registerToolContributions: vi.fn(),
  listModelSchemas: vi.fn(() => []),
  packAssemblies: new Map<string, (deps: unknown) => unknown>(),
}));

vi.mock('../src/local-executor.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/local-executor.js')>();
  return {
    ...mod,
    setDefaultExecTimeoutMs: mocks.setDefaultExecTimeoutMs,
    LocalExecutor: class {
      init = mocks.executorInit;
      seedReadState = mocks.seedReadState;
    },
  };
});
vi.mock('../src/local-script-registry.js', () => ({ LocalScriptRegistry: class {} }));
vi.mock('../src/terminal-manager.js', () => ({
  TerminalManager: class {
    on = mocks.terminalOn;
    killAll = mocks.terminalKillAll;
    ensurePrimary = mocks.terminalEnsurePrimary;
  },
}));
vi.mock('../src/tool-router.js', () => ({
  ToolRouter: class {
    setPhase9Store = mocks.setPhase9Store;
    setTaskServices = mocks.setTaskServices;
    setLoopMonitor = mocks.setLoopMonitor;
    setHookRunner = mocks.setHookRunner;
    registerToolContributions = mocks.registerToolContributions;
    listModelSchemas = mocks.listModelSchemas;
  },
  WEB_TOOL_RPC_TIMEOUT_MS: 1000,
  webToolsEnabled: () => false,
}));
vi.mock('../src/mcp-server-registry.js', () => ({
  McpServerRegistry: class {
    refreshAllEnabled = mocks.refreshAllEnabled;
    seedProductServers = mocks.seedProductServers;
  },
}));
vi.mock('../src/project-registry.js', () => ({
  ProjectRegistry: class {
    get = mocks.projectGet;
  },
}));
vi.mock('../src/local-backend/router.js', () => ({
  LocalBackendRouter: class {
    resolveChatProject = vi.fn(() => null);
    resolveChatWorkspaceRoot = vi.fn(async () => '/tmp/chat-ws');
    wakeChat = vi.fn(async () => ({ started: true }));
    setAskReplay = vi.fn();
    setScheduler = vi.fn();
    triggerBackgroundCatalogSync = vi.fn(async () => {});
  },
}));
vi.mock('../src/local-backend/loop-pty-monitor.js', () => ({
  LoopPtyMonitor: class {
    dispose = mocks.loopMonitorDispose;
    constructor(...args: unknown[]) {
      mocks.loopMonitorConstructed(...args);
    }
  },
}));
vi.mock('../src/local-backend/worktree-service.js', () => ({ WorktreeService: class {} }));
vi.mock('../src/local-backend/task-service.js', () => ({ TaskService: class {} }));
vi.mock('../src/storage/driver.js', () => {
  const store = {
    getLlmSettings: mocks.getLlmSettings,
    setLlmSettings: mocks.setLlmSettings,
    failRunningTasks: mocks.failRunningTasks,
    failRunningScheduleRuns: vi.fn(async () => 0),
    listDueScheduledJobs: vi.fn(async () => []),
    getChat: mocks.getChat,
    recordUsageEvent: mocks.recordUsageEvent,
  };
  return {
    LOCAL_SCOPE: { tenantId: 'local', userId: 'local' },
    initializeStorage: vi.fn(async () => {}),
    watchStorageChanges: vi.fn(),
    closeStorage: vi.fn(async () => {}),
    getScopedStore: () => store,
    getPackDbAccess: () => ({ scope: { tenantId: 'local', userId: 'local' } }),
  };
});
vi.mock('../src/sidecar/reverse-approval.js', () => ({
  createApprovalBridge: () => ({ handler: 'approval-handler', decide: vi.fn(), pending: () => [] }),
}));
vi.mock('../src/sidecar/reverse-ask-user.js', () => ({
  createAskUserBridge: () => ({ handler: 'ask-user-handler', answer: vi.fn(), pending: () => [] }),
}));
vi.mock('../src/sidecar/boot.js', () => ({
  startHostSidecar: mocks.startHostSidecar,
  shutdownHostSidecar: mocks.shutdownHostSidecar,
}));
vi.mock('../src/host/visible-terminal-exec.js', () => ({
  createVisibleTerminalExec: () => vi.fn(async () => null),
}));
vi.mock('../src/json-store.js', () => ({ createJsonStore: () => ({}) }));
vi.mock('../src/local-backend/skill-loader.js', () => ({
  bindWorkspaceSkillRoots: mocks.bindWorkspaceSkillRoots,
  listSkillRoots: () => ['/tmp/skills-builtin'],
}));
vi.mock('../src/attachments.js', () => ({
  getChatAttachmentsDir: (chatId: string) => `/tmp/attachments/${chatId}`,
  saveAttachmentFiles: vi.fn(),
}));
vi.mock('../src/insights/record.js', () => ({ recordInsightTurn: mocks.recordInsightTurn }));
vi.mock('../src/host/pack-assembly.js', () => ({
  getPackAssemblies: () => mocks.packAssemblies,
}));

import { ensureCodeScratchDir } from '../src/code-scratch.js';
import { createHostRuntime } from '../src/host/runtime.js';

function makeOptions(overrides: Record<string, unknown> = {}) {
  return {
    broadcast: vi.fn(),
    hasWindow: () => true,
    onLog: vi.fn(),
    taskSweepReason: '宿主重启，任务中断',
    ...overrides,
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.packAssemblies.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createHostRuntime · 装配', () => {
  it('所有服务就位，任务/工作台服务挂到 toolRouter', async () => {
    const rt = await createHostRuntime(makeOptions());
    expect(rt.localExecutor).toBeDefined();
    expect(rt.toolRouter).toBeDefined();
    expect(rt.taskService).toBeDefined();
    expect(rt.localBackendRouter).toBeDefined();
    expect(rt.localBackendRouter.setAskReplay).toHaveBeenCalledOnce();
    expect(mocks.setPhase9Store).toHaveBeenCalledOnce();
    expect(mocks.setTaskServices).toHaveBeenCalledOnce();
    expect(mocks.loopMonitorConstructed).toHaveBeenCalledOnce();
    expect(mocks.setLoopMonitor).toHaveBeenCalledOnce();
    expect(mocks.bindWorkspaceSkillRoots).toHaveBeenCalledOnce();
    expect(mocks.seedProductServers).toHaveBeenCalledOnce();
  });

  it('终端事件转发到广播（data / exit / spawned）', async () => {
    const options = makeOptions();
    await createHostRuntime(options);
    const handlers = Object.fromEntries(mocks.terminalOn.mock.calls.map((c) => [c[0], c[1]]));
    const broadcast = (options as never as { broadcast: ReturnType<typeof vi.fn> }).broadcast;

    handlers.data('s1', 'chunk');
    expect(broadcast).toHaveBeenCalledWith('terminal:data', { sessionId: 's1', chunk: 'chunk' });
    handlers.exit('s1', 0, null);
    expect(broadcast).toHaveBeenCalledWith('terminal:exit', { sessionId: 's1', code: 0, signal: null });
    handlers.spawned({ id: 's2' });
    expect(broadcast).toHaveBeenCalledWith('terminal:spawned', { id: 's2' });
  });

  it('本连接的会话活动广播 chat-activity', async () => {
    const options = makeOptions();
    const rt = await createHostRuntime(options);
    const { emitChatActivity } = await import('../src/storage/chat-activity.js');
    const broadcast = (options as never as { broadcast: ReturnType<typeof vi.fn> }).broadcast;
    emitChatActivity({ chatId: 'c1', updatedAt: '2026-10-09T03:00:00.000Z' });
    expect(broadcast).toHaveBeenCalledWith('chat-activity', {
      chatId: 'c1',
      updatedAt: '2026-10-09T03:00:00.000Z',
    });
    await rt.shutdown();
  });

  it('持久化的 execTimeoutSeconds 恢复为毫秒；未配置时传 null', async () => {
    mocks.getLlmSettings.mockReturnValue({ execTimeoutSeconds: 45 });
    await createHostRuntime(makeOptions());
    expect(mocks.setDefaultExecTimeoutMs).toHaveBeenCalledWith(45_000);

    vi.clearAllMocks();
    mocks.getLlmSettings.mockReturnValue(undefined);
    await createHostRuntime(makeOptions());
    expect(mocks.setDefaultExecTimeoutMs).toHaveBeenCalledWith(null);
  });

  it('包装配：注册表里的包逐个装配，deps 带 packDb/广播/记录缝', async () => {
    const assemble = vi.fn((deps: { registerTools: unknown }) => ({ dispose: vi.fn() }));
    mocks.packAssemblies.set('demo-pack', assemble);
    const rt = await createHostRuntime(makeOptions());
    expect(assemble).toHaveBeenCalledOnce();
    expect(rt.packHandles.has('demo-pack')).toBe(true);
    const deps = assemble.mock.calls[0][0] as Record<string, unknown>;
    for (const key of ['packDb', 'listTools', 'resolveChatProject', 'broadcast', 'registerTools', 'recordUsage', 'recordInsight', 'onLog']) {
      expect(deps[key], `pack deps 缺 ${key}`).toBeDefined();
    }
  });

  it('包装配返回 null（包自行退出）不占 handle', async () => {
    mocks.packAssemblies.set('noop-pack', () => null);
    const rt = await createHostRuntime(makeOptions());
    expect(rt.packHandles.size).toBe(0);
  });
});

describe('start · 生命周期', () => {
  it('幂等：第二次调用不再清扫/重启 sidecar', async () => {
    const rt = await createHostRuntime(makeOptions());
    await rt.start();
    await rt.start();
    expect(mocks.failRunningTasks).toHaveBeenCalledOnce();
    expect(mocks.startHostSidecar).toHaveBeenCalledOnce();
  });

  it('Python sidecar 启动失败时拒绝宿主启动', async () => {
    mocks.startHostSidecar.mockRejectedValueOnce(new Error('python sidecar missing'));
    const rt = await createHostRuntime(makeOptions());
    await expect(rt.start()).rejects.toThrow('python sidecar missing');
  });

  it('启动清扫 running 任务并记录原因；有清扫结果时打日志', async () => {
    mocks.failRunningTasks.mockReturnValue(3);
    const options = makeOptions();
    const rt = await createHostRuntime(options);
    await rt.start();
    expect(mocks.failRunningTasks).toHaveBeenCalledWith('宿主重启，任务中断');
    const onLog = (options as never as { onLog: ReturnType<typeof vi.fn> }).onLog;
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining('3'));
  });

  it('sidecar 启动接线：反向通道处理器与附件目录只读根', async () => {
    const rt = await createHostRuntime(makeOptions());
    await rt.start();
    const bootDeps = mocks.startHostSidecar.mock.calls[0][0];
    expect(bootDeps.approvalHandler).toBe('approval-handler');
    expect(bootDeps.askUserHandler).toBe('ask-user-handler');
    // 附件目录 + 技能根（只读参考面）。spill 未设 env → 不出现。
    expect(await bootDeps.resolveAdditionalReadRoots('chat-1')).toEqual([
      '/tmp/attachments/chat-1',
      '/tmp/skills-builtin',
    ]);
    expect(await bootDeps.resolveAdditionalWriteRoots('chat-1')).toEqual([
      ensureCodeScratchDir(),
    ]);
  });

  it('技能根与 spill 根都进文件工具读根，且不进写根', async () => {
    process.env.STEERABLE_SPILL_DIR = '/tmp/spill-dir';
    try {
      const rt = await createHostRuntime(makeOptions());
      await rt.start();
      const bootDeps = mocks.startHostSidecar.mock.calls.at(-1)?.[0] as {
        resolveAdditionalReadRoots: (chatId: string) => Promise<string[]>;
        resolveAdditionalWriteRoots: (chatId: string) => Promise<string[]>;
      };
      const read = await bootDeps.resolveAdditionalReadRoots('chat-1');
      // 技能文档（含 spec_lock_reference.md）与 sidecar 溢出的工具输出
      // 都必须能被 local_read_file 读回，否则只能 shell cat 绕行。
      expect(read).toContain('/tmp/skills-builtin');
      expect(read).toContain('/tmp/spill-dir');
      // 技能根和 spill 只读；代码暂存目录是唯一写根。
      expect(await bootDeps.resolveAdditionalWriteRoots('chat-1')).toEqual([
        ensureCodeScratchDir(),
      ]);
    } finally {
      delete process.env.STEERABLE_SPILL_DIR;
    }
  });

  it('包声明的可写根跟着每次工具调用走，且同时成为可读根', async () => {
    const { registerPackTurnHooks, resetPackTurnHooks } = await import('../src/local-backend/pack-turn-hooks.js');
    registerPackTurnHooks('test-pack-roots', {
      execWritableRoots: () => ['/tmp/pack-root'],
    });
    try {
      const rt = await createHostRuntime(makeOptions());
      await rt.start();
      const bootDeps = mocks.startHostSidecar.mock.calls.at(-1)?.[0] as {
        resolveAdditionalReadRoots: (chatId: string) => Promise<string[]>;
        resolveAdditionalWriteRoots: (chatId: string) => Promise<string[]>;
      };
      expect(await bootDeps.resolveAdditionalWriteRoots('chat-1')).toEqual([
        '/tmp/pack-root',
        ensureCodeScratchDir(),
      ]);
      // 回归：包在项目根之外落盘的产物必须能被文件工具读回，否则模型只能退回
      // shell cat 绕行（ppt-master 的 ppt-projects 工作区就是这个症状）。
      expect(await bootDeps.resolveAdditionalReadRoots('chat-1')).toContain('/tmp/pack-root');
    } finally {
      resetPackTurnHooks();
    }
  });

  it('read_state.seed 处理器：合法 state 透传并回 seeded；畸形入参按空表处理', async () => {
    mocks.seedReadState.mockReturnValue(5);
    const rt = await createHostRuntime(makeOptions());
    await rt.start();
    const handler = mocks.startHostSidecar.mock.calls[0][0].readStateSeedHandler;

    expect(await handler({ state: { '/a': 'v1' } })).toEqual({ seeded: 5 });
    expect(mocks.seedReadState).toHaveBeenCalledWith({ '/a': 'v1' });

    mocks.seedReadState.mockClear();
    mocks.seedReadState.mockReturnValue(0);
    expect(await handler({ state: ['not', 'object'] })).toEqual({ seeded: 0 });
    expect(mocks.seedReadState).toHaveBeenCalledWith({});
    expect(await handler(undefined)).toEqual({ seeded: 0 });
  });

  it('MCP 工具列表后台刷新；终端预热在 2s 后且失败只打日志', async () => {
    vi.useFakeTimers();
    mocks.terminalEnsurePrimary.mockImplementation(() => {
      throw new Error('pty unavailable');
    });
    const options = makeOptions();
    const rt = await createHostRuntime(options);
    await rt.start();
    expect(mocks.refreshAllEnabled).toHaveBeenCalledOnce();
    expect(mocks.terminalEnsurePrimary).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_100);
    expect(mocks.terminalEnsurePrimary).toHaveBeenCalledOnce();
    const onLog = (options as never as { onLog: ReturnType<typeof vi.fn> }).onLog;
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining('pty unavailable'));
    vi.useRealTimers();
  });

  it('关停后不再预热终端', async () => {
    vi.useFakeTimers();
    try {
      const rt = await createHostRuntime(makeOptions());
      await rt.start();
      await rt.shutdown();
      vi.advanceTimersByTime(2_100);
      expect(mocks.terminalEnsurePrimary).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('shutdown', () => {
  it('杀终端、逆序停包装配、停 sidecar', async () => {
    const order: string[] = [];
    mocks.packAssemblies.set('pack-a', () => ({ dispose: () => void order.push('a') }));
    mocks.packAssemblies.set('pack-b', () => ({ dispose: () => void order.push('b') }));
    const rt = await createHostRuntime(makeOptions());
    await rt.shutdown();
    expect(mocks.terminalKillAll).toHaveBeenCalledOnce();
    expect(mocks.loopMonitorDispose).toHaveBeenCalledOnce();
    expect(order).toEqual(['b', 'a']);
    expect(mocks.shutdownHostSidecar).toHaveBeenCalledOnce();
  });
});
