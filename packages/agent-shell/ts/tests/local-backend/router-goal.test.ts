import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  h,
  makeBroadcast,
  makeEmitCapture,
  makeSupervisor,
  makeToolRouter,
  resetRouterTestkit,
} from './router-testkit.js';
import { GoalStore } from '../../src/goal-store.js';
import { LocalBackendRouter } from '../../src/local-backend/router.js';
import type { ToolRouter } from '../../src/tool-router.js';

const dirs: string[] = [];

function setup(toolOverrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'steerable-router-goal-'));
  dirs.push(dir);
  const goals = new GoalStore(path.join(dir, 'goals.json'));
  const events = makeBroadcast();
  const toolRouter = makeToolRouter({
    goals: () => goals,
    ...toolOverrides,
  }) as unknown as ToolRouter;
  const router = new LocalBackendRouter(toolRouter, {
    store: h.store,
    broadcast: events.broadcast,
  });
  return { goals, events, router };
}

beforeEach(() => {
  resetRouterTestkit();
  h.supervisor = makeSupervisor();
  h.streamImpl = async () => ({ status: 'completed' });
});

describe('monitored loop routes', () => {
  it('lists and stops only loops from this chat', async () => {
    const loop = {
      id: 'loop-1',
      chatId: 'chat-1',
      terminalSessionId: 'terminal-1',
      prompt: 'check',
      intervalSeconds: 5,
    };
    const stop = vi.fn(() => true);
    const { router } = setup({
      listMonitoredLoops: (chatId: string) => chatId === 'chat-1' ? [loop] : [],
      stopMonitoredLoop: (chatId: string, id: string) => chatId === 'chat-1' && id === loop.id && stop(),
    });
    const chat = await h.store.createChat('Loop routes', 'agent-a', null);
    expect(await router.handle({
      method: 'GET',
      path: `/api/v2/chats/${chat.id}/loops`,
    })).toEqual({ status: 200, data: { loops: [loop] } });
    expect(await router.handle({
      method: 'DELETE',
      path: `/api/v2/chats/${chat.id}/loops/${loop.id}`,
    })).toEqual({ status: 200, data: { success: true } });
    expect(stop).toHaveBeenCalledOnce();
  });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('goal routes', () => {
  it('sets, reads, edits, pauses, resumes, completes, and clears as the user', async () => {
    const { events, router } = setup();
    const chat = await h.store.createChat('Goal route', 'agent-a', null);

    expect(await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'set', objective: 'Ship it' },
    })).toMatchObject({ status: 200, data: { goal: { objective: 'Ship it', phase: 'active' } } });
    await vi.waitFor(() => {
      expect(events.calls.some((call) => call.event === 'chat-turn-finished')).toBe(true);
    });

    expect(await router.handle({
      method: 'GET',
      path: `/api/v2/chats/${chat.id}/goal`,
    })).toMatchObject({ status: 200, data: { goal: { objective: 'Ship it' } } });

    expect(await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'edit', objective: 'Ship and verify it' },
    })).toMatchObject({ status: 200, data: { goal: { objective: 'Ship and verify it' } } });

    expect((await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'pause' },
    })).status).toBe(200);
    const finishedBeforeResume =
      events.calls.filter((call) => call.event === 'chat-turn-finished').length;
    expect((await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'resume' },
    })).status).toBe(200);
    await vi.waitFor(() => {
      expect(events.calls.filter((call) => call.event === 'chat-turn-finished').length)
        .toBeGreaterThan(finishedBeforeResume);
    });
    for (const action of ['complete', 'clear']) {
      expect((await router.handle({
        method: 'POST',
        path: `/api/v2/chats/${chat.id}/goal`,
        body: { action },
      })).status).toBe(200);
    }
    expect(await router.handle({
      method: 'GET',
      path: `/api/v2/chats/${chat.id}/goal`,
    })).toEqual({ status: 200, data: { goal: null } });
  });

  it('broadcasts every goal change', async () => {
    const { events, router } = setup();
    const chat = await h.store.createChat('Goal events', 'agent-a', null);
    await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'set', objective: 'Observe it' },
    });
    await vi.waitFor(() => {
      expect(events.calls.some((call) => call.event === 'chat-turn-finished')).toBe(true);
    });
    await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'pause' },
    });
    expect(events.calls.filter((call) => call.event === 'goal-changed').length).toBeGreaterThanOrEqual(2);
  });

  it('wakes the chat after the user sets or resumes a goal', async () => {
    const { events, router } = setup();
    const chat = await h.store.createChat('Goal wake', 'agent-a', null);
    await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'set', objective: 'Wake now' },
    });
    await vi.waitFor(() => {
      expect(events.calls.some((call) => call.event === 'chat-turn-finished')).toBe(true);
    });

    await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'pause' },
    });
    const beforeResume = events.calls.filter((call) => call.event === 'chat-turn-finished').length;
    await router.handle({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/goal`,
      body: { action: 'resume' },
    });
    await vi.waitFor(() => {
      expect(events.calls.filter((call) => call.event === 'chat-turn-finished').length)
        .toBeGreaterThan(beforeResume);
    });
  });
});

describe('goal continuation', () => {
  it('starts internal turns until the model completes the goal', async () => {
    const { events, goals, router } = setup();
    const chat = await h.store.createChat('Goal continuation', 'agent-a', null);
    const created = await goals.create(chat.id, 'Finish both passes');
    let passes = 0;
    const systemPrompts: string[] = [];
    const worldStates: Array<Record<string, unknown> | undefined> = [];
    h.streamImpl = async (options) => {
      passes += 1;
      systemPrompts.push(options.systemPrompt);
      worldStates.push(options.worldState as Record<string, unknown> | undefined);
      options.onText?.(`pass-${passes}`);
      if (passes === 2) {
        const current = (await goals.get(chat.id)).goal!;
        await goals.update({
          chatId: chat.id,
          id: current.id,
          revision: current.revision,
          action: 'complete',
          actor: 'model',
        });
      }
      return { status: 'completed' };
    };

    const capture = makeEmitCapture();
    expect((await router.handleStream({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/send`,
      body: { message: 'start' },
    }, capture.emit)).status).toBe(200);

    expect(passes).toBe(2);
    // R2 KV-cache stability: activeGoal rides in dynamic worldState, not static systemPrompt.
    expect(systemPrompts[0]).not.toContain('<active_goal>');
    expect(worldStates[0]).toMatchObject({
      input: {
        extra: {
          activeGoal: {
            objective: 'Finish both passes',
          },
        },
      },
    });
    expect((await goals.get(chat.id)).goal).toMatchObject({ phase: 'complete', turns: 2 });
    expect(events.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'chat-turn-started' }),
      expect.objectContaining({ event: 'chat-turn-finished' }),
    ]));
    const messages = await h.store.listMessages(chat.id, 20);
    const internal = messages.find((message) =>
      message.role === 'user' && message.content.includes('<objective>'));
    expect(JSON.parse(internal?.messageMetadata ?? '{}')).toMatchObject({
      internal: true,
      trigger: 'goal',
      sourceId: created.goal?.id,
    });
  });

  it.each([
    { status: 'cancelled', text: 'some progress' },
    { status: 'failed', text: 'some progress' },
    { status: 'completed', text: '' },
  ])('does not continue after $status with text "$text"', async ({ status, text }) => {
    const { goals, router } = setup();
    const chat = await h.store.createChat('Goal stop', 'agent-a', null);
    await goals.create(chat.id, 'Do not spin');
    let passes = 0;
    h.streamImpl = async (options) => {
      passes += 1;
      if (text) options.onText?.(text);
      return { status };
    };
    const capture = makeEmitCapture();
    await router.handleStream({
      method: 'POST',
      path: `/api/v2/chats/${chat.id}/send`,
      body: { message: 'start' },
    }, capture.emit);
    expect(passes).toBe(1);
  });

  it('keeps systemPrompt SHA-256 invariant across goal mutations and history pollution (T-UNIT-R2-03)', async () => {
    const { goals, router } = setup();
    const chat = await h.store.createChat('KV cache stability', 'agent-a', null);
    const captured: Array<{ prompt: string; worldState: Record<string, unknown> | undefined }> = [];
    h.streamImpl = async (options) => {
      captured.push({
        prompt: options.systemPrompt,
        worldState: options.worldState as Record<string, unknown> | undefined,
      });
      // Empty text stops goal continuation after a single pass so each sendOne records one turn.
      return { status: 'completed' };
    };

    const sendOne = async (message: string) => {
      const capture = makeEmitCapture();
      const res = await router.handleStream(
        { method: 'POST', path: `/api/v2/chats/${chat.id}/send`, body: { message } },
        capture.emit,
      );
      expect(res.status).toBe(200);
    };

    // 1. No active goal
    await sendOne('turn 1');

    // 2. Active Goal A
    const goalA = (await goals.create(chat.id, 'Objective Alpha')).goal!;
    await sendOne('turn 2');

    // 3. Updated Goal B (complete A, start B)
    await goals.update({ chatId: chat.id, id: goalA.id, revision: goalA.revision, action: 'complete', actor: 'model' });
    await goals.create(chat.id, 'Objective Beta');
    await sendOne('turn 3');

    // 4. Polluted assistant history (simulated tool call / deferred prose)
    await h.store.addMessage(chat.id, 'assistant', '🔧 `local_exec_shell`\n正在执行命令...');
    await sendOne('turn 4');

    expect(captured).toHaveLength(4);
    const hashes = captured.map((entry) =>
      createHash('sha256').update(entry.prompt).digest('hex'),
    );
    expect(new Set(hashes).size).toBe(1);

    // Dynamic context rides in worldState.extra without mutating static systemPrompt.
    const extraOf = (idx: number) =>
      ((captured[idx].worldState as { input?: { extra?: Record<string, unknown> } })?.input?.extra ?? {});
    expect(extraOf(0).activeGoal).toBeUndefined();
    expect(extraOf(1).activeGoal).toMatchObject({ objective: 'Objective Alpha' });
    expect(extraOf(2).activeGoal).toMatchObject({ objective: 'Objective Beta' });
    expect(extraOf(3).historyWarning).toBeTypeOf('string');
  });

  it('does not repeat 30 tool name bullets in systemPrompt and keeps Plan mode read-only (T-UNIT-R2-02)', async () => {
    const thirtyTools = Array.from({ length: 30 }, (_, i) => ({
      name: `custom_tool_${i + 1}`,
      description: `Tool ${i + 1}`,
      inputSchema: { type: 'object' },
    }));
    const { router } = setup({
      getToolDefinitions: () => thirtyTools,
    });
    const agentChat = await h.store.createChat('No tool bullet list', 'agent-a', null);
    let agentPrompt = '';
    h.streamImpl = async (options) => {
      agentPrompt = options.systemPrompt;
      options.onText?.('ok');
      return { status: 'completed' };
    };
    const capture = makeEmitCapture();
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${agentChat.id}/send`, body: { message: 'hi' } },
      capture.emit,
    );
    expect(agentPrompt).not.toContain('## 本轮可用工具（必须真实调用）');
    expect(agentPrompt).not.toContain('## 禁止 deferred-execution（说了就要做）');
    expect(agentPrompt).not.toContain('## 数据保真（零容忍：不撒谎、不用缓存数据）');
    for (let i = 1; i <= 30; i += 1) {
      expect(agentPrompt).not.toContain(`- \`custom_tool_${i}\``);
    }

    // Plan mode retains explicit read-only constraints and excludes exec skills.
    const planChat = await h.store.createChat('Plan mode check', 'agent-a', null);
    let planPrompt = '';
    let planSkillExclude: string[] = [];
    h.streamImpl = async (options) => {
      planPrompt = options.systemPrompt;
      planSkillExclude = (options.skills?.exclude as string[] | undefined) ?? [];
      options.onText?.('plan ready');
      return { status: 'completed' };
    };
    const planCapture = makeEmitCapture();
    await router.handleStream(
      { method: 'POST', path: `/api/v2/chats/${planChat.id}/send`, body: { message: 'draft a plan', mode: 'plan' } },
      planCapture.emit,
    );
    expect(planPrompt).toContain('## 本轮模式约束（仅只读调研）');
    expect(planSkillExclude).toEqual(expect.arrayContaining(['local-exec', 'proactive-coding']));
  });
});
