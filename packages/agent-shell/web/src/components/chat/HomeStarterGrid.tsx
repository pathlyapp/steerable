import { useRef, useState, type RefObject } from 'react';
import { getLocale, t } from '@/i18n';
import { isDemoMode } from '@/lib/demo-flag';
import { DEMO_STARTER_PROMPTS_EN, DEMO_STARTER_PROMPTS_ZH } from '@/lib/demo-playbook';
import { getWebChatModes } from '@/lib/host-tools';
import { getPackHomeStarters, type PackStarterPromptContribution } from '@/packs/registry';
import type { ChatInputHandle, ChatMode } from './ChatInput';

function defaultStarters(): readonly PackStarterPromptContribution[] {
  return [
    {
      id: 'project', title: t('Explore a project'),
      prompt: t('Explain how this project is organized and where to start with [the change I want to make].'),
      promptProjectFolder: true,
    },
    {
      id: 'plan', title: t('Plan a task'),
      prompt: t('Help me plan [my goal]. List the steps and any questions we should resolve first.'),
      mode: 'plan',
    },
    {
      id: 'compare', title: t('Compare options'),
      prompt: t('Compare [the options I am considering]. Explain the trade-offs and what would change your recommendation.'),
    },
    {
      id: 'write', title: t('Draft a document'),
      prompt: t('Turn these notes into a first draft for [my audience and purpose].'),
    },
  ];
}

interface HomeStarterGridProps {
  inputRef: RefObject<ChatInputHandle>;
  setInputValue: (update: (current: string) => string) => void;
  agents: readonly { id: string }[];
  onSelectAgent?: (id: string) => void | Promise<void>;
  onModeChange?: (mode: ChatMode) => void;
  onPickProjectFolder?: () => Promise<void>;
  onDemoSubmit: (prompt: string, mode?: ChatMode) => void | Promise<void>;
  disabled?: boolean;
}

export function HomeStarterGrid({
  inputRef, setInputValue, agents, onSelectAgent, onModeChange,
  onPickProjectFolder, onDemoSubmit, disabled,
}: HomeStarterGridProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const lastStarter = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function prefill(item: PackStarterPromptContribution) {
    setError(null);
    setBusy(true);
    try {
      inputRef.current?.flushPendingInput();
      if (item.promptProjectFolder && onPickProjectFolder) await onPickProjectFolder();
      if (!gridRef.current) return;
      const mode = item.mode === 'chat' ? 'agent' : item.mode;
      if (mode && getWebChatModes().includes(mode)) onModeChange?.(mode);
      if (item.agentId && agents.some(agent => agent.id === item.agentId)) {
        await onSelectAgent?.(item.agentId);
      }
      if (!gridRef.current) return;
      inputRef.current?.flushPendingInput();
      const previous = lastStarter.current;
      lastStarter.current = item.prompt;
      setInputValue(current => {
        if (!current.trim() || current === previous) return item.prompt;
        return `${current}\n\n${item.prompt}`;
      });
      requestAnimationFrame(() => {
        if (gridRef.current) inputRef.current?.focusTemplateSlot?.(item.prompt);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function demoCard(item: (typeof DEMO_STARTER_PROMPTS_EN)[number]) {
    return (
      <button
        key={item.id}
        type="button"
        data-testid="home-starter-card"
        disabled={disabled || busy}
        onClick={() => void onDemoSubmit(item.prompt, item.mode)}
        className="flex flex-col items-start gap-1 rounded-agent-md border border-agent-border bg-agent-canvas px-3 py-2.5 text-left hover:border-agent-foreground/40 hover:bg-agent-muted/60 disabled:opacity-60"
      >
        <span className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-agent-foreground">
          {item.title}
          <span className="shrink-0 rounded border border-agent-border px-1.5 py-0.5 text-[0.625rem] font-medium text-agent-muted-foreground">{item.tag}</span>
        </span>
        <span className="text-[0.6875rem] leading-relaxed text-agent-muted-foreground">{item.summary}</span>
      </button>
    );
  }

  if (isDemoMode()) {
    const prefersZh = getLocale().startsWith('zh') || (typeof navigator !== 'undefined' && /^zh/i.test(navigator.language));
    const starters = prefersZh ? DEMO_STARTER_PROMPTS_ZH : DEMO_STARTER_PROMPTS_EN;
    return (
      <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2" data-testid="demo-playbook-starters">
        {starters.map(demoCard)}
      </div>
    );
  }

  const packStarters = getPackHomeStarters();
  const starters = packStarters.length ? packStarters : defaultStarters();
  return (
    <div ref={gridRef} className="flex w-full flex-col items-start gap-2 px-2.5" data-testid="home-starter-grid">
      {starters.map(item => (
        <button
          key={item.id}
          type="button"
          data-testid="home-starter-card"
          disabled={disabled || busy}
          onClick={() => void prefill(item)}
          className="flex max-w-full items-center gap-2 rounded-full bg-agent-muted/60 px-3.5 py-2 text-left text-sm text-agent-foreground hover:bg-agent-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
        >
          {item.title}
          <span aria-hidden="true" className="shrink-0 text-agent-muted-foreground">↗</span>
        </button>
      ))}
      {error && <p className="text-xs text-agent-destructive" role="alert">{error}</p>}
    </div>
  );
}
