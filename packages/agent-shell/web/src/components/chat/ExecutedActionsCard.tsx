import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  LuBrain,
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuCircleCheck,
  LuCircleX,
  LuCopy,
  LuFileCode,
  LuFilePen,
  LuFileText,
  LuFolderOpen,
  LuGlobe,
  LuImage,
  LuListTodo,
  LuMessageSquare,
  LuSearch,
  LuSparkles,
  LuTerminal,
} from 'react-icons/lu';
import {
  ToolExecutionCard,
  type ToolExecutionCardLabels,
} from '@steerable/agent-ui/cards';
import type { ToolExecutionPayload } from '@steerable/agent-protocol';
import type { LocalChatAgent } from '@/lib/local-api';
import { t } from '@/i18n';
import { UnifiedDiff } from './UnifiedDiff';
import {
  askInlineSummary,
  askReplay,
  delegateSubagentDisplayName,
  deriveActionStatusInfo,
  expandRunCodeActions,
  extractFileChangePreview,
  extractSkillInvocation,
  extractWebActionSummary,
  filterRedundantPresentFiles,
  humanizeDelegateError,
  inspectableTaskFromAction,
  isTaskFamilyTool,
  parseDelegateSubagent,
  parseImageAction,
  parseJsonValue,
  parseMemoryAction,
  parseTaskRun,
  parseTaskToolOutput,
  parseTerminalExecution,
  parseTodoWriteAction,
  parseToolEnvelope,
  parseWebFetchAction,
  parseWebSearchAction,
  resolveActionCard,
  segmentTimelineToolRows,
  shortTaskId,
  shouldShowInlineSandboxPill,
  shouldShowSandboxBadge,
  SLOW_TOOL_THRESHOLD_MS,
  taskToolLabel,
  type DisplayActionRow,
  type InspectTaskInput,
} from './executed-actions-model';
import {
  findAgentForProfile,
  matchChildForDelegation,
  type ChildInfo,
} from './orchestration-children-model';
import {
  FileChangeDetailsView,
  FileChangeTrailingMeta,
  ImageCollapsedPreview,
  ImageToolPreview,
  ImageTrailingMeta,
  MemoryDetailsView,
  MiddleTruncatedPre,
  TodoChecklistView,
  WebFetchDetailsView,
  WebSearchResultsView,
} from './rich-tool-views';

/**
 * ExecutedActionsCard — visual surface for the `executed_actions` SSE event
 * emitted by local-backend after each tool-call round.
 *
 * Supports two presentation modes:
 *   1. `ToolsFlow` (`compact={true}` inside `TurnProcessTimeline`): Codex-style
 *      borderless `ghost` tree rows with L1 routine group folding (`Explored files · ran N commands`),
 *      consecutive read merging, exception-only status/sandbox metadata, and rich artifact previews.
 *   2. Standalone `ExecutedActionsCard`: summary banner + stacked `embedded` rows.
 */

export interface ExecutedAction {
  /** Sidecar tool-call id; used to update a running row when the result lands. */
  id?: string;
  tool: string;
  mode?: string;
  policy?: unknown;
  shellClassification?: string;
  arguments?: unknown;
  result?: unknown;
  /**
   * W4-2: per-exec sandbox marker (`data._sandbox` lifted by the CoreLoop).
   * enforcement: full = OS deny-by-default; partial = documented gap (e.g.
   * port-only egress); none = no backend on this platform.
   */
  sandbox?: { backend?: string; enforcement: string };
  /** Set when a session allow or an unattended allow covered this call, so the row can say so. */
  approval?: { kind?: string; category?: string; cached?: boolean; waitMs?: number; auto?: boolean };
  /**
   * Declared presentation from the host tool registry.
   */
  view?: {
    card: 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web';
    kind: string;
    title: string;
    declared: boolean;
  };
  durationMs?: number;
}

export interface ExecutedActionsCardProps {
  actions: ExecutedAction[];
  /** Drop the outer card chrome when nested in a turn-process group. */
  compact?: boolean;
  /** Show args/output instead of a one-line summary. Defaults to collapsed. */
  defaultExpanded?: boolean;
  /** Used to map `delegate_subagent` profile names to the agent's display name + color. */
  agents?: ReadonlyArray<Pick<LocalChatAgent, 'id' | 'slug' | 'name' | 'color'>>;
  chatId?: string | null;
  onInspectTask?: (task: InspectTaskInput) => void;
  /**
   * Subagent runs in this turn; delegation rows match against these records to
   * open the right-hand reasoning inspector.
   */
  orchestrationChildren?: ChildInfo[];
  /** Settled deliverable file paths rendered below the answer; deduplicates `present_files`. */
  deliveredFilePaths?: ReadonlySet<string> | null;
}

function deriveStatus(action: ExecutedAction): ToolExecutionPayload['status'] {
  return deriveActionStatusInfo(action).status;
}

