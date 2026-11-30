import { describe, expect, it } from 'vitest';
import {
  expandRunCodeActions,
  type ExecutedActionLike,
  summarizeRunCodeAction,
  summarizeWebAction,
  parseDelegateSubagent,
  summarizeDelegateSubagent,
  delegateSubagentDisplayName,
  parseTaskRun,
  parseTaskToolOutput,
  parseToolEnvelope,
  humanizeDelegateError,
  summarizeTaskAction,
  taskToolLabel,
  collectTurnParticipants,
  extractMentionedAgentIds,
  inspectableTaskFromAction,
  inspectTaskTitle,
  extractWebActionSummary,
  parseTerminalExecution,
  resolveActionCard,
  shouldShowSandboxBadge,
  shouldShowTurnAgentBadges,
  shouldShowInlineSandboxPill,
  deriveActionStatusInfo,
  parseImageAction,
  parseWebSearchAction,
  parseWebFetchAction,
  parseTodoWriteAction,
  askInlineSummary,
  parseMemoryAction,
  filterRedundantPresentFiles,
  mergeConsecutiveReadRows,
  segmentTimelineToolRows,
} from './executed-actions-model';

// W5-2 工具卡中文摘要的纯映射层测试：web_search 出查询词与结果计数，
// web_fetch 出短 URL、HTTP 状态、体量与截断标记；失败时只出意图头，
// 不编造结果字段。

describe('summarizeWebAction / web_search', () => {
  it('成功时出查询词与结果计数', () => {
    const summary = summarizeWebAction(
      'web_search',
      { query: 'KV cache 量化' },
      { success: true, data: { result_count: 8, query: 'KV cache 量化', results: [] } },
    );
    expect(summary).toBe('Search "KV cache 量化" → 8 results');
  });

  it('长查询词截断到 40 字符', () => {
    const summary = summarizeWebAction(
      'web_search',
      { query: 'a'.repeat(60) },
      { success: true, data: { result_count: 1 } },
    );
    expect(summary).toBe(`Search "${'a'.repeat(37)}…" → 1 results`);
  });

  it('失败时只出意图头，不编造计数', () => {
    const summary = summarizeWebAction(
      'web_search',
      { query: 'x' },
      { success: false, error: 'web search timed out: ReadTimeout' },
    );
    expect(summary).toBe('Search "x"');
  });

  it('data 缺失（被截断吃掉）时退化为意图头', () => {
    expect(summarizeWebAction('web_search', { query: 'x' }, { success: true })).toBe(
      'Search "x"',
    );
  });
});

describe('summarizeWebAction / web_fetch', () => {
  it('成功时出短 URL、状态码与体量', () => {
    const summary = summarizeWebAction(
      'web_fetch',
      { url: 'https://example.com/docs/spec.html' },
      {
        success: true,
        data: {
          url: 'https://example.com/docs/spec.html',
          status: 200,
          bytes: 12_288,
          truncated: false,
        },
      },
    );
    expect(summary).toBe('Fetch example.com/docs/spec.html → 200 · 12.0 KB');
  });

  it('截断的抓取带"已截断"标记', () => {
    const summary = summarizeWebAction(
      'web_fetch',
      { url: 'https://example.com/big' },
      { success: true, data: { status: 200, bytes: 1_000_000, truncated: true } },
    );
    expect(summary).toBe('Fetch example.com/big → 200 · 976.6 KB · truncated');
  });

  it('失败时只出意图头（SSRF 拒绝 / 超时 / 跨域重定向）', () => {
    const summary = summarizeWebAction(
      'web_fetch',
      { url: 'http://169.254.169.254/latest' },
      { success: false, error: 'refusing to fetch a non-public address' },
    );
    expect(summary).toBe('Fetch 169.254.169.254/latest');
  });

  it('无法解析的 URL 原样截断展示', () => {
    const summary = summarizeWebAction(
      'web_fetch',
      { url: 'not a url at all' },
      { success: false, error: 'unsupported scheme' },
    );
    expect(summary).toBe('Fetch not a url at all');
  });
});

