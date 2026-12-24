import { useEffect, useRef, useState } from 'react';
import { LuChevronDown, LuFlag, LuShieldAlert, LuTriangleAlert } from 'react-icons/lu';
import {
  type ApprovalDecisionExtras,
  type ApprovalDecisionKind,
  type ApprovalPromptRequest,
} from '@/lib/host-bridge';
import { t } from '@/i18n';

/**
 * ApprovalPromptMenu — W4-1 & Phase 9 `outward` approval UI.
 *
 * Supports the 7-variant approval algebra for standard/egress/sandbox prompts
 * with a converged primary action bar + overflow scope menu, structured code
 * and command previews, honest sandbox boundary messaging, keyboard shortcuts,
 * and single-invocation confirmation for `checkpoint === 'outward'` (hiding
 * session/always options and placing initial keyboard focus on Reject).
 */

const MODE_LABEL: Record<string, string> = {
  read: 'Read only',
  safe_write: 'Write',
  destructive: 'Dangerous',
  other: 'Other',
};

/** Tools wrapped by `SandboxedToolExecutor` when the workspace sandbox is active. */
const SANDBOXED_SHELL_TOOLS = new Set(['bash', 'shell', 'local_exec_shell', 'pwsh']);
const SNIPPET_TOOLS = new Set(['local_run_snippet', 'run_code']);

type ArgumentPreview =
  | {
      kind: 'snippet';
      language: string;
      packages: string[];
      cwd: string;
      code: string;
    }
  | {
      kind: 'command';
      command: string;
      cwd: string;
    }
  | {
      kind: 'file';
      path: string;
      body: string;
    }
  | {
      kind: 'text';
      text: string;
    };

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

function formatSnippetLanguage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'python' || lower === 'py') return 'Python';
  if (lower === 'node' || lower === 'javascript' || lower === 'js') return 'Node.js';
  return trimmed;
}

function extractStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function buildArgumentPreview(
  toolName: string,
  args: Record<string, unknown>,
): ArgumentPreview {
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';

  if (
    SNIPPET_TOOLS.has(toolName) ||
    (typeof args.code === 'string' && args.code.length > 0)
  ) {
    const packages = [
      ...extractStringList(args.pipPackages),
      ...extractStringList(args.npmPackages),
    ];
    return {
      kind: 'snippet',
      language: formatSnippetLanguage(args.language),
      packages,
      cwd,
      code: truncateText(typeof args.code === 'string' ? args.code : '', 2000),
    };
  }

  const command =
    typeof args.command === 'string' && args.command.length > 0
      ? args.command
      : typeof args.cmd === 'string' && args.cmd.length > 0
        ? args.cmd
        : '';
  if (command) {
    return {
      kind: 'command',
      command: truncateText(command, 600),
      cwd,
    };
  }

  const filePath =
    typeof args.path === 'string' && args.path.length > 0
      ? args.path
      : typeof args.file_path === 'string' && args.file_path.length > 0
        ? args.file_path
        : typeof args.file === 'string' && args.file.length > 0
          ? args.file
          : '';
  if (filePath) {
    const rawBody =
      typeof args.content === 'string' && args.content.length > 0
        ? args.content
        : typeof args.new_string === 'string' && args.new_string.length > 0
          ? args.new_string
          : '';
    return {
      kind: 'file',
      path: truncateText(filePath, 300),
      body: rawBody ? truncateText(rawBody, 600) : '',
    };
  }

  for (const key of ['url', 'target', 'query', 'content']) {
    const v = args[key];
    if (typeof v === 'string' && v.length > 0) {
      return { kind: 'text', text: truncateText(v, 400) };
    }
  }

  if (Object.keys(args).length === 0) {
    return { kind: 'text', text: '' };
  }
  return {
    kind: 'text',
    text: truncateText(JSON.stringify(args, null, 2), 600),
  };
}