function formatSlowDuration(ms: number): string {
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function localizedCardLabels(): ToolExecutionCardLabels {
  return {
    pending: t('Pending'),
    running: t('Running'),
    succeeded: t('Completed'),
    failed: t('Failed'),
    cancelled: t('Cancelled'),
    expandDetails: t('Expand details'),
    collapseDetails: t('Collapse details'),
    input: t('Input'),
    output: t('Output'),
    error: t('Error'),
  };
}

function SandboxPill({
  sandbox,
}: {
  sandbox: NonNullable<ExecutedAction['sandbox']>;
}) {
  let label: string;
  let tone: string;
  switch (sandbox.enforcement) {
    case 'full':
      label = t('Sandboxed');
      tone = 'bg-agent-muted text-agent-muted-foreground';
      break;
    case 'partial':
      label = t('Sandboxed · partial');
      tone = 'bg-agent-muted text-agent-muted-foreground';
      break;
    default:
      label = t('Unsandboxed');
      tone = 'border border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300';
      break;
  }
  const tooltip = sandbox.backend ? `${label} (${sandbox.backend})` : label;
  return (
    <span
      data-sandbox-pill={sandbox.enforcement}
      title={tooltip}
      className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[0.625rem] leading-none ${tone}`}
    >
      {label}
    </span>
  );
}

function ApprovalPill({
  approval,
}: {
  approval: NonNullable<ExecutedAction['approval']>;
}) {
  if (approval.auto === true || !approval.kind) return null;
  const isDenied = approval.kind === 'deny' || approval.kind === 'declined' || approval.kind === 'reject';
  const label = isDenied ? t('Declined') : t('Approved');
  const tone = isDenied
    ? 'border border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
    : 'bg-agent-muted text-agent-muted-foreground';
  return (
    <span className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[0.625rem] leading-none ${tone}`}>
      {label}
    </span>
  );
}

function CopySnippetButton({
  text,
  label,
}: {
  text: string;
  label: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    try {
      void navigator.clipboard?.writeText(text)?.catch(() => {});
    } catch {
      // Ignore clipboard failures in restricted test/webview contexts.
    }
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? t('Copied') : label}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
    >
      {copied ? (
        <LuCheck className="h-3 w-3 text-emerald-600" />
      ) : (
        <LuCopy className="h-3 w-3" />
      )}
      <span>{copied ? t('Copied') : label}</span>
    </button>
  );
}

function formatSandboxSubtitle(sandbox?: ExecutedAction['sandbox']): string | null {
  if (!sandbox) return null;
  if (sandbox.backend) return `${sandbox.backend} (${sandbox.enforcement})`;
  return sandbox.enforcement;
}