describe('summarizeWebAction / 其他工具', () => {
  it('非 web 工具返回 null（调用方回落通用摘要）', () => {
    expect(
      summarizeWebAction('local_exec_shell', { command: 'ls' }, { success: true }),
    ).toBeNull();
  });
});

describe('summarizeRunCodeAction / expandRunCodeActions', () => {
  it('摘要写出描述和内层工具数，而不是整段 code', () => {
    const summary = summarizeRunCodeAction(
      'run_code',
      { code: 'return tools.call("stub_a")', description: 'two stubs' },
      {
        success: true,
        data: {
          calls: [
            { tool: 'stub_a', arguments: {}, result: { success: true } },
            { tool: 'stub_b', arguments: {}, result: { success: true } },
          ],
        },
      },
    );
    expect(summary).toBe('Program "two stubs" · 2 inner tools');
  });

  it('展开为程序行 + 内层工具行', () => {
    const rows = expandRunCodeActions([
      {
        tool: 'run_code',
        arguments: { description: 'two stubs' },
        result: {
          success: true,
          data: {
            calls: [{ tool: 'stub_a', arguments: { x: 1 }, result: { success: true } }],
          },
        },
      },
    ]);
    expect(rows.map((r) => r.tool)).toEqual(['run_code', 'stub_a']);
  });

  it('内层工具行不带外层程序的本会话允许', () => {
    const rows = expandRunCodeActions([
      {
        tool: 'run_code',
        approval: { kind: 'allow_for_session', cached: true },
        result: {
          success: true,
          data: {
            calls: [{ tool: 'browser_click', arguments: {}, result: { success: true } }],
          },
        },
      },
    ]);
    expect(rows[0]?.approval).toEqual({ kind: 'allow_for_session', cached: true });
    expect(rows[1]?.tool).toBe('browser_click');
    expect(rows[1]?.approval).toBeUndefined();
  });

  it('内层工具行用自己结果里的本会话允许', () => {
    const rows = expandRunCodeActions([
      {
        tool: 'run_code',
        approval: { kind: 'allow_for_session', cached: true },
        result: {
          success: true,
          data: {
            calls: [
              {
                tool: 'browser_click',
                arguments: {},
                result: {
                  success: true,
                  data: {
                    _approval: { kind: 'allow_for_session', category: 'browser', cached: true },
                  },
                },
              },
            ],
          },
        },
      },
    ]);
    expect(rows[1]?.approval).toEqual({ kind: 'allow_for_session', cached: true });
  });

  it('内层工具行保留自己结果里的自动放行', () => {
    const rows = expandRunCodeActions([
      {
        tool: 'run_code',
        approval: { kind: 'allow_for_session', cached: true },
        result: {
          success: true,
          data: {
            calls: [
              {
                tool: 'shell',
                arguments: {},
                result: {
                  success: true,
                  data: { _approval: { kind: 'allow_once', auto: true } },
                },
              },
            ],
          },
        },
      },
    ]);
    expect(rows[0]?.approval).toEqual({ kind: 'allow_for_session', cached: true });
    expect(rows[1]?.approval).toEqual({ kind: 'allow_once', auto: true });
  });

  it('结果是预览 JSON 字符串时仍展开内层并读出本会话允许', () => {
    const preview = JSON.stringify({
      success: true,
      data: {
        calls: [
          {
            tool: 'browser_click',
            arguments: {},
            result: {
              success: true,
              data: {
                _approval: { kind: 'allow_for_session', cached: true },
              },
            },
          },
        ],
      },
    });
    const rows = expandRunCodeActions<ExecutedActionLike>([
      { tool: 'run_code', arguments: { description: 'click' }, result: preview },
    ]);
    expect(rows.map((row) => row.tool)).toEqual(['run_code', 'browser_click']);
    expect(rows[1]?.approval).toEqual({ kind: 'allow_for_session', cached: true });
    expect(summarizeRunCodeAction('run_code', { description: 'click' }, preview)).toBe(
      'Program "click" · 1 inner tools',
    );
  });

  it('历史里的 data 对象把本会话允许留在内层工具上', () => {
    const rows = expandRunCodeActions<ExecutedActionLike>([
      {
        tool: 'run_code',
        result: {
          calls: [
            {
              tool: 'browser_scroll',
              arguments: {},
              result: { _approval: { kind: 'allow_for_session', cached: true } },
            },
          ],
        },
      },
    ]);
    expect(rows[1]?.approval).toEqual({ kind: 'allow_for_session', cached: true });
  });

  it('内层工具行不沿用程序的 id 和标题', () => {
    const rows = expandRunCodeActions([
      {
        id: 'program-1',
        tool: 'run_code',
        view: { title: 'two stubs', declared: true },
        result: {
          success: true,
          data: {
            calls: [{ tool: 'stub_a', arguments: {}, result: { success: true } }],
          },
        },
      },
    ]);
    expect(rows[0]?.id).toBe('program-1');
    expect(rows[0]?.view?.title).toBe('two stubs');
    expect(rows[1]?.id).toBeUndefined();
    expect(rows[1]?.view).toBeUndefined();
    expect(rows[1]?.tool).toBe('stub_a');
  });
});

