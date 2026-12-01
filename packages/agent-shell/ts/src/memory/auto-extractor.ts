/**
 * Signal-gated post-turn automatic memory extractor (Phase 18 R3).
 *
 * Design invariants:
 * 1. Runs ONLY when `memory_permission_mode === 'auto'`, outside subagents and forks,
 *    and ONLY when the model did not already call `memory_propose` during the turn.
 * 2. Stage 1 (`hasMemorySignal`) is a zero-token local heuristic gate: ordinary turns
 *    without explicit durable preference cues or repeated-failure recovery return
 *    immediately with zero extra LLM calls.
 * 3. Stage 2 scrubs inputs with `SecretRedactor`, enforces a 15s timeout, passes current
 *    `MEMORY.md` to prevent semantic duplicates, and writes through `MemoryStore.proposeRefinement`
 *    so revoked-hash Tombstones, human-edit locks, and 16 KB capacity caps all apply.
 */
import { LOCAL_DEFAULT_PRINCIPAL, type Principal } from '../auth/index.js';
import { llmService, type LlmMessage } from '../llm/index.js';
import type { MemoryScopeKind } from '../storage/fde-types.js';
import { recordMidSessionMemoryDelta } from './injector.js';
import { MemoryStore, type MemoryPermissionMode } from './store.js';
import {
  MEMORY_PROPOSE_TOOL_NAME,
  summarizeMemoryContent,
  type SavedMemoryNoticeItem,
} from './tools.js';

const ZH_PREFERENCE_SIGNAL_RE =
  /记住|以后(?:都|一律|默认|不要|别|统一|改用)?|每次(?:都)?|默认(?:用|使用|采用|走)|统一(?:用|使用|采用|改为)|不要再|别再用|我偏好|我的习惯|请始终|永远不要/;

const EN_PREFERENCE_SIGNAL_RE =
  /\b(?:remember\s+(?:that|to)|always\s+use|never\s+use|from\s+now\s+on|default\s+to|i\s+prefer|my\s+preference\s+is|please\s+always|do\s+not\s+ever)\b/i;

const SECRET_LIKE_CONTENT_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,})\b|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/;

const MAX_EXTRACTED_CHARS = 400;
const USER_CLIP_CHARS = 1200;
const ASSISTANT_CLIP_CHARS = 1600;
const EXISTING_MEMORY_CLIP_CHARS = 1500;

const EXTRACTOR_SYSTEM_PROMPT = [
  'You extract at most ONE durable cross-session memory note from a completed user/assistant turn.',
  'Return ONLY a JSON object with no prose or markdown:',
  '{"shouldSave": boolean, "scope": "user" | "workspace", "content": string}',
  '',
  'Rules:',
  '- Set "shouldSave": true ONLY for durable user preferences, workflow/coding conventions, or non-obvious project troubleshooting lessons.',
  '- Set "shouldSave": false for one-off tasks, transient questions, greetings, secrets/API keys/tokens, or anything already covered by EXISTING MEMORY.',
  '- Choose "scope": "user" for personal habits/language/style across all projects; choose "scope": "workspace" for conventions/commands specific to this project.',
  '- Format "content" as a single concise bullet starting with "- " in the same language the user used (max 200 chars). Never include workspace file paths when scope is "user".',
].join('\n');

export type MemorySignalKind = 'explicit_preference' | 'failure_recovery' | null;

export function detectMemoryTurnSignal(input: {
  readonly userText: string;
  readonly assistantText: string;
  readonly completionStatus: string;
  readonly executedActions: ReadonlyArray<Record<string, unknown>>;
}): MemorySignalKind {
  if (input.completionStatus === 'cancelled' || input.completionStatus === 'failed') {
    return null;
  }
  const trimmedUser = input.userText.trim();
  if (!trimmedUser) return null;

  if (ZH_PREFERENCE_SIGNAL_RE.test(trimmedUser) || EN_PREFERENCE_SIGNAL_RE.test(trimmedUser)) {
    return 'explicit_preference';
  }

  if (input.completionStatus === 'completed' && input.assistantText.trim().length > 0) {
    const failuresByTool = new Map<string, number>();
    for (const action of input.executedActions) {
      const tool = typeof action.tool === 'string' ? action.tool : '';
      if (!tool) continue;
      const failed = action.success === false || (typeof action.error === 'string' && action.error.length > 0);
      if (failed) {
        const next = (failuresByTool.get(tool) ?? 0) + 1;
        if (next >= 2) return 'failure_recovery';
        failuresByTool.set(tool, next);
      }
    }
  }

  return null;
}

export interface AutoExtractMemoryOptions {
  readonly memoryStore: MemoryStore;
  readonly permissionMode?: MemoryPermissionMode;
  readonly chatId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly hasBoundProject?: boolean;
  readonly principal?: Principal;
  readonly isSubagent?: boolean;
  readonly isFork?: boolean;
  readonly userText: string;
  readonly assistantText: string;
  readonly completionStatus: string;
  readonly executedActions: ReadonlyArray<Record<string, unknown>>;
  readonly redactor?: {
    readonly hasSecrets: boolean;
    redactString(raw: string): string;
  } | null;
  readonly timeoutMs?: number;
  readonly generateFn?: (request: {
    messages: LlmMessage[];
    temperature?: number;
  }) => Promise<{ content?: string | null }>;
}

export interface AutoExtractMemoryResult {
  readonly triggered: boolean;
  readonly signal: MemorySignalKind;
  readonly saved: SavedMemoryNoticeItem[];
}

