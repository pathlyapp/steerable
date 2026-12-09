import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureI18n, registerLocale, resetI18nForTests } from '@/i18n/runtime';
import * as localApi from '@/lib/local-api';
import { ExecutedActionsCard, ToolsFlow } from './ExecutedActionsCard';
import { clearLocalImageCacheForTests } from './rich-tool-views';

afterEach(() => {
  cleanup();
  resetI18nForTests();
  clearLocalImageCacheForTests();
  vi.restoreAllMocks();
});

describe('ToolsFlow / declared view', () => {
  it('用声明的标题，不用参数名里先出现的 path', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'grep',
            arguments: { path: '/tmp/secret', pattern: 'alpha' },
            view: { card: 'search', kind: 'search', title: 'alpha', declared: true },
            result: { success: true },
          },
        ]}
      />,
    );
    expect(screen.getByText('alpha')).toBeTruthy();
    expect(screen.queryByText('/tmp/secret')).toBeNull();
  });

  it('没有 view 的旧事件仍按参数名做摘要', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'grep',
            arguments: { path: '/tmp/secret', pattern: 'alpha' },
            result: { success: true },
          },
        ]}
      />,
    );
    expect(screen.getByText('/tmp/secret')).toBeTruthy();
  });

  it('marks a call covered by a session allow', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'browser_click',
            arguments: { ref: 'e1' },
            result: { success: true },
            durationMs: 120,
            approval: { kind: 'allow_for_session', cached: true },
          },
        ]}
      />,
    );
    const row = screen.getByText('Allowed for this chat').parentElement?.textContent ?? '';
    expect(row.indexOf('0.1s')).toBeGreaterThan(row.indexOf('Completed'));
    expect(row.indexOf('Allowed for this chat')).toBeGreaterThan(row.indexOf('0.1s'));
  });

  it('marks an unattended allow after the duration', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'shell',
            arguments: { command: 'npm test' },
            result: { success: true },
            durationMs: 120,
            approval: { kind: 'allow_once', auto: true },
          },
        ]}
      />,
    );
    const row = screen.getByText('Auto').parentElement?.textContent ?? '';
    expect(row.indexOf('Auto')).toBeGreaterThan(row.indexOf('0.1s'));
  });

  it('shows an unattended ask as questions and answers', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'ask_user',
            arguments: { intro: '继续吗' },
            result: {
              intro: '继续吗',
              questions: [{ id: 'q1', text: '要不要同时改重试次数？' }],
              answers: { q1: '无人可答，请按最合理的默认继续。' },
              unattended: true,
            },
            durationMs: 120,
          },
        ]}
        defaultExpanded
      />,
    );
    expect(screen.getByText('Answered automatically')).toBeTruthy();
    expect(screen.getByText('Question 要不要同时改重试次数？')).toBeTruthy();
    expect(screen.getByText('Answer 无人可答，请按最合理的默认继续。')).toBeTruthy();
  });

  it('titles an egress row with the host and drops ports 80 and 443', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'network_egress',
            view: { card: 'generic', kind: 'other', title: 'network_egress', declared: true },
            arguments: { host: 'registry.example.org', port: 443 },
            result: { success: true },
            approval: { kind: 'allow_once', auto: true },
          },
          {
            tool: 'network_egress',
            arguments: { host: 'pypi.example.org', port: 8443 },
            result: { success: true },
          },
          {
            tool: 'browser_navigate',
            arguments: { url: 'https://www.example.com/about' },
            result: { success: true },
          },
        ]}
      />,
    );
    expect(screen.getByText('registry.example.org')).toBeTruthy();
    expect(screen.queryByText('registry.example.org:443')).toBeNull();
    expect(screen.getByText('pypi.example.org:8443')).toBeTruthy();
    expect(screen.getByText('https://www.example.com/about')).toBeTruthy();
    expect(screen.getByText('Auto')).toBeTruthy();
  });

  it('titles the ask row with the question and shares one answer', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'ask_user',
            view: { card: 'generic', kind: 'other', title: '继续吗', declared: true },
            arguments: { intro: '继续吗' },
            result: {
              questions: [
                { id: 'q1', text: '要不要同时改重试次数？' },
                { id: 'q2', text: '要不要记一条说明？' },
              ],
              answers: {
                q1: '无人可答，请按最合理的默认继续。',
                q2: '无人可答，请按最合理的默认继续。',
              },
              unattended: true,
            },
          },
        ]}
        defaultExpanded
      />,
    );
    expect(screen.getByText('要不要同时改重试次数？')).toBeTruthy();
    expect(screen.getAllByText('Answer 无人可答，请按最合理的默认继续。')).toHaveLength(1);
    expect(screen.getByText('Question 要不要记一条说明？')).toBeTruthy();
  });

  it('does not mark a failed unattended call', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'shell',
            arguments: { command: 'npm test' },
            result: { success: false, error: 'exit 1' },
            durationMs: 120,
            approval: { kind: 'allow_once', auto: true },
          },
        ]}
      />,
    );
    expect(screen.queryByText('Auto')).toBeNull();
  });
});