describe('delegate_subagent 摘要', () => {
  const agents = [
    { id: 'a1', slug: 'researcher', name: '调研员', color: '#2563eb' },
    { id: 'a2', slug: 'script-engineer', name: '脚本工程师', color: '#16a34a' },
  ];

  it('抽出画像名和任务正文', () => {
    expect(
      parseDelegateSubagent({
        subagent_type: 'researcher',
        task: '调研 PDF 方案',
      }),
    ).toEqual({ profile: 'researcher', task: '调研 PDF 方案' });
  });

  it('显示名优先用会话智能体，再退回内置画像中文名', () => {
    expect(delegateSubagentDisplayName('researcher', agents)).toBe('调研员');
    expect(delegateSubagentDisplayName('explore', agents)).toBe('Explore');
    expect(delegateSubagentDisplayName(null, agents)).toBe('Subagent');
  });

  it('自建智能体的派生画像名也出中文名，不甩 agent-<id>', () => {
    const scheduler = {
      id: '85dd2139-4cbe-4997-9250-9ed4ff87a464',
      slug: null,
      name: '日程规划',
      color: '#f59e0b',
    };
    expect(
      delegateSubagentDisplayName('agent-85dd21394cbe4997', [scheduler]),
    ).toBe('日程规划');
  });

  it('本回合顶栏：父代理在前，委派去重后跟上', () => {
    expect(
      collectTurnParticipants(
        { id: 'parent', name: '电脑操作员', color: '#111111' },
        {
          agents,
          children: [{ profile: 'researcher' }, { profile: 'researcher' }],
          actions: [
            { tool: 'delegate_subagent', arguments: { subagent_type: 'script-engineer' } },
            { tool: 'delegate_subagent', arguments: { subagent_type: 'explore' } },
          ],
        },
      ),
    ).toEqual([
      { key: 'parent', name: '电脑操作员', color: '#111111' },
      { key: 'a1', name: '调研员', color: '#2563eb' },
      { key: 'a2', name: '脚本工程师', color: '#16a34a' },
      { key: 'explore', name: 'Explore', color: '#0ea5e9' },
    ]);
  });

  it('有 @提及时顶栏用点名的人，不用内置 explore 画像', () => {
    const planner = { id: 'p1', slug: 'planner', name: '日程规划', color: '#f59e0b' };
    const assistant = { id: 'h1', slug: 'helper', name: '智能助手', color: '#8b5cf6' };
    const parent = { id: 'op', slug: 'operator', name: '电脑操作员', color: '#111111' };
    const roster = [...agents, planner, assistant, parent];
    expect(
      extractMentionedAgentIds(
        {
          content: '@电脑操作员 @智能助手 @日程规划 你们随便做点啥',
        },
        roster,
      ),
    ).toEqual(['op', 'h1', 'p1']);
    expect(
      collectTurnParticipants(parent, {
        agents: roster,
        children: [{ profile: 'explore' }],
        actions: [{ tool: 'delegate_subagent', arguments: { subagent_type: 'explore' } }],
        mentionedAgentIds: ['op', 'h1', 'p1'],
      }),
    ).toEqual([
      { key: 'op', name: '电脑操作员', color: '#111111' },
      { key: 'h1', name: '智能助手', color: '#8b5cf6' },
      { key: 'p1', name: '日程规划', color: '#f59e0b' },
    ]);
  });

  it('任务正文超过 60 字截断', () => {
    const task = '测'.repeat(80);
    expect(summarizeDelegateSubagent({ subagent_type: 'coder', task })).toBe(
      `${'测'.repeat(57)}…`,
    );
  });
});

