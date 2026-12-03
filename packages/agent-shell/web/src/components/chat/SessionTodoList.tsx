import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  LuCircle,
  LuCircleCheck,
  LuCircleDot,
  LuChevronDown,
  LuListChecks,
  LuLoaderCircle,
} from 'react-icons/lu';
import { t } from '@/i18n';
import {
  summarizeTodos,
  type SessionTodo,
  type TodoStatus,
} from './todo-list-model';

function StatusIcon({
  status,
  className,
}: {
  status: TodoStatus;
  className?: string;
}) {
  const cls = ['h-3.5 w-3.5 shrink-0', className].filter(Boolean).join(' ');
  if (status === 'completed') {
    return <LuCircleCheck className={`${cls} text-emerald-600 dark:text-emerald-400`} />;
  }
  if (status === 'in_progress') {
    return <LuCircleDot className={`${cls} text-blue-600 dark:text-blue-400`} />;
  }
  return <LuCircle className={`${cls} text-agent-muted-foreground/70`} />;
}

export function currentTodoStep(todos: SessionTodo[]): SessionTodo | null {
  return (
    todos.find((todo) => todo.status === 'in_progress') ??
    todos.find((todo) => todo.status === 'pending') ??
    todos[todos.length - 1] ??
    null
  );
}

export function todoProgressCopy(todos: SessionTodo[]): string {
  const summary = summarizeTodos(todos);
  if (summary.total === 0) return '';
  if (summary.completed === summary.total) {
    return `${summary.completed}/${summary.total}`;
  }
  const currentIndex = todos.findIndex((todo) => todo.status === 'in_progress');
  const step =
    currentIndex >= 0 ? currentIndex + 1 : Math.min(summary.completed + 1, summary.total);
  return `${step}/${summary.total}`;
}

export function TodoItems({
  todos,
  compact = false,
}: {
  todos: SessionTodo[];
  compact?: boolean;
}) {
  return (
    <ol
      className={`m-0 list-none ${compact ? 'max-h-52 space-y-1.5 overflow-y-auto px-3 py-2' : 'space-y-1 px-2.5 py-1.5'}`}
    >
      {todos.map((todo) => {
        const done = todo.status === 'completed';
        const active = todo.status === 'in_progress';
        return (
          <li
            key={todo.id}
            data-testid={`todo-item-${todo.id}`}
            data-status={todo.status}
            className="flex items-start gap-2 text-[0.6875rem] leading-relaxed"
          >
            <StatusIcon status={todo.status} className="mt-[2px]" />
            <span
              className={
                done
                  ? 'text-agent-muted-foreground line-through'
                  : active
                    ? 'font-medium text-agent-foreground'
                    : 'text-agent-muted-foreground/85'
              }
            >
              {todo.content}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export interface TurnTodoStripProps {
  todos: SessionTodo[];
  /** When false, renders standalone rounded corners (e.g. isolated tests). Defaults to true. */
  attachedTop?: boolean;
}

/**
 * Compact 28px single-line progress strip attached directly beneath the turn's
 * sticky user prompt card. Always defaults to collapsed so streaming output is
 * never occluded; clicking opens a downward step list dismissed via Escape or
 * outside pointerdown in any status.
 */
export function TurnTodoStrip({
  todos,
  attachedTop = true,
}: TurnTodoStripProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);

  const current = useMemo(() => currentTodoStep(todos), [todos]);
  const progressLabel = useMemo(() => todoProgressCopy(todos), [todos]);
  const hasActive = useMemo(
    () => todos.some((todo) => todo.status === 'in_progress'),
    [todos],
  );
  const isAllCompleted = useMemo(() => {
    const summary = summarizeTodos(todos);
    return summary.total > 0 && summary.completed === summary.total;
  }, [todos]);

  useEffect(() => {
    if (!expanded) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setExpanded(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [expanded]);

  const shapeClass = attachedTop
    ? 'rounded-b-agent-lg border border-t-0 border-agent-border/80'
    : 'rounded-agent-lg border border-agent-border/80';

  const toneClass = isAllCompleted
    ? 'bg-emerald-500/[0.06] text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/[0.10]'
    : hasActive
      ? 'bg-blue-500/[0.06] text-blue-700 dark:text-blue-300 hover:bg-blue-500/[0.11]'
      : 'bg-agent-canvas/90 text-agent-muted-foreground hover:bg-agent-muted/60 hover:text-agent-foreground';

  return (
    <div
      ref={containerRef}
      className="relative w-full"
      data-testid="session-todo-list"
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        title={expanded ? t('Hide task steps') : t('Show task steps')}
        className={`flex h-7 w-full cursor-pointer items-center gap-2 px-3 text-left text-[0.6875rem] select-none transition-colors ${shapeClass} ${toneClass}`}
      >
        {isAllCompleted ? (
          <LuCircleCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : hasActive ? (
          <LuLoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400" />
        ) : (
          <LuListChecks className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">
          {isAllCompleted
            ? t('All tasks completed')
            : (current?.content ?? t('Task list'))}
        </span>
        {progressLabel ? (
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[0.625rem] font-medium tabular-nums leading-none ${
              isAllCompleted
                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : hasActive
                  ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                  : 'bg-agent-muted text-agent-muted-foreground'
            }`}
            data-testid="todo-progress"
          >
            {progressLabel}
          </span>
        ) : null}
        <LuChevronDown
          className={`h-3 w-3 shrink-0 text-current transition-transform duration-200 ${
            expanded ? 'rotate-180' : ''
          }`}
        />
      </button>

      {expanded && (
        <div
          id={panelId}
          role="region"
          aria-label={t('Task list')}
          className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-agent-lg border border-agent-border bg-agent-canvas/98 shadow-lg backdrop-blur-md animate-in fade-in slide-in-from-top-1 duration-150"
        >
          <TodoItems todos={todos} compact />
        </div>
      )}
    </div>
  );
}

export const SessionTodoList = TurnTodoStrip;

export default TurnTodoStrip;