describe('ToolsFlow / todo_write', () => {
  it('keeps the compact tool row in the turn process, not a checklist', () => {
    const { container } = render(
      <ToolsFlow
        actions={[
          {
            tool: 'todo_write',
            arguments: {
              todos: [
                { id: 'a', content: '调研仓库', status: 'completed' },
                { id: 'b', content: '写补丁', status: 'in_progress' },
              ],
            },
            result: { success: true },
          },
        ]}
      />,
    );

    expect(screen.getByText('Updated plan · 1/2 done')).toBeTruthy();
    expect(screen.getByText('写补丁')).toBeTruthy();
    expect(container.querySelector('.text-emerald-700')).toBeTruthy();
    expect(screen.queryByTestId('todo-write-card')).toBeNull();
    expect(screen.queryByTestId('todo-item-a')).toBeNull();
    expect(screen.queryByText('调研仓库')).toBeNull();
  });
});

describe('ToolsFlow / delegate_subagent', () => {
  it('行头显示委派 · 智能体名和任务摘要，不露出工具原名', () => {
    const { container } = render(
      <ToolsFlow
        agents={[
          { id: 'a1', slug: 'researcher', name: '调研员', color: '#2563eb' },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: {
              subagent_type: 'researcher',
              task: '调研 PDF 方案并给出带 URL 的结论',
            },
          },
        ]}
      />,
    );

    expect(screen.getByText('Delegate · 调研员')).toBeTruthy();
    expect(screen.getByText('调研 PDF 方案并给出带 URL 的结论')).toBeTruthy();
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.queryByText('delegate_subagent')).toBeNull();
    const dot = container.querySelector('[data-agent-color-dot]') as HTMLElement | null;
    expect(dot?.style.backgroundColor).toBe('#2563eb');
  });

  it('内置画像无匹配智能体时用中文名', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'explore', task: '扫一下仓库结构' },
            result: { success: true, data: '找到 3 个入口' },
          },
        ]}
      />,
    );
    expect(screen.getByText('Delegate · Explore')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
  });
});

describe('ToolsFlow / task_run', () => {
  it('行头显示后台任务和任务摘要，不露出工具原名', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'task_run',
            arguments: { task: '写一份今晚的时间块安排，落成文件' },
            result: { success: true, taskId: '1117d5bf-de01-4b44-81ef-a42b75ffaa0f', status: 'running' },
          },
        ]}
      />,
    );
    expect(screen.getByText('Background task')).toBeTruthy();
    expect(screen.getByText('写一份今晚的时间块安排，落成文件')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.queryByText('task_run')).toBeNull();
  });

  it('worktree 任务行头带隔离', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'task_run',
            arguments: { task: '改代码', worktree: true },
          },
        ]}
      />,
    );
    expect(screen.getByText('Background task · Isolated')).toBeTruthy();
    expect(screen.getByText('改代码 · Isolated workspace')).toBeTruthy();
  });
});

describe('ToolsFlow / 展开输出', () => {
  it('委派失败展示中文原因和子代理回报，不甩 JSON', () => {
    render(
      <ToolsFlow
        defaultExpanded
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'explore', task: '探环境' },
            result:
              '{"success": false, "error": "sub-agent ended with status: budget_exhausted", "message": "I\'ll start by exploring the target directory structure"}',
          },
        ]}
      />,
    );
    expect(screen.getByText('Subagent ended due to budget exhausted')).toBeTruthy();
    expect(screen.getByText(/I'll start by exploring the target directory structure/)).toBeTruthy();
    expect(screen.queryByText(/"success": false/)).toBeNull();
  });

  it('查询任务拆开 data.task，显示编号和状态', () => {
    render(
      <ToolsFlow
        defaultExpanded
        actions={[
          {
            tool: 'task_status',
            arguments: { taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f' },
            result: {
              success: true,
              data: {
                task: {
                  taskId: '3bcae2a7-8aef-4ed1-ae95-b1eccf36c10f',
                  status: 'running',
                  task: '你是"日程规划"角色。现在是 2026-09-20（周日）',
                },
              },
            },
          },
        ]}
      />,
    );
    expect(screen.getByText('Check tasks')).toBeTruthy();
    expect(screen.getAllByText('3bcae2a7').length).toBeGreaterThan(0);
    expect(screen.getByText('Started')).toBeTruthy();
    expect(screen.getByText(/你是"日程规划"角色/)).toBeTruthy();
    expect(screen.queryByText(/"success": true/)).toBeNull();
  });
});