describe('task_run 摘要', () => {
  it('抽出任务正文、隔离和工作区名', () => {
    expect(
      parseTaskRun({
        task: '写一份今晚日程',
        worktree: true,
        worktreeName: 'agenda',
        dependsOn: ['1117d5bf-de01-4b44-81ef-a42b75ffaa0f'],
      }),
    ).toEqual({
      task: '写一份今晚日程',
      worktree: true,
      worktreeName: 'agenda',
      dependsOn: ['1117d5bf-de01-4b44-81ef-a42b75ffaa0f'],
    });
  });

  it('行头标题区分普通后台与隔离', () => {
    expect(taskToolLabel('task_run', { task: 'x' })).toBe('Background task');
    expect(taskToolLabel('task_run', { task: 'x', worktree: true })).toBe('Background task · Isolated');
    expect(taskToolLabel('task_status', {})).toBe('Check tasks');
    expect(taskToolLabel('task_result', {})).toBe('Collect result');
    expect(taskToolLabel('task_send', {})).toBe('Relay to task');
  });

  it('摘要用任务正文；blocked 时带等待依赖', () => {
    expect(summarizeTaskAction('task_run', { task: '写一份今晚日程' })).toBe('写一份今晚日程');
    expect(
      summarizeTaskAction(
        'task_run',
        { task: '写一份今晚日程' },
        { success: true, taskId: 'abc', status: 'blocked' },
      ),
    ).toBe('写一份今晚日程 · Waiting on dependencies');
  });
});

describe('工具结果信封', () => {
  it('拆开 CoreLoop {success, data} 并把 JSON 字符串当对象', () => {
    expect(
      parseToolEnvelope({
        success: false,
        error: 'sub-agent ended with status: budget_exhausted',
        message: '先看目录',
      }),
    ).toMatchObject({
      success: false,
      error: 'sub-agent ended with status: budget_exhausted',
      message: '先看目录',
    });
    expect(
      parseToolEnvelope(
        '{"success": true, "data": {"taskId": "abc", "status": "running"}}',
      ),
    ).toMatchObject({
      success: true,
      fields: { taskId: 'abc', status: 'running' },
    });
  });

  it('委派失败句收成中文', () => {
    expect(
      humanizeDelegateError('sub-agent ended with status: budget_exhausted'),
    ).toBe('Subagent ended due to budget exhausted');
  });

  it('task_status 嵌套 data.task 抽出编号和正文', () => {
    const parsed = parseTaskToolOutput({
      success: true,
      data: {
        task: {
          taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f',
          status: 'running',
          task: '你是"日程规划"角色',
        },
      },
    });
    expect(parsed.items).toEqual([
      {
        taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f',
        status: 'running',
        task: '你是"日程规划"角色',
        answer: null,
        error: null,
        worktreeLabel: null,
        hint: null,
      },
    ]);
  });
});