function clip(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}…`;
}

function parseExtractorJson(raw: string): {
  shouldSave: boolean;
  scope: 'user' | 'workspace';
  content: string;
} | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    if (parsed.shouldSave !== true) {
      return { shouldSave: false, scope: 'user', content: '' };
    }
    const scope: 'user' | 'workspace' = parsed.scope === 'workspace' ? 'workspace' : 'user';
    const rawContent = typeof parsed.content === 'string' ? parsed.content.trim() : '';
    if (!rawContent || rawContent.length > MAX_EXTRACTED_CHARS) return null;
    if (SECRET_LIKE_CONTENT_RE.test(rawContent)) return null;
    const normalized = rawContent.startsWith('- ') ? rawContent : `- ${rawContent.replace(/^[-*+]\s+/, '')}`;
    return { shouldSave: true, scope, content: normalized };
  } catch {
    return null;
  }
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('memory_auto_extract_timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function autoExtractTurnMemory(
  options: AutoExtractMemoryOptions,
): Promise<AutoExtractMemoryResult> {
  if (options.isSubagent || options.isFork) {
    return { triggered: false, signal: null, saved: [] };
  }

  const alreadyProposed = options.executedActions.some(
    (action) => action.tool === MEMORY_PROPOSE_TOOL_NAME && action.success !== false,
  );
  if (alreadyProposed) {
    return { triggered: false, signal: null, saved: [] };
  }

  const mode = options.permissionMode ?? (await options.memoryStore.getPermissionMode());
  if (mode !== 'auto') {
    return { triggered: false, signal: null, saved: [] };
  }

  const signal = detectMemoryTurnSignal({
    userText: options.userText,
    assistantText: options.assistantText,
    completionStatus: options.completionStatus,
    executedActions: options.executedActions,
  });
  if (!signal) {
    return { triggered: false, signal: null, saved: [] };
  }

  const principal = options.principal ?? LOCAL_DEFAULT_PRINCIPAL;
  const workspaceId = options.workspaceId || 'default';
  const safeUser = options.redactor?.hasSecrets
    ? options.redactor.redactString(options.userText)
    : options.userText;
  const safeAssistant = options.redactor?.hasSecrets
    ? options.redactor.redactString(options.assistantText)
    : options.assistantText;

  const [userDoc, workspaceDoc] = await Promise.all([
    options.memoryStore.readDocument({ scope: 'user', scopeId: principal.id, principal }),
    options.memoryStore.readDocument({ scope: 'workspace', scopeId: workspaceId, principal }),
  ]);

  const existingSummary = [
    userDoc.contentMarkdown.trim()
      ? `[Personal]\n${clip(userDoc.contentMarkdown, EXISTING_MEMORY_CLIP_CHARS)}`
      : '',
    workspaceDoc.contentMarkdown.trim()
      ? `[Workspace]\n${clip(workspaceDoc.contentMarkdown, EXISTING_MEMORY_CLIP_CHARS)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const toolFailuresSummary = options.executedActions
    .filter((a) => a.success === false || (typeof a.error === 'string' && a.error.length > 0))
    .slice(0, 4)
    .map((a) => `${String(a.tool ?? 'tool')}: ${clip(String(a.error ?? 'failed'), 160)}`)
    .join('\n');

  const userPromptParts = [
    `SIGNAL: ${signal}`,
    `PROJECT_BOUND: ${options.hasBoundProject ? 'yes' : 'no'}`,
    `EXISTING MEMORY:\n${existingSummary || '(empty)'}`,
    `USER MESSAGE:\n${clip(safeUser, USER_CLIP_CHARS)}`,
    `ASSISTANT REPLY:\n${clip(safeAssistant, ASSISTANT_CLIP_CHARS)}`,
  ];
  if (toolFailuresSummary) {
    userPromptParts.push(`RECOVERED TOOL FAILURES:\n${toolFailuresSummary}`);
  }

  const generate = options.generateFn ?? ((req) => llmService.generate(req));
  const timeoutMs = options.timeoutMs ?? 15_000;

  let rawOutput = '';
  try {
    const response = await runWithTimeout(
      generate({
        messages: [
          { role: 'system', content: EXTRACTOR_SYSTEM_PROMPT },
          { role: 'user', content: userPromptParts.join('\n\n') },
        ],
        temperature: 0.1,
      }),
      timeoutMs,
    );
    rawOutput = response.content ?? '';
  } catch {
    return { triggered: true, signal, saved: [] };
  }

  const parsed = parseExtractorJson(rawOutput);
  if (!parsed || !parsed.shouldSave) {
    return { triggered: true, signal, saved: [] };
  }

  const finalScope: MemoryScopeKind =
    parsed.scope === 'workspace' && !options.hasBoundProject ? 'user' : parsed.scope;
  const scopeId = finalScope === 'workspace' ? workspaceId : principal.id;
  const finalContent = options.redactor?.hasSecrets
    ? options.redactor.redactString(parsed.content)
    : parsed.content;

  try {
    const res = await options.memoryStore.proposeRefinement({
      scope: finalScope,
      scopeId,
      principal,
      content: finalContent,
      evidence: {
        chatId: options.chatId,
        turnId: options.turnId,
      },
    });
    if (!res.accepted) {
      return { triggered: true, signal, saved: [] };
    }
    recordMidSessionMemoryDelta(
      options.chatId,
      `saved ${finalScope} paragraph ${res.meta.id}`,
    );
    return {
      triggered: true,
      signal,
      saved: [
        {
          refinementId: res.meta.id,
          scope: finalScope,
          scopeId,
          summary: summarizeMemoryContent(finalContent) || res.meta.id,
        },
      ],
    };
  } catch {
    return { triggered: true, signal, saved: [] };
  }
}