describe('ToolsFlow / 委派展开', () => {
  it('输入区出子代理中文名，不打原始画像名', () => {
    render(
      <ToolsFlow
        defaultExpanded
        agents={[
          {
            id: '85dd2139-4cbe-4997-9250-9ed4ff87a464',
            slug: null,
            name: '日程规划',
            color: '#f59e0b',
          },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'agent-85dd21394cbe4997', task: '排下周日程' },
            result: { success: true, message: '排好了' },
          },
        ]}
      />,
    );
    expect(screen.getByText('Subagent')).toBeTruthy();
    expect(screen.getAllByText('日程规划').length).toBeGreaterThan(0);
    expect(screen.queryByText('agent-85dd21394cbe4997')).toBeNull();
  });
});

describe('ToolsFlow / 后台任务跳转', () => {
  it('点行头打开右侧过程栏，箭头仍只展开详情', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        actions={[
          {
            tool: 'task_run',
            arguments: { task: '写一份今晚的时间块安排' },
            result: {
              success: true,
              taskId: '1117d5bf-de01-4b44-81ef-a42b75ffaa0f',
              status: 'running',
            },
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId('tool-activate'));
    expect(onInspectTask).toHaveBeenCalledWith({
      id: '1117d5bf-de01-4b44-81ef-a42b75ffaa0f',
      chatId: 'chat-1',
      title: '写一份今晚的时间块安排',
    });
    expect(screen.queryByText('Input')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand details' }));
    expect(screen.getByText('Input')).toBeTruthy();
    expect(onInspectTask).toHaveBeenCalledTimes(1);
  });

  it('委派行点开子代理过程：带上它自己的 record', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        orchestrationChildren={[
          {
            childId: '0.1',
            profile: 'scheduler',
            task: '排今晚日程',
            status: 'completed',
            recordId: 'chat-1:child:0.1',
          },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'scheduler', task: '排今晚日程' },
            result: { success: true, message: '排好了' },
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId('tool-activate'));
    expect(onInspectTask).toHaveBeenCalledWith({
      id: '0.1',
      chatId: 'chat-1',
      recordId: 'chat-1:child:0.1',
      live: false,
      title: '排今晚日程',
    });
  });

  it('子代理还没有 record（历史回合）时委派行不可点', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        orchestrationChildren={[
          { childId: '0.1', profile: 'scheduler', task: '排今晚日程', status: 'completed' },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'scheduler', task: '排今晚日程' },
          },
        ]}
      />,
    );
    expect(screen.queryByTestId('tool-activate')).toBeNull();
    expect(onInspectTask).not.toHaveBeenCalled();
  });

  it('委派行点开子代理过程：带上它自己的 record', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        orchestrationChildren={[
          {
            childId: '0.1',
            profile: 'scheduler',
            task: '排今晚日程',
            status: 'completed',
            recordId: 'chat-1:child:0.1',
          },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'scheduler', task: '排今晚日程' },
            result: { success: true, message: '排好了' },
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId('tool-activate'));
    expect(onInspectTask).toHaveBeenCalledWith({
      id: '0.1',
      chatId: 'chat-1',
      recordId: 'chat-1:child:0.1',
      live: false,
      title: '排今晚日程',
    });
  });

  it('子代理还没有 record（历史回合）时委派行不可点', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        orchestrationChildren={[
          { childId: '0.1', profile: 'scheduler', task: '排今晚日程', status: 'completed' },
        ]}
        actions={[
          {
            tool: 'delegate_subagent',
            arguments: { subagent_type: 'scheduler', task: '排今晚日程' },
          },
        ]}
      />,
    );
    expect(screen.queryByTestId('tool-activate')).toBeNull();
    expect(onInspectTask).not.toHaveBeenCalled();
  });

  it('没有 taskId 时不挂跳转', () => {
    const onInspectTask = vi.fn();
    render(
      <ToolsFlow
        chatId="chat-1"
        onInspectTask={onInspectTask}
        actions={[{ tool: 'task_run', arguments: { task: '还没回来' } }]}
      />,
    );
    expect(screen.queryByTestId('tool-activate')).toBeNull();
    fireEvent.click(screen.getByText('Background task'));
    expect(onInspectTask).not.toHaveBeenCalled();
  });
});