function ArgumentPreviewBox({ preview }: { preview: ArgumentPreview }) {
  switch (preview.kind) {
    case 'snippet':
      return (
        <div className="overflow-hidden rounded-agent-md border border-agent-border/70 bg-agent-muted/40">
          {(preview.language || preview.packages.length > 0 || preview.cwd) && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-agent-border/60 bg-agent-muted/60 px-2.5 py-1 text-[0.6875rem]">
              {preview.language && (
                <span className="font-medium text-agent-foreground">{preview.language}</span>
              )}
              {preview.packages.length > 0 && (
                <span
                  className="rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-amber-900 dark:text-amber-200"
                  data-testid="approval-snippet-packages"
                >
                  {t('Install packages: {packages}', {
                    packages: preview.packages.join(', '),
                  })}
                </span>
              )}
              {preview.cwd && (
                <span className="font-mono text-agent-muted-foreground">cwd: {preview.cwd}</span>
              )}
            </div>
          )}
          <pre className="whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs leading-relaxed text-agent-foreground">
            {preview.code}
          </pre>
        </div>
      );
    case 'command':
      return (
        <div className="overflow-hidden rounded-agent-md border border-agent-border/70 bg-agent-muted/40">
          <pre className="whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs leading-relaxed text-agent-foreground">
            <span className="select-none text-agent-muted-foreground">$ </span>
            <span>{preview.command}</span>
          </pre>
          {preview.cwd && (
            <div className="border-t border-agent-border/60 px-3 py-1 font-mono text-[0.6875rem] text-agent-muted-foreground">
              cwd: {preview.cwd}
            </div>
          )}
        </div>
      );
    case 'file':
      return (
        <div className="overflow-hidden rounded-agent-md border border-agent-border/70 bg-agent-muted/40">
          <div className="break-all px-3 py-1.5 font-mono text-xs text-agent-foreground">
            {preview.path}
          </div>
          {preview.body && (
            <pre className="whitespace-pre-wrap break-words border-t border-agent-border/60 px-3 py-2 font-mono text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
              {preview.body}
            </pre>
          )}
        </div>
      );
    case 'text':
      return preview.text ? (
        <pre className="whitespace-pre-wrap break-words rounded-agent-md border border-agent-border/70 bg-agent-muted/40 px-3 py-2 font-mono text-xs leading-relaxed text-agent-foreground">
          {preview.text}
        </pre>
      ) : null;
  }
}

function categoryName(label: string): string {
  return t(label);
}