describe('inspectableTaskFromAction', () => {
  it('task_run 结果抽出编号和任务正文', () => {
    expect(
      inspectableTaskFromAction(
        'task_run',
        { task: '写一份今晚日程' },
        { success: true, taskId: '1117d5bf-de01-4b44-81ef-a42b75ffaa0f', status: 'running' },
      ),
    ).toEqual({
      id: '1117d5bf-de01-4b44-81ef-a42b75ffaa0f',
      title: '写一份今晚日程',
    });
  });

  it('task_status 用参数或嵌套结果里的编号', () => {
    expect(
      inspectableTaskFromAction(
        'task_status',
        { taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f' },
        {
          success: true,
          data: {
            task: {
              taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f',
              status: 'running',
              task: '你是"日程规划"角色',
            },
          },
        },
      ),
    ).toEqual({
      id: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f',
      title: '你是"日程规划"角色',
    });
  });

  it('没有编号或非任务工具不跳转', () => {
    expect(inspectableTaskFromAction('task_run', { task: '还没回来' })).toBeNull();
    expect(
      inspectableTaskFromAction('delegate_subagent', {}, { taskId: 'x' }),
    ).toBeNull();
  });

  it('终态卡标题优先 title 再 task', () => {
    expect(inspectTaskTitle({ id: 'a', chatId: 'c', title: '过程' })).toBe('过程');
    expect(inspectTaskTitle({ id: 'a', chatId: 'c', task: '写日程' })).toBe('写日程');
    expect(inspectTaskTitle({ id: 'a', chatId: 'c' })).toBe('Background task');
  });
});

describe('resolveActionCard / extractWebActionSummary / shouldShowSandboxBadge / parseTerminalExecution', () => {
  it('resolves known built-in card families without guessing unknown prefixes', () => {
    expect(resolveActionCard({ tool: 'local_exec_shell' })).toBe('terminal');
    expect(resolveActionCard({ tool: 'local_read_file' })).toBe('read');
    expect(resolveActionCard({ tool: 'local_edit_file' })).toBe('diff');
    expect(resolveActionCard({ tool: 'grep' })).toBe('search');
    expect(resolveActionCard({ tool: 'web_search' })).toBe('web');
    expect(resolveActionCard({ tool: 'agent_spawn' })).toBe('generic');
    expect(resolveActionCard({ tool: 'local_custom_mcp_tool' })).toBe('generic');
  });

  it('keeps long single-line commands up to 240 chars and attaches line ranges on file reads', () => {
    const longCommand = `for d in /workspace/alpha /workspace/beta /workspace/gamma; do ls -la "$d" 2>&1 | head -40; done`;
    const extracted = extractWebActionSummary({
      tool: 'local_exec_shell',
      view: { card: 'terminal', title: longCommand.slice(0, 59) + '…', declared: true },
      arguments: { command: longCommand },
    });
    expect(extracted.summary).toBe(longCommand);
    expect(extracted.tooltip).toBe(longCommand);

    const readSummary = extractWebActionSummary({
      tool: 'local_read_file',
      view: { card: 'read', title: 'src/index.ts', declared: true },
      arguments: { path: 'src/index.ts', startLine: 10, endLine: 45 },
    });
    expect(readSummary.summary).toBe('src/index.ts:L10-45');
  });

  it('collapses consecutive identical full/partial sandbox markers while surfacing every unsandboxed row', () => {
    const rows = [
      { sandbox: { backend: 'seatbelt', enforcement: 'partial' } },
      { sandbox: { backend: 'seatbelt', enforcement: 'partial' } },
      { sandbox: { backend: 'none', enforcement: 'none' } },
      { sandbox: { backend: 'none', enforcement: 'none' } },
      { sandbox: { backend: 'seatbelt', enforcement: 'full' } },
    ];
    expect(rows.map((_, i) => shouldShowSandboxBadge(rows, i))).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
  });

  it('parses terminal output without leaking _sandbox or success envelope keys', () => {
    const view = parseTerminalExecution({
      arguments: { command: 'ls -la', cwd: '/workspace/demo' },
      result: {
        success: true,
        _sandbox: { backend: 'seatbelt', enforcement: 'partial' },
        exitCode: 0,
        output: 'README.md\npackage.json',
      },
    });
    expect(view).toEqual({
      settled: true,
      command: 'ls -la',
      language: null,
      cwd: '/workspace/demo',
      stdout: 'README.md\npackage.json',
      stderr: '',
      error: null,
      exitCode: 0,
      timedOut: false,
    });

    const truncatedPreview =
      '{"success": true, "data": {"_sandbox": {"enforcement": "partial", "backend": "seatbelt"}, "exitCode": 0, "stdout": "total 32\\ndrwx------  4 staff  128 May 15 docs\\n-rw-r--r--  1 staff…';
    const previewView = parseTerminalExecution({
      arguments: { command: 'ls -la' },
      result: truncatedPreview,
    });
    expect(previewView.stdout).toBe(
      'total 32\ndrwx------  4 staff  128 May 15 docs\n-rw-r--r--  1 staff…',
    );
    expect(previewView.exitCode).toBe(0);
  });
});

describe('十三期 R1/R2/R3/R6 model helpers', () => {
  it('T-TURN-01 shouldShowTurnAgentBadges hides redundant single-agent header unless mentioned or multi-agent', () => {
    expect(
      shouldShowTurnAgentBadges({
        participants: [{ key: 'operator' }],
        currentAgent: { id: 'operator' },
        mentionedAgentIds: [],
      }),
    ).toBe(false);

    expect(
      shouldShowTurnAgentBadges({
        participants: [{ key: 'operator' }, { key: 'researcher' }],
        currentAgent: { id: 'operator' },
        mentionedAgentIds: [],
      }),
    ).toBe(true);

    expect(
      shouldShowTurnAgentBadges({
        participants: [{ key: 'operator' }],
        currentAgent: { id: 'operator' },
        mentionedAgentIds: ['operator'],
      }),
    ).toBe(true);

    expect(
      shouldShowTurnAgentBadges({
        participants: [{ key: 'historical-agent' }],
        currentAgent: { id: 'operator' },
        mentionedAgentIds: [],
      }),
    ).toBe(true);
  });

  it('T-GRP-01 & T-GRP-02 merges consecutive plain reads, folds ≥2 routine calls, and exempts high-value items', () => {
    const routineFour: ExecutedActionLike[] = [
      { tool: 'local_exec_shell', arguments: { command: 'ls -la' }, result: { success: true } },
      {
        tool: 'local_exec_shell',
        arguments: { command: 'for d in a b; do ls "$d"; done' },
        result: { success: true },
      },
      {
        tool: 'local_exec_shell',
        arguments: { command: 'ls -la ~/Desktop ~/Documents 2>&1 | head -60' },
        result: { success: true },
      },
      {
        tool: 'local_exec_shell',
        arguments: { command: 'echo "== Documents"; ls -la ~/Documents' },
        result: { success: true },
      },
    ];
    const segs = segmentTimelineToolRows(routineFour);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({
      kind: 'fold-group',
      summary: 'Explored files · ran 2 commands',
      rawCount: 4,
    });

    const mixedWithHighValue: ExecutedActionLike[] = [
      { tool: 'local_read_file', arguments: { path: 'a.ts' }, result: { success: true } },
      { tool: 'local_read_file', arguments: { path: 'b.ts' }, result: { success: true } },
      { tool: 'local_read_file', arguments: { path: 'c.ts' }, result: { success: true } },
      { tool: 'view_image', arguments: { path: 'chart.png' }, result: { success: true } },
      {
        tool: 'local_read_file',
        arguments: { path: '/skills/ppt-master/SKILL.md' },
        result: { success: true },
      },
      {
        tool: 'local_edit_file',
        arguments: { path: 'a.ts', edits: [{ oldText: '1', newText: '2' }] },
        result: { success: true },
      },
    ];
    const mergedRows = mergeConsecutiveReadRows(mixedWithHighValue);
    expect(mergedRows[0]).toMatchObject({
      kind: 'merged-read',
      files: ['a.ts', 'b.ts', 'c.ts'],
    });
    const mixedSegs = segmentTimelineToolRows(mixedWithHighValue);
    expect(mixedSegs.map((s) => s.kind)).toEqual(['fold-group', 'item', 'item', 'item']);
    expect(mixedSegs[0]).toMatchObject({ kind: 'fold-group', summary: 'Explored files' });

    const approvedRoutine: ExecutedActionLike[] = [
      {
        tool: 'local_exec_shell',
        arguments: { command: 'ls -la /tmp/project; python3 -c "import pptx"' },
        approval: { kind: 'allow_once' },
        result: { success: true },
      },
      {
        tool: 'local_exec_shell',
        arguments: { command: 'python3 build.py' },
        approval: { kind: 'allow_for_session', cached: true },
        result: { success: true },
      },
    ];
    expect(segmentTimelineToolRows(approvedRoutine)).toMatchObject([
      { kind: 'fold-group', summary: 'Ran 2 commands', rawCount: 2 },
    ]);
  });

  it('T-CMD-03 & R3 treats rg exit 1 as benign succeeded and gates inline sandbox pill to unsandboxed only', () => {
    const noMatch = deriveActionStatusInfo({
      tool: 'local_exec_shell',
      arguments: { command: 'rg missing_symbol src/' },
      result: { success: false, data: { stdout: '', stderr: '', exitCode: 1 } },
    });
    expect(noMatch.status).toBe('succeeded');
    expect(noMatch.benignNoMatch).toBe(true);

    expect(shouldShowInlineSandboxPill({ sandbox: { enforcement: 'partial' } })).toBe(false);
    expect(shouldShowInlineSandboxPill({ sandbox: { enforcement: 'full' } })).toBe(false);
    expect(shouldShowInlineSandboxPill({ sandbox: { enforcement: 'none' } })).toBe(true);
  });

  it('T-RICH-01..06 parses image, web, todo, ask_user secret mask, memory, and filters redundant present_files', () => {
    expect(
      parseImageAction({
        tool: 'view_image',
        arguments: { path: '/tmp/营业执照.png', region: { x: 10, y: 20, w: 300, h: 200 } },
        result: { success: true, data: { originalWidth: 1200, originalHeight: 800 } },
      }),
    ).toMatchObject({
      displayName: '营业执照.png',
      width: 1200,
      height: 800,
      region: { x: 10, y: 20, w: 300, h: 200 },
    });

    expect(
      parseWebSearchAction({
        tool: 'web_search',
        arguments: { query: '专项附加扣除' },
        result: {
          success: true,
          data: {
            result_count: 2,
            results: [
              { title: '国务院通知', url: 'https://www.gov.cn/a.htm', snippet: '提高标准' },
            ],
          },
        },
      }),
    ).toMatchObject({
      query: '专项附加扣除',
      resultCount: 2,
      results: [{ title: '国务院通知', host: 'gov.cn', snippet: '提高标准' }],
    });

    expect(
      parseWebFetchAction({
        tool: 'web_fetch',
        arguments: { url: 'https://www.gov.cn/a.htm' },
        result: { success: true, data: { title: '国务院通知全文', status: 200, content: '正文' } },
      }),
    ).toMatchObject({
      displayTarget: '国务院通知全文 (gov.cn)',
      status: 200,
      excerpt: '正文',
    });

    expect(
      parseTodoWriteAction({
        tool: 'todo_write',
        arguments: {
          todos: [
            { id: '1', content: '扫描目录', status: 'completed' },
            { id: '2', content: '整理表格', status: 'in_progress' },
            { id: '3', content: '导出报告', status: 'pending' },
          ],
        },
      }),
    ).toMatchObject({
      completedCount: 1,
      totalCount: 3,
      activeContent: '整理表格',
    });

    expect(
      askInlineSummary({
        tool: 'ask_user',
        result: {
          questions: [{ id: 'apiKey', text: '请输入密钥', secret: true }],
          answers: { apiKey: 'sk-123456' },
        },
      }),
    ).toBe('请输入密钥 → ••••••');

    expect(
      parseMemoryAction({
        tool: 'memory_propose',
        arguments: { content: '默认使用 16:9 蓝白配色', scope: 'user' },
      }),
    ).toMatchObject({
      kind: 'save',
      summary: '默认使用 16:9 蓝白配色',
      scope: 'user',
    });

    const filtered = filterRedundantPresentFiles(
      [
        { tool: 'local_exec_shell', arguments: { command: 'python gen.py' }, result: { success: true } },
        { tool: 'present_files', arguments: { files: ['/proj/汇报.pptx'] }, result: { success: true } },
      ],
      new Set(['/proj/汇报.pptx']),
    );
    expect(filtered.map((a) => a.tool)).toEqual(['local_exec_shell']);
  });
});
