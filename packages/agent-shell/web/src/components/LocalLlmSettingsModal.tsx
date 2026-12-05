import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { LuX } from 'react-icons/lu';
import type { LlmSettingsDocument } from '@/lib/local-api';
import {
  LlmSettingsPanel,
  type LlmSaveUi,
  type LlmSettingsPanelHandle,
} from '@/components/settings/LlmSettingsPanel';
import { SettingsSaveButton } from '@/components/settings/SettingsSaveButton';
import { t } from '@/i18n';

interface LocalLlmSettingsModalProps {
  open: boolean;
  onClose: () => void;
  onSaved?: (document: LlmSettingsDocument) => void;
  /** Optional contextual notice rendered above the settings form (e.g. pre-send intercept prompt). */
  notice?: ReactNode;
  title?: string;
  /** Collapse advanced parameters so Provider / URL / API Key / Model / Save stay above the fold. */
  collapseAdvanced?: boolean;
  /** Open this connection. `default` opens the default connection. Omitted opens the list. */
  initialConnectionId?: string;
  /** Put the cursor in the API key field once the detail form is ready. */
  focusKey?: boolean;
}

/**
 * 输入区齿轮的快捷入口：弹窗只承载本地模型表单。
 * 侧栏「设置」走 `/settings` 页（模型 + 洞察 / 遥测 / 用量 / 搜索 / 安全）。
 */
export function LocalLlmSettingsModal({ open, ...props }: LocalLlmSettingsModalProps) {
  return open && typeof document !== 'undefined' ? <OpenLlmSettingsModal {...props} /> : null;
}

function OpenLlmSettingsModal({
  onClose,
  onSaved,
  notice,
  title = t('Local model settings'),
  collapseAdvanced = false,
  initialConnectionId,
  focusKey = false,
}: Omit<LocalLlmSettingsModalProps, 'open'>) {
  const panelRef = useRef<LlmSettingsPanelHandle | null>(null);
  const [saveUi, setSaveUi] = useState<LlmSaveUi>({
    saving: false,
    savedOk: false,
    loading: true,
    detail: Boolean(initialConnectionId),
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // An authentication failure opens this modal specifically to fix the key,
  // so put the cursor there instead of at the top of a form the reader then
  // has to scan.
  //
  // It goes through the panel's handle rather than a document query: the panel
  // owns the field, mounts it asynchronously once settings load, and knows when
  // it is actually focusable. Polling the DOM found an element that had already
  // been replaced by a re-render, so the focus call landed on a detached node.
  useEffect(() => {
    if (!focusKey) return;
    let cancelled = false;
    let timer: number | undefined;
    const tryFocus = () => {
      if (cancelled) return;
      // 用户已经开始在别处输入时不要抢焦点。
      const active = document.activeElement;
      const userTyping =
        active instanceof HTMLElement &&
        active !== document.body &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable);
      if (userTyping) return;
      if (panelRef.current?.focusApiKey()) return;
      timer = window.setTimeout(tryFocus, 50);
    };
    tryFocus();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [focusKey]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onMouseDown={(e) => {
        // 只认点在遮罩上的按下。面板内拖选/下拉选项后在阴影上弹起，
        // 合成 click 会落到遮罩，不能当关闭。
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="llm-settings-dialog"
    >
      <div
        className="flex h-[560px] max-h-[90vh] w-[540px] max-w-[92vw] flex-col overflow-hidden rounded-agent-lg border border-agent-border bg-agent-canvas shadow-2xl animate-fade-in"
      >
        <div className="flex h-9 flex-shrink-0 items-center justify-between border-b border-agent-border px-3">
          <h2 className="text-xs font-semibold text-agent-foreground">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-1 text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
            aria-label={t('Close')}
          >
            <LuX className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-3">
          {notice ? <div className="mb-3">{notice}</div> : null}
          <LlmSettingsPanel
            ref={panelRef}
            onSaved={onSaved}
            showFooterSave={false}
            onSaveUiChange={setSaveUi}
            collapseAdvanced={collapseAdvanced}
            initialConnectionId={initialConnectionId}
            openDefaultDetail={initialConnectionId === 'default'}
            focusKey={focusKey}
          />
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-agent-border bg-agent-muted/10 px-3 py-2">
          <button
            type="button"
            onClick={onClose}
            className="h-7 rounded-full px-3 text-xs font-medium text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
          >
            {saveUi.detail ? t('Cancel') : t('Close')}
          </button>
          {saveUi.detail && (
            <SettingsSaveButton
              testId="llm-settings-save"
              saving={saveUi.saving}
              savedOk={saveUi.savedOk}
              disabled={saveUi.saving || saveUi.loading}
              onClick={() => void panelRef.current?.save()}
            />
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
