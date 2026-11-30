import { describe, expect, it } from 'vitest';
import type { ExecutedAction } from './ExecutedActionsCard';
import {
  appendDelta,
  compactProcessBlocks,
  countProcessTools,
  fallbackTimeline,
  parseTurnBlocks,
  processHasReasoning,
  sealLastBlock,
  splitTurnProcess,
  syncTools,
  timelineContentSignature,
} from './turn-timeline';

const tool = (name: string, result?: unknown): ExecutedAction => ({
  tool: name,
  arguments: { path: `/${name}` },
  ...(result === undefined ? {} : { result }),
});

// 过程面板靠这份指纹决定要不要把视口重新钉到底部——任何会让屏上长高的
// 变化都必须改变它，否则跟随会失灵。
describe('timelineContentSignature', () => {
  it('工具结果落回时指纹变化（条数没变但行会长高）', () => {
    const before = timelineContentSignature([{ type: 'tools', actions: [tool('ls')] }]);
    const after = timelineContentSignature([
      { type: 'tools', actions: [tool('ls', { success: true })] },
    ]);
    expect(after).not.toBe(before);
  });

  it('文本增长与新块都改变指纹，内容不变则稳定', () => {
    const base = timelineContentSignature([{ type: 'text', content: '排好了' }]);
    expect(timelineContentSignature([{ type: 'text', content: '排好了。' }])).not.toBe(base);
    expect(
      timelineContentSignature([
        { type: 'text', content: '排好了' },
        { type: 'tools', actions: [tool('ls')] },
      ]),
    ).not.toBe(base);
    expect(timelineContentSignature([{ type: 'text', content: '排好了' }])).toBe(base);
  });
});