describe('ToolsFlow / agent_* 多智能体编排六件套', () => {
  it('保留朴素的工具卡片行，分别呈现 agent_spawn 与 agent_wait', () => {
    render(
      <ToolsFlow
        actions={[
          {
            tool: 'agent_spawn',
            arguments: { task: '心算 17+28' },
            result: { success: true, message: JSON.stringify({ childId: '0.1', status: 'running' }) },
          },
          {
            tool: 'agent_wait',
            arguments: { childId: '0.1' },
            result: { success: true, message: JSON.stringify({ childId: '0.1', status: 'completed', answer: '45' }) },
          },
        ]}
      />,
    );

    expect(screen.getByText('agent_spawn')).toBeTruthy();
    expect(screen.getByText('agent_wait')).toBeTruthy();
  });
});

describe('ToolsFlow / 12th & 13th iteration UX, ghost process tree & rich artifact views', () => {
  it('maps shell commands to semantic verbs (Ran / Listed files in), collapses repeated sandbox pills in standalone mode, and keeps unsandboxed warning', () => {
    const longCmd =
      'for d in /workspace/alpha /workspace/beta /workspace/gamma; do ls -la "$d" 2>&1 | head -40; done';
    const { container } = render(
      <ToolsFlow
        actions={[
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            view: { card: 'terminal', kind: 'execute', title: 'for d in …', declared: true },
            arguments: { command: longCmd },
            result: { success: true, output: 'ok' },
            durationMs: 110,
          },
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            view: { card: 'terminal', kind: 'execute', title: 'ls -la', declared: true },
            arguments: { command: 'ls -la' },
            result: { success: true, output: 'ok' },
            durationMs: 40,
          },
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'none', enforcement: 'none' },
            arguments: { command: 'uname -a' },
            result: { success: true, output: 'Darwin' },
          },
          {
            tool: 'local_read_file',
            view: { card: 'read', kind: 'read', title: 'src/app.ts', declared: true },
            arguments: { path: 'src/app.ts', startLine: 1, endLine: 30 },
            result: { success: true, output: 'export {}' },
          },
        ]}
      />,
    );

    expect(screen.getAllByText('Ran')).toHaveLength(2);
    expect(screen.getByText('Listed files in')).toBeTruthy();
    expect(screen.getByText('Read')).toBeTruthy();
    expect(screen.queryByText('local_exec_shell')).toBeNull();
    expect(screen.getByText(longCmd)).toBeTruthy();
    expect(screen.getByText(longCmd).getAttribute('title')).toBe(longCmd);
    expect(screen.getByText('src/app.ts:L1-30')).toBeTruthy();
    expect(container.querySelectorAll('[data-sandbox-pill="partial"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-sandbox-pill="none"]')).toHaveLength(1);
    expect(container.querySelector('.space-y-px')).toBeNull();
  });

  it('T-GRP-01..02 & T-OUT-01 renders compact ghost timeline with L1 tool-group fold, quiet fast calls, slow duration, and 5+5 middle truncation', () => {
    const thirtyLines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}`).join('\n');
    const { container } = render(
      <ToolsFlow
        compact
        actions={[
          {
            tool: 'local_read_file',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            arguments: { path: 'package.json' },
            result: { success: true, output: '{}' },
            durationMs: 80,
          },
          {
            tool: 'local_read_file',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            arguments: { path: 'tsconfig.json' },
            result: { success: true, output: '{}' },
            durationMs: 70,
          },
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            arguments: { command: 'curl -I https://example.com', cwd: '/proj' },
            result: { success: true, stdout: thirtyLines, exitCode: 0 },
            durationMs: 6200,
          },
        ]}
      />,
    );

    // Compact timeline folds routine calls into a single L1 button and hides routine partial sandbox pills
    const groupBtn = screen.getByTestId('tool-group-fold');
    expect(groupBtn.textContent).toBe('Explored files · ran 1 command');
    expect(container.querySelectorAll('[data-sandbox-pill="partial"]')).toHaveLength(0);

    fireEvent.click(groupBtn);
    expect(screen.getByText('package.json, tsconfig.json')).toBeTruthy();
    expect(screen.queryByText('0.1s')).toBeNull();
    expect(screen.getByText('6.2s')).toBeTruthy();

    fireEvent.click(screen.getByText('curl -I https://example.com'));
    expect(screen.getByText(/cwd: \/proj · seatbelt \(partial\)/)).toBeTruthy();
    expect(screen.getByText(/row-1/)).toBeTruthy();
    expect(screen.getByText(/row-30/)).toBeTruthy();
    expect(screen.queryByText(/row-15/)).toBeNull();

    fireEvent.click(screen.getByTestId('expand-middle-lines'));
    expect(screen.getByText(/row-15/)).toBeTruthy();
  });

  it('T-RICH-01..05 renders view_image thumbnail + crop box, truncated-JSON diff recovery (+N -M), SKILL badge, web sources, and todo checklist', async () => {
    const resolveSpy = vi
      .spyOn(localApi, 'resolveLocalPaths')
      .mockResolvedValue({
        resolved: [{ candidate: 'chart.png', path: '/proj/chart.png', isDirectory: false }],
      });
    const downloadSpy = vi
      .spyOn(localApi, 'getLocalFileDownload')
      .mockResolvedValue({
        fileName: 'chart.png',
        mime: 'image/png',
        size: 128,
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      });

    render(
      <ToolsFlow
        compact
        chatId="chat-rich"
        actions={[
          {
            tool: 'view_image',
            arguments: { path: 'chart.png', region: { x: 100, y: 50, w: 400, h: 300 } },
            result: { success: true, data: { originalWidth: 1000, originalHeight: 800 } },
          },
          {
            tool: 'local_read_file',
            arguments: { path: '/Users/demo/.steer/skills/ppt-master/SKILL.md' },
            result: { success: true },
          },
          {
            tool: 'local_edit_file',
            arguments: {
              path: 'src/app.ts',
              edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;\nconst b = 3;' }],
            },
            result: '{"success":true,"data":{"diff":"--- a/src/app.ts\\n…',
          },
          {
            tool: 'web_search',
            arguments: { query: '专项扣除' },
            result: {
              success: true,
              data: {
                result_count: 1,
                results: [{ title: '国务院通知', url: 'https://www.gov.cn/1', snippet: '摘要' }],
              },
            },
          },
          {
            tool: 'todo_write',
            arguments: {
              todos: [
                { id: '1', content: '扫描文件', status: 'completed' },
                { id: '2', content: '生成图表', status: 'in_progress' },
              ],
            },
            result: { success: true },
          },
        ]}
      />,
    );

    // High-value items appear directly at L1 without secondary folding
    expect(screen.queryByTestId('tool-group-fold')).toBeNull();
    expect(screen.getByText('Viewed image')).toBeTruthy();
    expect(screen.getByText('1000×800 · cropped')).toBeTruthy();
    expect(screen.getByText('Used skill')).toBeTruthy();
    expect(screen.getByText('ppt-master')).toBeTruthy();
    expect(screen.getByText('Edited')).toBeTruthy();
    expect(screen.getByTestId('diff-stats').textContent).toBe('+2-1');
    expect(screen.getByText('Searched the web')).toBeTruthy();
    expect(screen.getByText('1 results')).toBeTruthy();
    expect(screen.getByText('Updated plan · 1/2 done')).toBeTruthy();

    await waitFor(() => expect(screen.getByTestId('tool-image-thumb')).toBeTruthy());
    expect(screen.getByTestId('tool-image-inline-preview')).toBeTruthy();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // Clicking the inline thumbnail directly expands the full preview with crop box & Open image
    fireEvent.click(screen.getByTestId('tool-image-inline-preview'));
    expect(screen.getByTestId('image-crop-box')).toBeTruthy();
    expect(screen.getByText('Open image')).toBeTruthy();
    // Cached: expanding does not trigger a duplicate download
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('src/app.ts'));
    expect(screen.getByText('const b = 3;')).toBeTruthy();

    fireEvent.click(screen.getByText('"专项扣除"'));
    expect(screen.getByTestId('web-search-results').textContent).toContain('国务院通知');

    fireEvent.click(screen.getByText('生成图表'));
    expect(screen.getByTestId('todo-checklist').textContent).toContain('扫描文件');
  });

  it('renders clean terminal command, plain-text stdout/stderr, non-zero exit code, max-h-60 scroll cap, and copy buttons', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <ExecutedActionsCard
        defaultExpanded
        actions={[
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            arguments: { command: 'pytest tests/test_parser.py -q', cwd: '/workspace/demo' },
            result: {
              success: false,
              _sandbox: { backend: 'seatbelt', enforcement: 'partial' },
              exitCode: 127,
              stdout: 'collecting ...',
              stderr: 'pytest: command not found',
            },
            durationMs: 80,
          },
        ]}
      />,
    );

    expect(screen.getByText('$ pytest tests/test_parser.py -q')).toBeTruthy();
    expect(screen.getByText(/cwd: \/workspace\/demo/)).toBeTruthy();
    expect(screen.getByText('Exit code 127')).toBeTruthy();
    const outPre = screen.getByText('collecting ...');
    expect(outPre.className).toMatch(/max-h-60/);
    expect(screen.getByText('pytest: command not found')).toBeTruthy();
    expect(screen.queryByText(/_sandbox/)).toBeNull();
    expect(screen.queryByText(/"success"/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(writeText).toHaveBeenCalledWith('pytest tests/test_parser.py -q');
    expect(screen.getByText('Copied')).toBeTruthy();
  });

  it('T-I18N-10 switches cleanly between English source copy and Chinese catalog without residual mixed strings', () => {
    registerLocale('zh', {
      'Listed files in': '列出目录',
      'Sandboxed · partial': '沙箱·部分',
      Completed: '已完成',
      Failed: '失败',
      Output: '输出',
      'Copy command': '复制命令',
      'Copy output': '复制输出',
      'Exit code {code}': '退出码 {code}',
    });
    configureI18n({ locales: ['en', 'zh'], defaultLocale: 'zh', systemLocale: null, storage: null });

    const { container } = render(
      <ToolsFlow
        defaultExpanded
        actions={[
          {
            tool: 'local_exec_shell',
            sandbox: { backend: 'seatbelt', enforcement: 'partial' },
            arguments: { command: 'ls -la' },
            result: { success: false, exitCode: 1, output: 'denied' },
          },
        ]}
      />,
    );

    expect(screen.getByText('列出目录')).toBeTruthy();
    expect(screen.getByText('沙箱·部分')).toBeTruthy();
    expect(screen.getByText('失败')).toBeTruthy();
    expect(screen.getByText('退出码 1')).toBeTruthy();
    expect(screen.getByText('复制命令')).toBeTruthy();
    expect(container.textContent).not.toContain('local_exec_shell');
  });

  it('shows pipPackages badge on local_run_snippet and renders error details on failed local_write_file', () => {
    render(
      <ExecutedActionsCard
        defaultExpanded
        actions={[
          {
            tool: 'local_run_snippet',
            arguments: {
              language: 'python',
              code: 'import pptx\nprint("ok")',
              pipPackages: ['python-pptx'],
            },
          },
          {
            tool: 'local_write_file',
            arguments: {
              _steerable_invalid_arguments: {
                truncated: true,
                finishReason: 'length',
                rawLength: 28400,
                targetHint: 'slides/dufu.py',
              },
            },
            result: {
              success: false,
              error: 'tool_arguments_truncated',
              data: {
                message:
                  "Tool call 'local_write_file' (target: 'slides/dufu.py') arguments were cut off mid-JSON because this response reached the model's max_tokens output limit.",
              },
            },
          },
        ]}
      />,
    );

    expect(screen.getByTestId('snippet-packages-badge').textContent).toBe('+python-pptx');
    expect(screen.getByText(/deps: python-pptx/)).toBeTruthy();
    expect(screen.getAllByText('slides/dufu.py').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/cut off mid-JSON/)).toBeTruthy();
  });

  it('renders generate_image tool results as inline images with workspace path', () => {
    render(
      <ExecutedActionsCard
        defaultExpanded
        actions={[
          {
            tool: 'generate_image',
            arguments: { prompt: 'A red fox in snow', aspectRatio: '16:9' },
            result: {
              success: true,
              data: {
                path: '.steerable/generated/img-fox.png',
                width: 1024,
                height: 576,
                images: [
                  {
                    path: '.steerable/generated/img-fox.png',
                    mimeType: 'image/png',
                    width: 1024,
                    height: 576,
                  },
                ],
              },
            },
          },
        ]}
      />,
    );

    expect(screen.getByText('Generated image')).toBeTruthy();
    expect(screen.getByTestId('image-tool-preview').textContent).toContain(
      '.steerable/generated/img-fox.png',
    );
    expect(screen.getByText('1024×576')).toBeTruthy();
  });
});