export function ApprovalPromptMenu({
  request: current,
  pendingCount,
  onDecide,
}: {
  request: ApprovalPromptRequest;
  pendingCount: number;
  onDecide: (kind: ApprovalDecisionKind, extras?: ApprovalDecisionExtras) => void;
}) {
  const isOutward = current.checkpoint === 'outward';
  const destructive = current.mode === 'destructive';
  const isEgress = current.category === 'network_egress';
  const isSandboxEscalation = current.category === 'sandbox_escalation';
  const isBrowser = current.category === 'browser';
  const isSnippet = SNIPPET_TOOLS.has(current.toolName);
  const isSandboxedShell = SANDBOXED_SHELL_TOOLS.has(current.toolName);
  const sandboxOff = current.sandboxEnforced === false;
  const isDangerous = typeof current.dangerousReason === 'string' && current.dangerousReason.length > 0;
  const folderGrant = current.suggestedDirectoryGrant;
  const commandPrefix = current.suggestedCommandPrefix;

  const [moreOpen, setMoreOpen] = useState(false);
  const allowOnceRef = useRef<HTMLButtonElement | null>(null);
  const denyOnceRef = useRef<HTMLButtonElement | null>(null);
  const outwardRejectRef = useRef<HTMLButtonElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setMoreOpen(false);
    if (isOutward) {
      outwardRejectRef.current?.focus();
    } else if (isEgress || isDangerous) {
      denyOnceRef.current?.focus();
    } else {
      allowOnceRef.current?.focus();
    }
  }, [isOutward, isEgress, isDangerous, current.requestId]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [moreOpen]);

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
        )
      ) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (moreOpen) {
          setMoreOpen(false);
          moreButtonRef.current?.focus();
          return;
        }
        onDecide('deny_once');
        return;
      }
      if (e.key === 'Enter' && e.shiftKey && !isOutward && !isEgress && !isDangerous && !moreOpen && !e.repeat) {
        e.preventDefault();
        if (folderGrant) onDecide('allow_once', { grantDirectory: folderGrant });
        else onDecide('allow_for_session');
        return;
      }
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !isOutward &&
        !isEgress &&
        !isDangerous &&
        !moreOpen &&
        !e.repeat &&
        !target?.closest('button, a[href], [role="button"], [role="menuitem"]')
      ) {
        e.preventDefault();
        onDecide('allow_once');
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [isOutward, isEgress, isDangerous, folderGrant, moreOpen, current.requestId, onDecide]);

  const outsideWorkspace =
    current.outsideWorkspace === true &&
    !isOutward &&
    !isEgress &&
    !isSandboxEscalation &&
    !isBrowser &&
    !sandboxOff;
  const cwd = typeof current.arguments.cwd === 'string' ? current.arguments.cwd : '';
  const egressHost =
    typeof current.arguments.host === 'string' ? current.arguments.host : '';
  const egressPort =
    typeof current.arguments.port === 'number' ? current.arguments.port : null;

  const preview = buildArgumentPreview(current.toolName, current.arguments);
  const shownPreview =
    preview.kind === 'snippet' && current.missingPackages
      ? { ...preview, packages: current.missingPackages }
      : preview;
  const missingPackages = current.missingPackages?.filter((item) => item.trim().length > 0) ?? [];
  const sharedCategory =
    current.category !== current.toolName && current.categoryLabel
      ? categoryName(current.categoryLabel)
      : undefined;
  const sessionAllowLabel = sharedCategory
    ? t('Allow {category} for this chat', { category: sharedCategory })
    : t('Allow for this chat');
  const alwaysAllowLabel = sharedCategory
    ? t('Always allow {category}', { category: sharedCategory })
    : t('Always allow');

  return (
    <div
      className={`rounded-agent-lg border bg-agent-canvas text-xs text-agent-foreground shadow-xl ${
        isDangerous ? 'border-rose-500/40' : 'border-agent-border'
      }`}
      data-testid="approval-composer"
    >
      <div
        className={`flex items-center gap-2 rounded-t-agent-lg border-b px-3 py-2 ${
          isOutward || isDangerous
            ? 'border-rose-500/30 bg-rose-500/10'
            : 'border-agent-border'
        }`}
      >
        {isOutward ? (
          <LuFlag className="h-4 w-4 shrink-0 text-agent-destructive" aria-hidden="true" />
        ) : isDangerous || destructive ? (
          <LuTriangleAlert className="h-4 w-4 shrink-0 text-agent-destructive" />
        ) : (
          <LuShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-agent-foreground">
            {isOutward ? (
              <span data-testid="approval-outward-badge">
                {t('Outward submission · manual confirmation required every time')}
                <span className="mx-1 font-mono">{current.toolName}</span>
              </span>
            ) : isDangerous ? (
              <span data-testid="approval-dangerous-badge">
                {t('Destructive command · confirm before running')}
                <span className="mx-1 font-mono">{current.toolName}</span>
              </span>
            ) : folderGrant ? (
              <>
                {t('Agent requests access outside the workspace')}
                <span className="mx-1 font-mono">{current.toolName}</span>
                {current.categoryLabel ? (
                  <span className="text-agent-muted-foreground">
                    {t('({category})', { category: categoryName(current.categoryLabel) })}
                  </span>
                ) : null}
              </>
            ) : isSnippet && missingPackages.length > 0 ? (
              <>
                {t('Agent requests to install packages and run code')}
                <span className="mx-1 font-mono">{current.toolName}</span>
              </>
            ) : isEgress ? (
              <>
                {t('Agent requests internet access')}
                <span className="mx-1 font-mono">
                  {egressHost}
                  {egressPort !== null ? `:${egressPort}` : ''}
                </span>
                {current.categoryLabel ? (
                  <span className="text-agent-muted-foreground">
                    {t('({category})', { category: categoryName(current.categoryLabel) })}
                  </span>
                ) : null}
              </>
            ) : isSandboxEscalation ? (
              <>
                {t('Agent requests to run a command outside the workspace')}
                {current.categoryLabel ? (
                  <span className="ml-1 text-agent-muted-foreground">
                    {t('({category})', { category: categoryName(current.categoryLabel) })}
                  </span>
                ) : null}
              </>
            ) : isBrowser && current.toolName === 'browser_navigate' ? (
              <>
                {t('Agent requests to open a page')}
                <span className="mx-1 font-mono">{current.toolName}</span>
                {current.categoryLabel ? (
                  <span className="text-agent-muted-foreground">
                    {t('({category})', { category: categoryName(current.categoryLabel) })}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                {t('Agent requests to run')}
                <span className="mx-1 font-mono">{current.toolName}</span>
                <span className="text-agent-muted-foreground">
                  {isSnippet
                    ? t('({category})', { category: t('Run snippet') })
                    : current.categoryLabel
                      ? t('({category})', { category: categoryName(current.categoryLabel) })
                      : t('({mode} action)', {
                          mode: MODE_LABEL[current.mode]
                            ? t(MODE_LABEL[current.mode])
                            : current.mode,
                        })}
                </span>
              </>
            )}
          </div>
          {pendingCount > 0 && (
            <div className="mt-0.5 text-[0.6875rem] text-agent-muted-foreground">
              {t('{count} more awaiting approval', { count: pendingCount })}
            </div>
          )}
        </div>
      </div>

      <div className="max-h-48 overflow-auto px-3 py-2">
        <ArgumentPreviewBox preview={shownPreview} />
        {isOutward ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {t(
              'This action submits data to an external system or modifies authoritative records. Session and permanent auto-allow grants are disabled.',
            )}
          </p>
        ) : isEgress ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {t(
              'This domain is not on the egress allowlist. Check the full spelling before allowing it (lookalike domains often use similar spellings, such as cdn.jsdelivr.net.evil.com). Allowing it applies only to this chat. To allow it permanently, add the domain to the egress allowlist in Settings.',
            )}
          </p>
        ) : isSandboxEscalation ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {t(
              'The workspace sandbox blocked this command. Allowing it retries only this command, without limiting where it can write.',
            )}
          </p>
        ) : isBrowser ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {t(
              'Opening pages, clicking, filling, and pressing keys act on that site and can send information off this computer. Scrolling, reading, and screenshots do not need approval.',
            )}
          </p>
        ) : isDangerous ? (
          <p
            className="mt-2 text-[0.6875rem] leading-relaxed text-agent-destructive"
            data-testid="approval-dangerous-reason"
          >
            {t('This command can delete or overwrite data: {reason}', {
              reason: current.dangerousReason ?? '',
            })}
          </p>
        ) : folderGrant ? (
          <p
            className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground"
            data-testid="approval-folder-grant"
          >
            {t('Target folder: {dir}', { dir: folderGrant })}
          </p>
        ) : missingPackages.length > 0 ? (
          <p
            className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground"
            data-testid="approval-missing-packages"
          >
            {t('Needs a new package: {packages}', {
              packages: missingPackages.join(', '),
            })}
          </p>
        ) : outsideWorkspace ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {current.outsideWorkspaceKind === 'workspace'
              ? cwd
                ? t(
                    'The command runs in the sandbox. Working directory {cwd} is outside this chat workspace, so writes there are blocked.',
                    { cwd },
                  )
                : t(
                    'The command runs in the sandbox. Its working directory is outside this chat workspace, so writes there are blocked.',
                  )
              : cwd
                ? t(
                    'The command runs in the sandbox. Working directory {cwd} is outside the project, so writes there are blocked. Add that directory as a project source folder when a write is required.',
                    { cwd },
                  )
                : t(
                    'The command runs in the sandbox. Its working directory is outside the project, so writes there are blocked. Add that directory as a project source folder when a write is required.',
                  )}
          </p>
        ) : isSnippet ? (
          <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
            {shownPreview.kind === 'snippet' && shownPreview.packages.length > 0
              ? sandboxOff
                ? t('Installs {packages} before running. The command sandbox is off.', {
                    packages: shownPreview.packages.join(', '),
                  })
                : t('Installs {packages} before running inside the workspace sandbox.', {
                    packages: shownPreview.packages.join(', '),
                  })
              : sandboxOff
                ? t('Runs with the local interpreter. The command sandbox is off.')
                : t('Runs inside the workspace sandbox.')}
          </p>
        ) : (
          <>
            {current.category !== current.toolName && (
              <p className="mt-2 text-[0.6875rem] text-agent-muted-foreground">
                {t(
                  'Saved category: {category} (a chat or always decision applies to every call in this category)',
                  { category: current.category },
                )}
              </p>
            )}
            {isSandboxedShell && !sandboxOff && (
              <p className="mt-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
                {t(
                  'Runs in the workspace sandbox. Writes outside it are blocked. To write outside, switch the sandbox to "Full access" and try again.',
                )}
              </p>
            )}
          </>
        )}
      </div>

      {isOutward ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-agent-lg border-t border-agent-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              ref={outwardRejectRef}
              type="button"
              data-testid="approval-deny_once"
              onClick={() => onDecide('deny_once')}
              className="rounded-agent-md border border-agent-border px-3 py-1.5 text-xs font-medium text-agent-foreground transition hover:bg-agent-muted"
            >
              {t('Reject this submission')}
            </button>
            <button
              type="button"
              data-testid="approval-abort"
              onClick={() => onDecide('abort')}
              className="rounded-agent-md bg-agent-destructive px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
            >
              {t('Abort this turn')}
            </button>
          </div>
          <button
            type="button"
            data-testid="approval-allow_once"
            onClick={() => onDecide('allow_once')}
            className="rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas transition hover:opacity-90"
          >
            {t('Approve this submission')}
          </button>
        </div>
      ) : (
        <div className="space-y-1.5 rounded-b-agent-lg border-t border-agent-border px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                ref={isDangerous ? undefined : allowOnceRef}
                type="button"
                data-testid="approval-allow_once"
                onClick={() => onDecide('allow_once')}
                className="rounded-agent-md bg-agent-foreground px-3 py-1.5 text-xs font-medium text-agent-canvas transition hover:opacity-90"
              >
                {t('Allow once')}
              </button>

              {!isDangerous && (
              <div
                ref={moreWrapRef}
                className="relative inline-flex rounded-agent-md border border-agent-border bg-agent-canvas"
              >
                <button
                  type="button"
                  data-testid={folderGrant ? 'approval-grant-directory' : 'approval-allow_for_session'}
                  onClick={() =>
                    folderGrant
                      ? onDecide('allow_once', { grantDirectory: folderGrant })
                      : onDecide('allow_for_session')
                  }
                  className="rounded-l-agent-md px-3 py-1.5 text-xs font-medium text-agent-foreground transition hover:bg-agent-muted"
                >
                  {folderGrant ? t('Allow this folder in this chat') : sessionAllowLabel}
                </button>
                <button
                  ref={moreButtonRef}
                  type="button"
                  data-testid="approval-more-options"
                  aria-label={t('More approval options')}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((prev) => !prev)}
                  className="inline-flex items-center justify-center rounded-r-agent-md border-l border-agent-border px-1.5 py-1.5 text-agent-muted-foreground transition hover:bg-agent-muted hover:text-agent-foreground"
                >
                  <LuChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>

                {moreOpen && (
                  <div
                    role="menu"
                    aria-label={t('More approval options')}
                    className="absolute bottom-full left-0 z-30 mb-1.5 w-64 overflow-hidden rounded-agent-md border border-agent-border bg-agent-canvas py-1 shadow-lg"
                  >
                    {folderGrant && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="approval-allow_for_session"
                        onClick={() => {
                          setMoreOpen(false);
                          onDecide('allow_for_session');
                        }}
                        className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition hover:bg-agent-muted"
                      >
                        <span className="text-xs font-medium text-agent-foreground">
                          {sessionAllowLabel}
                        </span>
                      </button>
                    )}
                    {commandPrefix && commandPrefix.length > 0 && !isEgress && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="approval-allow-prefix"
                        onClick={() => {
                          setMoreOpen(false);
                          onDecide('allow_once', {
                            amendment: { decision: 'allow', commandPrefix },
                          });
                        }}
                        className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition hover:bg-agent-muted"
                      >
                        <span className="text-xs font-medium text-agent-foreground">
                          {t('Always allow commands starting with {prefix}', {
                            prefix: commandPrefix.join(' '),
                          })}
                        </span>
                        <span className="text-[0.6875rem] leading-snug text-agent-muted-foreground">
                          {t('Saved on this computer and applies to matching commands in every chat')}
                        </span>
                      </button>
                    )}
                    {!isEgress && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="approval-allow_always"
                          onClick={() => {
                            setMoreOpen(false);
                            onDecide('allow_always');
                          }}
                          className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition hover:bg-agent-muted"
                        >
                          <span className="text-xs font-medium text-agent-foreground">
                            {alwaysAllowLabel}
                          </span>
                          <span className="text-[0.6875rem] leading-snug text-agent-muted-foreground">
                            {t('Saved on this computer and applies to every chat')}
                          </span>
                        </button>
                        <div className="my-1 border-t border-agent-border" role="separator" />
                      </>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="approval-deny_for_session"
                      onClick={() => {
                        setMoreOpen(false);
                        onDecide('deny_for_session');
                      }}
                      className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition hover:bg-agent-muted"
                    >
                      <span className="text-xs font-medium text-agent-foreground">
                        {t('Deny for this chat')}
                      </span>
                      <span className="text-[0.6875rem] leading-snug text-agent-muted-foreground">
                        {t('Automatically deny in this chat')}
                      </span>
                    </button>
                    {!isEgress && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="approval-deny_always"
                        onClick={() => {
                          setMoreOpen(false);
                          onDecide('deny_always');
                        }}
                        className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition hover:bg-rose-500/10"
                      >
                        <span className="text-xs font-medium text-agent-destructive">
                          {t('Always deny')}
                        </span>
                        <span className="text-[0.6875rem] leading-snug text-agent-muted-foreground">
                          {t('Block on this computer across every chat')}
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              )}

              <button
                ref={denyOnceRef}
                type="button"
                data-testid="approval-deny_once"
                onClick={() => onDecide('deny_once')}
                className="rounded-agent-md border border-agent-border px-3 py-1.5 text-xs font-medium text-agent-foreground transition hover:bg-agent-muted"
              >
                {t('Deny once')}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="hidden text-[0.6875rem] text-agent-muted-foreground sm:inline">
                {isEgress || isDangerous
                  ? t('Esc to deny')
                  : folderGrant
                    ? t('Enter to allow · Shift+Enter for this folder · Esc to deny')
                    : t('Enter to allow · Shift+Enter for this chat · Esc to deny')}
              </span>
              <button
                type="button"
                onClick={() => onDecide('abort')}
                className="shrink-0 rounded-agent-md px-2.5 py-1.5 text-xs font-medium text-agent-muted-foreground transition hover:bg-rose-500/10 hover:text-agent-destructive"
                data-testid="approval-abort"
              >
                {t('Abort this turn')}
              </button>
            </div>
          </div>

          {isEgress && (
            <p className="text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
              {t(
                'With no action for about 3 minutes, the request is denied and that network access fails.',
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export default ApprovalPromptMenu;