describe('turn-timeline', () => {
  it('merges consecutive deltas of the same kind and splits on kind change', () => {
    let blocks = appendDelta([], 'reasoning', '想');
    blocks = appendDelta(blocks, 'reasoning', '一下');
    blocks = appendDelta(blocks, 'text', '先读文件');
    blocks = appendDelta(blocks, 'text', '。');
    expect(blocks[0]).toMatchObject({ type: 'reasoning', content: '想一下' });
    expect(blocks[1]).toEqual({ type: 'text', content: '先读文件。' });
    expect(typeof (blocks[0] as { durationMs?: number }).durationMs).toBe('number');
  });

  it('places tools after the text that preceded them, then more text', () => {
    let blocks = appendDelta([], 'text', '开始');
    blocks = syncTools(blocks, [tool('read')]);
    blocks = appendDelta(blocks, 'text', '接着写');
    blocks = syncTools(blocks, [tool('read'), tool('write')]);
    expect(blocks.map((b) => b.type)).toEqual(['text', 'tools', 'text', 'tools']);
    expect(blocks[1]).toEqual({ type: 'tools', actions: [tool('read')] });
    expect(blocks[3]).toEqual({ type: 'tools', actions: [tool('write')] });
  });

  it('groups consecutive tools and updates in-place results', () => {
    const running = tool('read');
    const done = tool('read', { success: true });
    let blocks = syncTools([], [running]);
    blocks = syncTools(blocks, [done]);
    blocks = syncTools(blocks, [done, tool('write')]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({ type: 'tools', actions: [done, tool('write')] });
  });

  it('ignores empty deltas', () => {
    expect(appendDelta([], 'text', '')).toEqual([]);
  });

  it('starts a new reasoning block after sealLastBlock so rounds stay separate', () => {
    let blocks = appendDelta([], 'reasoning', '第一轮');
    blocks = sealLastBlock(blocks);
    blocks = appendDelta(blocks, 'reasoning', '第二轮');
    expect(blocks[0]).toMatchObject({
      type: 'reasoning',
      content: '第一轮',
      sealed: true,
    });
    expect(typeof (blocks[0] as { durationMs?: number }).durationMs).toBe('number');
    expect(blocks[1]).toMatchObject({ type: 'reasoning', content: '第二轮' });
  });

  it('is a no-op when the last block is already tools or sealed', () => {
    const tools = sealLastBlock([{ type: 'tools', actions: [tool('read')] }]);
    expect(tools).toEqual([{ type: 'tools', actions: [tool('read')] }]);
    const once = sealLastBlock([{ type: 'reasoning', content: '想', sealed: true }]);
    expect(once).toMatchObject([{ type: 'reasoning', content: '想', sealed: true }]);
  });

  it('falls back to tools-then-text for history without a timeline', () => {
    expect(fallbackTimeline('答', [tool('read', { success: true })])).toEqual([
      { type: 'tools', actions: [tool('read', { success: true })] },
      { type: 'text', content: '答' },
    ]);
    expect(fallbackTimeline('', undefined)).toEqual([]);
  });

  it('splits trailing summary text from the think→act process', () => {
    const blocks = [
      { type: 'reasoning' as const, content: '想' },
      { type: 'tools' as const, actions: [tool('read')] },
      { type: 'text' as const, content: '中间说明' },
      { type: 'tools' as const, actions: [tool('write')] },
      { type: 'text' as const, content: '总结' },
    ];
    expect(splitTurnProcess(blocks)).toEqual({
      process: blocks.slice(0, 4),
      answer: [blocks[4]],
    });
    expect(splitTurnProcess([{ type: 'text', content: '只回答' }])).toEqual({
      process: [],
      answer: [{ type: 'text', content: '只回答' }],
    });
    expect(splitTurnProcess([{ type: 'tools', actions: [tool('read')] }])).toEqual({
      process: [{ type: 'tools', actions: [tool('read')] }],
      answer: [],
    });
    expect(countProcessTools(blocks.slice(0, 4))).toBe(2);
    expect(processHasReasoning(blocks.slice(0, 4))).toBe(true);
  });

  it('keeps every text block in the process until the turn is finalized', () => {
    const blocks = [
      { type: 'reasoning' as const, content: '想' },
      { type: 'text' as const, content: '我先搜' },
      { type: 'reasoning' as const, content: '再写' },
    ];
    expect(splitTurnProcess(blocks, { finalize: false })).toEqual({
      process: blocks,
      answer: [],
    });
  });

  it('promotes final text when followed only by terminal housekeeping tools', () => {
    const doneTodo: ExecutedAction = {
      tool: 'todo_write',
      arguments: {
        todos: [
          { id: '1', content: '生成脚本', status: 'completed' },
          { id: '2', content: '交付文件', status: 'completed' },
        ],
      },
      result: { success: true },
    };
    const blocks = [
      { type: 'reasoning' as const, content: '想' },
      { type: 'tools' as const, actions: [tool('local_exec_shell', { success: true })] },
      { type: 'text' as const, content: 'PPT 做好了，共 11 页。' },
      { type: 'tools' as const, actions: [doneTodo] },
    ];
    expect(
      splitTurnProcess(blocks, {
        finalize: true,
        isTrailingHousekeepingTool: (action) => action.tool === 'todo_write',
      }),
    ).toEqual({
      process: [blocks[0], blocks[1], blocks[3]],
      answer: [blocks[2]],
    });
  });

  it('parses persisted timeline JSON and rejects unknown kinds', () => {
    const parsed = parseTurnBlocks([
      { type: 'reasoning', content: 'hmm', durationMs: 8000, sealed: true },
      { type: 'tools', actions: [tool('read')] },
      { type: 'text', content: 'ok' },
    ]);
    expect(parsed).toHaveLength(3);
    expect(parsed?.[0]).toEqual({
      type: 'reasoning',
      content: 'hmm',
      sealed: true,
      durationMs: 8000,
    });
    expect(parseTurnBlocks([{ type: 'image' }])).toBeNull();
    expect(parseTurnBlocks([])).toBeNull();
  });

  it('filters reasoning and merges adjacent tool groups when hideThinking is enabled', () => {
    const process = [
      { type: 'reasoning' as const, content: '想1' },
      { type: 'text' as const, content: '先查一下。' },
      { type: 'tools' as const, actions: [tool('web_fetch')] },
      { type: 'reasoning' as const, content: '想2' },
      { type: 'tools' as const, actions: [tool('browser_navigate'), tool('browser_read')] },
      { type: 'text' as const, content: '换个方法。' },
      { type: 'tools' as const, actions: [tool('local_exec_shell')] },
    ];
    expect(compactProcessBlocks(process, { hideThinking: false })).toEqual(process);
    expect(compactProcessBlocks(process, { hideThinking: true })).toEqual([
      { type: 'text', content: '先查一下。' },
      {
        type: 'tools',
        actions: [tool('web_fetch'), tool('browser_navigate'), tool('browser_read')],
      },
      { type: 'text', content: '换个方法。' },
      { type: 'tools', actions: [tool('local_exec_shell')] },
    ]);
  });
});
