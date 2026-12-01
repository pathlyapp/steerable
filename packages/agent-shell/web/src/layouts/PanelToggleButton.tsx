import { LuPanelRight, LuPanelRightClose } from 'react-icons/lu';
import { t } from '@/i18n';

/**
 * 右侧整栏的开关。栏关着时放在对话标题栏，栏开着时放到右侧标签条最右，点一下收起。
 */
export function PanelToggleButton({
  pressed,
  hiddenTabCount = 0,
  hiddenActiveTitle = null,
  onClick,
}: {
  pressed: boolean;
  hiddenTabCount?: number;
  hiddenActiveTitle?: string | null;
  onClick: () => void;
}) {
  const showBadge = !pressed && hiddenTabCount > 0;
  const title = pressed
    ? t('Close {name}', { name: t('Panels') })
    : showBadge && hiddenActiveTitle
      ? t('Open preview ({title})', { title: hiddenActiveTitle })
      : t('Open {name}', { name: t('Panels') });

  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground ${
        pressed
          ? 'bg-agent-foreground/10 text-agent-foreground'
          : 'text-agent-muted-foreground'
      }`}
      title={title}
      aria-label={showBadge && hiddenActiveTitle ? title : t('Panels')}
      aria-pressed={pressed}
      data-testid="header-chat-panels"
    >
      {pressed ? (
        <LuPanelRightClose className="h-4 w-4" />
      ) : (
        <LuPanelRight className="h-4 w-4" />
      )}
      {showBadge && (
        <span
          className="pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-agent-accent ring-2 ring-agent-canvas"
          data-testid="header-chat-panels-badge"
          aria-hidden="true"
        />
      )}
    </button>
  );
}