function TerminalExecutionDetails({ action }: { action: ExecutedAction }) {
  const parsed = parseTerminalExecution(action);
  const isSnippet = action.tool === 'local_run_snippet';
  const combinedOutput = [parsed.stdout, parsed.stderr, parsed.error]
    .filter((part): part is string => Boolean(part && part.length > 0))
    .join('\n');
  const sandboxMeta = formatSandboxSubtitle(action.sandbox);
  const metaParts = [
    parsed.packages?.length ? `deps: ${parsed.packages.join(', ')}` : null,
    parsed.cwd ? `cwd: ${parsed.cwd}` : null,
    sandboxMeta,
  ].filter(Boolean);

  return (
    <div className="space-y-1.5 text-[0.6875rem] text-agent-foreground" data-testid="terminal-details">
      {parsed.command ? (
        <div className="rounded bg-agent-muted/50 px-2 py-1.5">
          <div className="flex items-start justify-between gap-2">
            <pre className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[0.6875rem] text-agent-foreground">
              {isSnippet ? parsed.command : `$ ${parsed.command}`}
            </pre>
            <div className="flex shrink-0 items-center gap-1.5">
              {parsed.language ? (
                <span className="rounded bg-agent-muted px-1 py-0.5 font-mono text-[0.625rem] text-agent-muted-foreground">
                  {parsed.language}
                </span>
              ) : null}
              <CopySnippetButton text={parsed.command} label={t('Copy command')} />
            </div>
          </div>
          {metaParts.length > 0 ? (
            <div
              className="mt-1 truncate font-mono text-[0.625rem] text-agent-muted-foreground"
              title={metaParts.join(' · ')}
            >
              {metaParts.join(' · ')}
            </div>
          ) : null}
        </div>
      ) : null}
      {parsed.settled ? (
        <section className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[0.625rem] uppercase tracking-wider text-agent-muted-foreground">
                {t('Output')}
              </span>
              {parsed.exitCode !== null && parsed.exitCode !== 0 ? (
                <span className="rounded bg-rose-500/10 px-1.5 py-0.5 font-mono text-[0.625rem] text-rose-700">
                  {t('Exit code {code}', { code: parsed.exitCode })}
                </span>
              ) : null}
            </div>
            {combinedOutput ? (
              <CopySnippetButton text={combinedOutput} label={t('Copy output')} />
            ) : null}
          </div>
          {parsed.stdout ? <MiddleTruncatedPre text={parsed.stdout} /> : null}
          {parsed.stderr ? <MiddleTruncatedPre text={parsed.stderr} tone="error" /> : null}
          {parsed.error ? <MiddleTruncatedPre text={parsed.error} tone="error" /> : null}
          {!parsed.stdout && !parsed.stderr && !parsed.error ? (
            <div className="text-[0.6875rem] italic text-agent-muted-foreground">
              {t('(No output)')}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function MergedReadDetails({ actions }: { actions: readonly ExecutedAction[] }) {
  return (
    <div className="space-y-2 text-[0.6875rem]" data-testid="merged-read-details">
      {actions.map((action, idx) => {
        const term = parseTerminalExecution(action);
        const env = parseToolEnvelope(action.result);
        const args =
          action.arguments && typeof action.arguments === 'object'
            ? (action.arguments as Record<string, unknown>)
            : null;
        const header =
          (typeof args?.path === 'string' && args.path) ||
          (typeof args?.file === 'string' && args.file) ||
          term.command ||
          action.tool;
        const body =
          term.stdout ||
          (typeof env.fields.content === 'string' ? env.fields.content : '') ||
          env.message ||
          '';
        return (
          <section key={action.id ?? `${header}-${idx}`} className="space-y-1">
            <div className="font-mono text-[0.625rem] font-medium text-agent-muted-foreground">
              {header}
            </div>
            {body ? <MiddleTruncatedPre text={body} /> : null}
          </section>
        );
      })}
    </div>
  );
}

function toolProgressNote(action: ExecutedAction, quietSuccess: boolean): string | undefined {
  const status = deriveStatus(action);
  const parts: string[] = [];
  if (
    quietSuccess &&
    status === 'succeeded' &&
    typeof action.durationMs === 'number' &&
    action.durationMs >= SLOW_TOOL_THRESHOLD_MS
  ) {
    parts.push(formatSlowDuration(action.durationMs));
  }
  if (action.approval?.kind === 'allow_for_session' && action.approval.cached === true) {
    parts.push(t('Allowed for this chat'));
  } else if (
    action.tool === 'ask_user' &&
    askReplay(action.result)?.unattended &&
    status !== 'failed'
  ) {
    parts.push(t('Answered automatically'));
  } else if (action.approval?.auto === true && status !== 'failed') {
    parts.push(t('Auto'));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function actionToTool(
  action: ExecutedAction,
  idx: number,
  summary: string | null,
): ToolExecutionPayload {
  const status = deriveStatus(action);
  const env = parseToolEnvelope(action.result);
  const errorText =
    status === 'failed'
      ? action.tool === 'delegate_subagent'
        ? humanizeDelegateError(env.error)
        : env.error
      : null;
  return {
    id: action.id ?? `${action.tool}-${idx}`,
    name: action.tool,
    status,
    summary,
    args: action.arguments,
    output: action.result,
    error: errorText,
    durationMs: typeof action.durationMs === 'number' ? action.durationMs : null,
    icon: null,
    expandable: true,
  };
}

function renderAskOutput(output: unknown): ReactNode {
  const replay = askReplay(output);
  if (!replay) return renderActionOutput(output);
  return (
    <div className="space-y-1 text-[0.6875rem] text-agent-foreground">
      {replay.lines.map((line, index) => (
        <p key={`${index}-${line}`} className="whitespace-pre-wrap break-words">
          {line}
        </p>
      ))}
    </div>
  );
}

function renderActionOutput(output: unknown): ReactNode {
  if (output === undefined || output === null) return null;
  const unwrapped = parseJsonValue(output);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
    const obj = unwrapped as Record<string, unknown>;
    const dataObj =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null;
    const diff =
      typeof obj.diff === 'string' && obj.diff.length > 0
        ? obj.diff
        : typeof dataObj?.diff === 'string' && dataObj.diff.length > 0
          ? dataObj.diff
          : null;
    if (diff) {
      return <UnifiedDiff diff={diff} />;
    }
    const contentText =
      typeof dataObj?.content === 'string'
        ? dataObj.content
        : typeof obj.content === 'string'
          ? obj.content
          : typeof obj.output === 'string'
            ? obj.output
            : null;
    if (contentText) {
      return <MiddleTruncatedPre text={contentText} />;
    }
  }
  const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
  return <MiddleTruncatedPre text={text} />;
}

const BUILTIN_DELEGATE_COLORS: Record<string, string> = {
  explore: '#0ea5e9',
  research: '#2563eb',
  coder: '#16a34a',
  'general-purpose': '#7c3aed',
};

function delegateColor(
  profile: string | null,
  agents: ReadonlyArray<Pick<LocalChatAgent, 'id' | 'slug' | 'name' | 'color'>>,
): string {
  if (profile) {
    const agent = findAgentForProfile(profile, agents);
    if (agent?.color) return agent.color;
    if (BUILTIN_DELEGATE_COLORS[profile]) return BUILTIN_DELEGATE_COLORS[profile];
  }
  return '#7c3aed';
}

function DelegateLead({
  name,
  color,
}: {
  name: string;
  color: string;
}) {
  return (
    <span
      data-agent-color-dot=""
      className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-[0.5rem] font-semibold text-white"
      style={{ backgroundColor: color }}
      aria-hidden
    >
      {name.trim()[0]?.toUpperCase() ?? 'A'}
    </span>
  );
}

function CardLeadIcon({
  icon: Icon,
  className = 'text-agent-muted-foreground',
}: {
  icon: ComponentType<{ className?: string }>;
  className?: string;
}) {
  return <Icon className={`h-3 w-3 shrink-0 ${className}`} />;
}

function renderDelegateArgs(
  args: unknown,
  agents: ReadonlyArray<Pick<LocalChatAgent, 'id' | 'slug' | 'name' | 'color'>>,
): ReactNode {
  const { profile, task } = parseDelegateSubagent(args);
  if (!profile && !task) {
    return (
      <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5 text-[0.6875rem] text-agent-foreground">
        {typeof args === 'string' ? args : JSON.stringify(args, null, 2)}
      </pre>
    );
  }
  const displayName = delegateSubagentDisplayName(profile, agents);
  return (
    <div className="space-y-1.5 text-[0.6875rem] text-agent-foreground">
      {profile ? (
        <section>
          <div className="mb-0.5 text-[0.625rem] uppercase tracking-wider text-agent-muted-foreground">
            {t('Subagent')}
          </div>
          <div className="text-[0.6875rem]">{displayName}</div>
        </section>
      ) : null}
      {task ? (
        <section>
          <div className="mb-0.5 text-[0.625rem] uppercase tracking-wider text-agent-muted-foreground">
            {t('Task')}
          </div>
          <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
            {task}
          </pre>
        </section>
      ) : null}
    </div>
  );
}

function renderDelegateOutput(output: unknown): ReactNode {
  const env = parseToolEnvelope(output);
  if (env.message) {
    return (
      <div className="space-y-1.5">
        {kvBlock(
          t('Report'),
          <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
            {env.message}
          </pre>,
        )}
      </div>
    );
  }
  if (env.error || env.success === false) {
    return <div className="text-[0.6875rem] text-agent-muted-foreground">{t('No text report')}</div>;
  }
  return renderActionOutput(output);
}

function TaskLead() {
  return (
    <span
      data-task-lead=""
      className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded bg-amber-100/80 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
      aria-hidden
    >
      <LuListTodo className="h-2.5 w-2.5" />
    </span>
  );
}

const TASK_STATUS_LABELS: Record<string, string> = {
  running: 'Started',
  blocked: 'Waiting on dependencies',
  completed: 'Completed',
  failed: 'Failed',
};

function kvBlock(label: string, value: ReactNode): ReactNode {
  return (
    <section>
      <div className="mb-0.5 text-[0.625rem] uppercase tracking-wider text-agent-muted-foreground">
        {label}
      </div>
      <div className="text-[0.6875rem] text-agent-foreground">{value}</div>
    </section>
  );
}

function renderTaskArgs(tool: string, args: unknown): ReactNode {
  if (tool === 'task_run') {
    const parsed = parseTaskRun(args);
    if (!parsed.task && parsed.dependsOn.length === 0 && !parsed.worktree) {
      return renderActionOutput(args);
    }
    return (
      <div className="space-y-1.5">
        {parsed.task
          ? kvBlock(
              t('Task'),
              <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
                {parsed.task}
              </pre>,
            )
          : null}
        {parsed.dependsOn.length > 0
          ? kvBlock(t('Dependencies'), parsed.dependsOn.map(shortTaskId).join(t(', ')))
          : null}
        {parsed.worktree
          ? kvBlock(
              t('Workspace'),
              parsed.worktreeName
                ? t('Isolated · {name}', { name: parsed.worktreeName })
                : t('Isolated'),
            )
          : null}
      </div>
    );
  }
  const obj = args && typeof args === 'object' ? (args as Record<string, unknown>) : null;
  const taskId = typeof obj?.taskId === 'string' ? obj.taskId : null;
  const message = typeof obj?.message === 'string' ? obj.message : null;
  if (!taskId && !message) return renderActionOutput(args);
  return (
    <div className="space-y-1.5">
      {taskId ? kvBlock(t('ID'), <span className="font-mono">{shortTaskId(taskId)}</span>) : null}
      {message
        ? kvBlock(
            t('Message'),
            <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
              {message}
            </pre>,
          )
        : null}
    </div>
  );
}

function renderTaskOutput(output: unknown): ReactNode {
  const parsed = parseTaskToolOutput(output);
  if (parsed.items.length === 0 && !parsed.hint) {
    return renderActionOutput(output);
  }
  return (
    <div className="space-y-2">
      {parsed.items.map((item, index) => (
        <div key={item.taskId ?? `task-${index}`} className="space-y-1.5">
          {item.taskId
            ? kvBlock(t('ID'), <span className="font-mono">{shortTaskId(item.taskId)}</span>)
            : null}
          {item.status ? kvBlock(
                t('Status'),
                TASK_STATUS_LABELS[item.status] ? t(TASK_STATUS_LABELS[item.status]) : item.status,
              ) : null}
          {item.task
            ? kvBlock(
                t('Task'),
                <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
                  {item.task}
                </pre>,
              )
            : null}
          {item.worktreeLabel ? kvBlock(t('Workspace'), item.worktreeLabel) : null}
          {item.hint ? kvBlock(t('Note'), item.hint) : null}
          {item.answer
            ? kvBlock(
                t('Result'),
                <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded bg-agent-muted/40 px-2 py-1.5">
                  {item.answer}
                </pre>,
              )
            : null}
          {item.error ? kvBlock(t('Reason'), item.error) : null}
        </div>
      ))}
      {parsed.hint && parsed.items.every((item) => item.hint !== parsed.hint)
        ? kvBlock(t('Note'), parsed.hint)
        : null}
    </div>
  );
}

const CODE_SUMMARY_CLASS = 'font-mono text-[0.6875rem] text-agent-foreground';

interface ResolvedActionPresentation {
  label?: string;
  lead?: ReactNode;
  summary: string | null;
  tooltip?: string;
  summaryClassName?: string;
  trailingMeta?: ReactNode;
  collapsedPreview?: (controls: { expand: () => void }, inTimeline: boolean) => ReactNode;
  renderBody?: () => ReactNode;
  renderArgs?: (args: unknown) => ReactNode;
  renderOutput?: (output: unknown) => ReactNode;
}

function resolveActionPresentation(
  action: ExecutedAction,
  agents: ReadonlyArray<Pick<LocalChatAgent, 'id' | 'slug' | 'name' | 'color'>>,
  chatId: string | null | undefined,
): ResolvedActionPresentation {
  const statusInfo = deriveActionStatusInfo(action);
  const isRunning = statusInfo.status === 'running';
  const defaultSummary = extractWebActionSummary(action);

  if (action.tool === 'delegate_subagent') {
    const { profile } = parseDelegateSubagent(action.arguments);
    const displayName = delegateSubagentDisplayName(profile, agents);
    return {
      label: t('Delegate · {name}', { name: displayName }),
      lead: <DelegateLead name={displayName} color={delegateColor(profile, agents)} />,
      summary: defaultSummary.summary,
      tooltip: defaultSummary.tooltip,
      renderArgs: (args) => renderDelegateArgs(args, agents),
      renderOutput: renderDelegateOutput,
    };
  }

  if (isTaskFamilyTool(action.tool)) {
    return {
      label: taskToolLabel(action.tool, action.arguments) ?? undefined,
      lead: <TaskLead />,
      summary: defaultSummary.summary,
      tooltip: defaultSummary.tooltip,
      renderArgs: (args) => renderTaskArgs(action.tool, args),
      renderOutput: renderTaskOutput,
    };
  }

  const skill = extractSkillInvocation(action);
  if (skill) {
    return {
      label: t('Used skill'),
      lead: <CardLeadIcon icon={LuSparkles} className="text-violet-600 dark:text-violet-400" />,
      summary: skill.skillName,
      tooltip: skill.path ?? skill.skillName,
      summaryClassName: 'font-medium text-[0.6875rem] text-agent-foreground',
      renderBody: skill.path
        ? () => (
            <div className="font-mono text-[0.625rem] text-agent-muted-foreground">
              {skill.path}
            </div>
          )
        : undefined,
    };
  }

  const imgPreview = parseImageAction(action);
  if (imgPreview) {
    return {
      label:
        action.tool === 'generate_image'
          ? isRunning
            ? t('Generating image…')
            : t('Generated image')
          : imgPreview.isCapture
            ? t('Captured screenshot')
            : isRunning
              ? t('Viewing image')
              : t('Viewed image'),
      lead: <CardLeadIcon icon={LuImage} />,
      summary: imgPreview.displayName,
      tooltip: imgPreview.path ?? imgPreview.displayName,
      trailingMeta: <ImageTrailingMeta preview={imgPreview} />,
      collapsedPreview: ({ expand }, inTimeline) => (
        <ImageCollapsedPreview
          preview={imgPreview}
          chatId={chatId}
          inTimeline={inTimeline}
          onExpand={expand}
        />
      ),
      renderBody: () => <ImageToolPreview preview={imgPreview} chatId={chatId} />,
    };
  }

  const fileChange = extractFileChangePreview(action);
  if (fileChange) {
    return {
      label: fileChange.isWrite
        ? isRunning
          ? t('Writing')
          : t('Wrote')
        : isRunning
          ? t('Editing')
          : t('Edited'),
      lead: <CardLeadIcon icon={LuFilePen} />,
      summary: fileChange.path,
      tooltip: fileChange.path,
      summaryClassName: CODE_SUMMARY_CLASS,
      trailingMeta: <FileChangeTrailingMeta preview={fileChange} />,
      renderBody: () => <FileChangeDetailsView preview={fileChange} chatId={chatId} />,
    };
  }

  const todoView = parseTodoWriteAction(action);
  if (todoView) {
    return {
      label: t('Updated plan · {done}/{total} done', {
        done: todoView.completedCount,
        total: todoView.totalCount,
      }),
      lead: <CardLeadIcon icon={LuListTodo} />,
      summary: todoView.activeContent,
      tooltip: todoView.activeContent ?? undefined,
      renderBody: () => <TodoChecklistView view={todoView} />,
    };
  }

  if (action.tool === 'ask_user') {
    const inline = askInlineSummary(action);
    return {
      label: t('Asked you'),
      lead: <CardLeadIcon icon={LuMessageSquare} />,
      summary: inline || defaultSummary.summary,
      tooltip: inline || defaultSummary.tooltip,
      renderOutput: renderAskOutput,
    };
  }

  const memoryView = parseMemoryAction(action);
  if (memoryView) {
    const label =
      memoryView.kind === 'search'
        ? t('Searched memory')
        : memoryView.kind === 'read'
          ? t('Read memory')
          : t('Saved memory');
    return {
      label,
      lead: <CardLeadIcon icon={LuBrain} />,
      summary: memoryView.summary,
      tooltip: memoryView.summary,
      renderBody: () => <MemoryDetailsView view={memoryView} />,
    };
  }

  const webSearch = parseWebSearchAction(action);
  if (webSearch) {
    const queryLabel = webSearch.query ? `"${webSearch.query}"` : null;
    return {
      label: isRunning ? t('Searching the web') : t('Searched the web'),
      lead: <CardLeadIcon icon={LuGlobe} />,
      summary: queryLabel,
      tooltip: webSearch.query || undefined,
      trailingMeta:
        webSearch.resultCount !== null ? (
          <span className="text-[0.625rem] tabular-nums text-agent-muted-foreground">
            {t('{count} results', { count: webSearch.resultCount })}
          </span>
        ) : undefined,
      renderBody: () => <WebSearchResultsView view={webSearch} />,
    };
  }

  const webFetch = parseWebFetchAction(action);
  if (webFetch) {
    return {
      label: isRunning ? t('Reading page') : t('Read page'),
      lead: <CardLeadIcon icon={LuGlobe} />,
      summary: webFetch.displayTarget,
      tooltip: webFetch.url ?? webFetch.displayTarget,
      renderBody: () => <WebFetchDetailsView view={webFetch} />,
    };
  }

  if (statusInfo.classifiedShell) {
    const classified = statusInfo.classifiedShell;
    if (classified.kind === 'list') {
      const target = classified.paths.join(', ');
      return {
        label: isRunning ? t('Listing files in') : t('Listed files in'),
        lead: <CardLeadIcon icon={LuFolderOpen} />,
        summary: target,
        tooltip: classified.rawCommand,
        summaryClassName: CODE_SUMMARY_CLASS,
        renderBody: () => <TerminalExecutionDetails action={action} />,
      };
    }
    if (classified.kind === 'read') {
      const target = classified.files.join(', ');
      return {
        label: isRunning ? t('Reading') : t('Read'),
        lead: <CardLeadIcon icon={LuFileText} />,
        summary: target,
        tooltip: classified.rawCommand,
        summaryClassName: CODE_SUMMARY_CLASS,
        renderBody: () => <TerminalExecutionDetails action={action} />,
      };
    }
    if (classified.kind === 'search') {
      const target = classified.query
        ? classified.path
          ? `${classified.query} (${classified.path})`
          : classified.query
        : classified.path ?? '.';
      return {
        label: isRunning ? t('Searching for') : t('Searched for'),
        lead: <CardLeadIcon icon={LuSearch} />,
        summary: target,
        tooltip: classified.rawCommand,
        summaryClassName: CODE_SUMMARY_CLASS,
        trailingMeta: statusInfo.benignNoMatch ? (
          <span className="text-[0.625rem] text-agent-muted-foreground">{t('no matches')}</span>
        ) : undefined,
        renderBody: () => <TerminalExecutionDetails action={action} />,
      };
    }
    const exitBadge =
      statusInfo.status === 'failed' &&
      statusInfo.terminal?.exitCode !== null &&
      statusInfo.terminal?.exitCode !== undefined ? (
        <span className="font-mono text-[0.625rem] text-rose-600 dark:text-rose-400">
          (exit {statusInfo.terminal.exitCode})
        </span>
      ) : undefined;
    const runText = classified.kind === 'run' ? classified.command : classified.rawCommand;
    return {
      label: isRunning ? t('Running') : t('Ran'),
      lead: <CardLeadIcon icon={LuTerminal} />,
      summary: runText || defaultSummary.summary,
      tooltip: defaultSummary.tooltip ?? classified.rawCommand,
      summaryClassName: CODE_SUMMARY_CLASS,
      trailingMeta: exitBadge,
      renderBody: () => <TerminalExecutionDetails action={action} />,
    };
  }

  const card = resolveActionCard(action);
  switch (card) {
    case 'terminal': {
      const term = parseTerminalExecution(action);
      const pkgBadge =
        term.packages && term.packages.length > 0 ? (
          <span
            data-testid="snippet-packages-badge"
            className="rounded bg-agent-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-agent-muted-foreground"
            title={term.packages.join(', ')}
          >
            +{term.packages.length === 1 ? term.packages[0] : `${term.packages[0]} +${term.packages.length - 1}`}
          </span>
        ) : null;
      return {
        label:
          action.tool === 'local_run_snippet'
            ? t('Run snippet')
            : action.tool === 'local_run_script'
              ? t('Run script')
              : isRunning
                ? t('Running')
                : t('Ran'),
        lead: (
          <CardLeadIcon
            icon={action.tool === 'local_run_snippet' ? LuFileCode : LuTerminal}
          />
        ),
        summary: defaultSummary.summary,
        tooltip: defaultSummary.tooltip,
        summaryClassName: CODE_SUMMARY_CLASS,
        trailingMeta: pkgBadge,
        renderBody: () => <TerminalExecutionDetails action={action} />,
      };
    }
    case 'read':
      return {
        label: isRunning ? t('Reading') : t('Read'),
        lead: <CardLeadIcon icon={LuFileText} />,
        summary: defaultSummary.summary,
        tooltip: defaultSummary.tooltip,
        summaryClassName: CODE_SUMMARY_CLASS,
        renderOutput: renderActionOutput,
      };
    case 'diff':
      return {
        label:
          action.tool === 'local_write_file' || action.tool === 'write_file'
            ? t('Wrote')
            : t('Edited'),
        lead: <CardLeadIcon icon={LuFilePen} />,
        summary: defaultSummary.summary,
        tooltip: defaultSummary.tooltip,
        summaryClassName: CODE_SUMMARY_CLASS,
        renderOutput: renderActionOutput,
      };
    case 'search':
      return {
        label: isRunning ? t('Searching for') : t('Searched for'),
        lead: <CardLeadIcon icon={LuSearch} />,
        summary: defaultSummary.summary,
        tooltip: defaultSummary.tooltip,
        summaryClassName: CODE_SUMMARY_CLASS,
        renderOutput: renderActionOutput,
      };
    default:
      return {
        summary: defaultSummary.summary,
        tooltip: defaultSummary.tooltip,
        renderOutput: renderActionOutput,
      };
  }
}

function inspectActivate(
  action: ExecutedAction,
  chatId: string | null | undefined,
  onInspectTask?: (task: InspectTaskInput) => void,
  child?: ChildInfo,
): { onActivate?: () => void; activateTitle?: string } {
  if (!chatId || !onInspectTask) return {};
  if (action.tool === 'delegate_subagent') {
    if (!child?.recordId) return {};
    const { task } = parseDelegateSubagent(action.arguments);
    return {
      onActivate: () =>
        onInspectTask({
          id: child.childId,
          chatId,
          recordId: child.recordId,
          live: child.status === 'running',
          title: task ?? t('Subagent task'),
        }),
      activateTitle: t('View subagent run'),
    };
  }
  const target = inspectableTaskFromAction(action.tool, action.arguments, action.result);
  if (!target) return {};
  return {
    onActivate: () => onInspectTask({ id: target.id, chatId, title: target.title }),
    activateTitle: t('View background run'),
  };
}

/** Pair each delegate_subagent row with its matching child lifecycle in appearance order. */
function delegationChildren(
  actions: readonly ExecutedAction[],
  children: readonly ChildInfo[],
): Map<number, ChildInfo> {
  const paired = new Map<number, ChildInfo>();
  if (children.length === 0) return paired;
  const taken = new Set<string>();
  actions.forEach((action, index) => {
    if (action.tool !== 'delegate_subagent') return;
    const match = matchChildForDelegation(
      parseDelegateSubagent(action.arguments),
      children,
      taken,
    );
    if (!match) return;
    taken.add(match.childId);
    paired.set(index, match);
  });
  return paired;
}

function renderDisplayRow({
  row,
  inTimeline,
  allActions,
  defaultExpanded,
  labels,
  agents,
  chatId,
  onInspectTask,
  childByIndex,
}: {
  row: DisplayActionRow<ExecutedAction>;
  inTimeline: boolean;
  allActions: readonly ExecutedAction[];
  defaultExpanded: boolean;
  labels: ToolExecutionCardLabels;
  agents: ReadonlyArray<Pick<LocalChatAgent, 'id' | 'slug' | 'name' | 'color'>>;
  chatId: string | null | undefined;
  onInspectTask?: (task: InspectTaskInput) => void;
  childByIndex: ReadonlyMap<number, ChildInfo>;
}) {
  if (row.kind === 'merged-read') {
    const joined = row.files.join(', ');
    const payload: ToolExecutionPayload = {
      id: `merged-read-${row.firstIndex}`,
      name: 'local_read_file',
      status: 'succeeded',
      summary: joined,
      args: null,
      output: null,
      error: null,
      durationMs: null,
      icon: null,
      expandable: true,
    };
    return (
      <ToolExecutionCard
        key={payload.id}
        payload={payload}
        defaultExpanded={defaultExpanded}
        variant={inTimeline ? 'ghost' : 'embedded'}
        compactStatus={!inTimeline}
        quietSuccess={inTimeline}
        labels={labels}
        label={t('Read')}
        lead={<CardLeadIcon icon={LuFileText} />}
        summaryClassName={CODE_SUMMARY_CLASS}
        summaryTitle={joined}
        renderBody={() => <MergedReadDetails actions={row.actions} />}
      />
    );
  }

  const { action, originalIndex } = row;
  const pres = resolveActionPresentation(action, agents, chatId);
  const inspect = inspectActivate(action, chatId, onInspectTask, childByIndex.get(originalIndex));
  const showSandbox = inTimeline
    ? shouldShowInlineSandboxPill(action)
    : shouldShowSandboxBadge(allActions, originalIndex);
  const inlineBadge =
    (showSandbox && action.sandbox) || action.approval ? (
      <>
        {showSandbox && action.sandbox ? <SandboxPill sandbox={action.sandbox} /> : null}
        {action.approval ? <ApprovalPill approval={action.approval} /> : null}
      </>
    ) : undefined;

  return (
    <ToolExecutionCard
      key={action.id ?? `${action.tool}-${originalIndex}`}
      payload={actionToTool(action, originalIndex, pres.summary)}
      defaultExpanded={defaultExpanded}
      variant={inTimeline ? 'ghost' : 'embedded'}
      compactStatus={!inTimeline}
      quietSuccess={inTimeline}
      labels={labels}
      label={pres.label}
      lead={pres.lead}
      badge={inlineBadge}
      trailingMeta={pres.trailingMeta}
      summaryClassName={pres.summaryClassName}
      summaryTitle={pres.tooltip}
      collapsedPreview={
        pres.collapsedPreview
          ? (controls) => pres.collapsedPreview!(controls, inTimeline)
          : undefined
      }
      renderBody={pres.renderBody}
      renderArgs={pres.renderArgs}
      renderOutput={pres.renderOutput ?? renderActionOutput}
      onActivate={inspect.onActivate}
      activateTitle={inspect.activateTitle}
      note={toolProgressNote(action, inTimeline)}
    />
  );
}

function TimelineFoldGroup({
  summary,
  isSearchOnly,
  defaultExpanded,
  children,
}: {
  summary: string;
  isSearchOnly: boolean;
  defaultExpanded: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultExpanded);
  return (
    <div className="space-y-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="tool-group-fold"
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-agent-muted-foreground transition-colors hover:bg-agent-muted/55 hover:text-agent-foreground"
      >
        {open ? (
          <LuChevronDown className="h-3 w-3 shrink-0" />
        ) : isSearchOnly ? (
          <LuSearch className="h-3 w-3 shrink-0" />
        ) : (
          <LuChevronRight className="h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{summary}</span>
      </button>
      {open ? (
        <div className="ml-3 space-y-0.5 border-l border-agent-border/50 pl-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** Inline tool rows for a mixed think→act timeline (no summary banner). */
export function ToolsFlow({
  actions,
  compact = false,
  defaultExpanded = false,
  agents = [],
  chatId = null,
  onInspectTask,
  orchestrationChildren = [],
  deliveredFilePaths = null,
}: ExecutedActionsCardProps) {
  if (!actions || actions.length === 0) return null;
  const expanded = filterRedundantPresentFiles(
    expandRunCodeActions(actions),
    deliveredFilePaths,
  );
  if (expanded.length === 0) return null;

  const childByIndex = delegationChildren(expanded, orchestrationChildren);
  const labels = localizedCardLabels();

  if (compact) {
    const segments = segmentTimelineToolRows(expanded);
    return (
      <div className="space-y-0.5" data-testid="tools-flow-ghost">
        {segments.map((segment, segIdx) => {
          if (segment.kind === 'fold-group') {
            return (
              <TimelineFoldGroup
                key={`fold-${segIdx}`}
                summary={segment.summary}
                isSearchOnly={segment.isSearchOnly}
                defaultExpanded={defaultExpanded}
              >
                {segment.rows.map((row) =>
                  renderDisplayRow({
                    row,
                    inTimeline: true,
                    allActions: expanded,
                    defaultExpanded,
                    labels,
                    agents,
                    chatId,
                    onInspectTask,
                    childByIndex,
                  }),
                )}
              </TimelineFoldGroup>
            );
          }
          return renderDisplayRow({
            row: segment.row,
            inTimeline: true,
            allActions: expanded,
            defaultExpanded,
            labels,
            agents,
            chatId,
            onInspectTask,
            childByIndex,
          });
        })}
      </div>
    );
  }

  return (
    <div className="my-2 overflow-hidden rounded-agent-md border border-agent-border bg-agent-canvas">
      {expanded.map((action, i) =>
        renderDisplayRow({
          row: { kind: 'single', action, originalIndex: i },
          inTimeline: false,
          allActions: expanded,
          defaultExpanded,
          labels,
          agents,
          chatId,
          onInspectTask,
          childByIndex,
        }),
      )}
    </div>
  );
}

export function ExecutedActionsCard({
  actions,
  defaultExpanded = false,
  agents = [],
  chatId = null,
  onInspectTask,
  orchestrationChildren = [],
  deliveredFilePaths = null,
}: ExecutedActionsCardProps) {
  if (!actions || actions.length === 0) return null;

  const expanded = filterRedundantPresentFiles(
    expandRunCodeActions(actions),
    deliveredFilePaths,
  );
  if (expanded.length === 0) return null;

  const childByIndex = delegationChildren(expanded, orchestrationChildren);
  const labels = localizedCardLabels();
  const successCount = expanded.filter((a) => deriveStatus(a) === 'succeeded').length;
  const failureCount = expanded.filter((a) => deriveStatus(a) === 'failed').length;
  const runningCount = expanded.filter((a) => deriveStatus(a) === 'running').length;

  return (
    <div className="my-1.5 overflow-hidden rounded-agent-md border border-agent-border bg-agent-canvas">
      <div className="flex items-center justify-between border-b border-agent-border bg-agent-muted/30 px-2.5 py-1">
        <div className="flex items-center gap-1.5 text-xs">
          {failureCount === 0 ? (
            <LuCircleCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <LuCircleX className="h-3.5 w-3.5 text-agent-destructive" />
          )}
          <span className="font-medium text-agent-foreground">
            {t('Ran {count} actions automatically', { count: expanded.length })}
          </span>
        </div>
        <span className="text-[0.6875rem] text-agent-muted-foreground">
          {runningCount > 0
            ? t('{count} running', { count: runningCount })
            : failureCount > 0
              ? t('{success} succeeded · {failed} failed', {
                  success: successCount,
                  failed: failureCount,
                })
              : t('All succeeded')}
        </span>
      </div>
      <div>
        {expanded.map((action, i) =>
          renderDisplayRow({
            row: { kind: 'single', action, originalIndex: i },
            inTimeline: false,
            allActions: expanded,
            defaultExpanded,
            labels,
            agents,
            chatId,
            onInspectTask,
            childByIndex,
          }),
        )}
      </div>
    </div>
  );
}

export default ExecutedActionsCard;
