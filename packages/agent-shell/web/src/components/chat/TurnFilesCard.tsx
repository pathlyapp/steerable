import { useContext, useEffect, useRef, useState } from 'react';
import {
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuCopy,
  LuDownload,
  LuExternalLink,
  LuEye,
  LuFile,
  LuFileDiff,
  LuFileSpreadsheet,
  LuFileText,
  LuFolderOpen,
  LuImage,
  LuLoaderCircle,
  LuPresentation,
  LuUndo2,
} from 'react-icons/lu';
import { CurrentMessageIdContext } from '@/lib/chat-mode-store';
import {
  findDeliverablePreviewer,
  subscribeDeliverablePreviewers,
} from '@/lib/file-preview-registry';
import { getLocalFileDownload, openLocalPath, revealLocalPath } from '@/lib/local-api';
import { saveBase64AsFile } from '@/lib/download';
import { hostToolChrome } from '@/lib/host-tools';
import { t } from '@/i18n';
import {
  formatFileSize,
  formatIntermediateDisplayPath,
  getDeliverableMeta,
  groupTurnFiles,
  splitTurnFilePath,
  type DeliverableFileMeta,
  type TurnFile,
} from './turn-files';

/**
 * TurnFilesCard — 回合产物文件展示（Codex 样式）。
 *
 * 拆分两层呈现：
 *   1. 最终文件（Deliverables）：如生成的表格、演示文稿、PDF、图片等，展示为独立卡片；
 *      若宿主已注册应用内预览器，主按钮展示「Preview」，外部应用打开收纳至更多菜单。
 *   2. 中间修改文件（Edited files）：纯代码回合展示为完整卡片；若本轮已有最终交付文件，
 *      则退化为单行无框轻折叠条，避免临时制件脚本与主交付物争抢视线。
 */

export interface ExecutedActionLike {
  tool?: string;
  arguments?: unknown;
  result?: unknown;
}

interface TurnFilesCardProps {
  files: TurnFile[];
  executedActions?: ExecutedActionLike[];
  /** 当前会话：浏览器模式下载回合产物必须带 chatId 交给后端做归属校验。 */
  chatId?: string | null;
  /** 可选文件级回滚回调；未提供时不渲染灰死按钮。 */
  onUndo?: () => void;
}

export function TurnFilesCard({ files, executedActions, chatId, onUndo }: TurnFilesCardProps) {
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [openError, setOpenError] = useState<{ path: string; message: string } | null>(null);
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{ path: string; message: string } | null>(null);
  const [, bumpPreviewRegistry] = useState(0);
  const messageId = useContext(CurrentMessageIdContext) ?? undefined;
  const allowOpenPath = hostToolChrome('local-fs');

  useEffect(() => subscribeDeliverablePreviewers(() => bumpPreviewRegistry((n) => n + 1)), []);

  const { deliverables, intermediates, totalAdditions, totalDeletions } = groupTurnFiles(
    files,
    executedActions,
  );

  if (deliverables.length === 0 && intermediates.length === 0) return null;

  const handleOpen = async (filePath: string) => {
    if (!allowOpenPath) return;
    if (openingPath) return;
    setOpeningPath(filePath);
    setOpenError(null);
    try {
      const result = await openLocalPath(filePath);
      if (!result.success) {
        setOpenError({ path: filePath, message: result.error || t('Could not open') });
      }
    } catch (err) {
      setOpenError({
        path: filePath,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setOpeningPath(null);
    }
  };

  const handleDownload = async (filePath: string) => {
    if (!chatId) {
      setDownloadError({ path: filePath, message: t('Chat is not ready for download') });
      return;
    }
    if (downloadingPath) return;
    setDownloadingPath(filePath);
    setDownloadError(null);
    try {
      const file = await getLocalFileDownload(chatId, filePath);
      saveBase64AsFile(file);
    } catch (err) {
      setDownloadError({
        path: filePath,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDownloadingPath(null);
    }
  };

  const handleReveal = async (filePath: string) => {
    if (!allowOpenPath || openingPath) return;
    setOpeningPath(filePath);
    setOpenError(null);
    try {
      const result = await revealLocalPath(filePath);
      if (!result.success) {
        setOpenError({
          path: filePath,
          message: result.error || t('Failed to open file'),
        });
      }
    } catch (err) {
      setOpenError({
        path: filePath,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setOpeningPath(null);
    }
  };

  return (
    <div className="select-none space-y-2" data-turn-files="">
      {/* 1. 最终文件卡片区 (Deliverables) */}
      {deliverables.length > 0 && (
        <div className="space-y-2" data-turn-deliverables="">
          {deliverables.map((file) => {
            const previewer = findDeliverablePreviewer(file.path);
            return (
              <DeliverableCard
                key={file.path}
                file={file}
                onPreview={
                  previewer
                    ? () =>
                        previewer.openPreview({
                          chatId: chatId ?? null,
                          messageId,
                          filePath: file.path,
                        })
                    : undefined
                }
                onOpen={() => void handleOpen(file.path)}
                onDownload={() => void handleDownload(file.path)}
                onReveal={() => void handleReveal(file.path)}
                busy={openingPath === file.path}
                downloading={downloadingPath === file.path}
                error={openError?.path === file.path ? openError.message : null}
                downloadError={downloadError?.path === file.path ? downloadError.message : null}
                allowOpen={allowOpenPath}
                allowDownload={Boolean(chatId)}
              />
            );
          })}
        </div>
      )}

      {/* 2. 中间修改文件区 (Edited Files)：有主交付物时收窄为单行轻折叠条 */}
      {intermediates.length > 0 && (
        <EditedFilesCard
          files={intermediates}
          totalAdditions={totalAdditions}
          totalDeletions={totalDeletions}
          compact={deliverables.length > 0}
          onOpen={(f) => void handleOpen(f.path)}
          onUndo={onUndo}
          openingPath={openingPath}
          openError={openError}
          allowOpen={allowOpenPath}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// 最终交付文件卡片 (Codex Deliverable Card)
// ─────────────────────────────────────────────────────────────

interface DeliverableCardProps {
  file: TurnFile;
  onPreview?: () => void;
  onOpen: () => void;
  onDownload: () => void;
  onReveal: () => void;
  busy: boolean;
  downloading: boolean;
  error: string | null;
  downloadError: string | null;
  allowOpen: boolean;
  allowDownload: boolean;
}

function DeliverableCard({
  file,
  onPreview,
  onOpen,
  onDownload,
  onReveal,
  busy,
  downloading,
  error,
  downloadError,
  allowOpen,
  allowDownload,
}: DeliverableCardProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const { name } = splitTurnFilePath(file.path);
  const size = formatFileSize(file.size);
  const meta = getDeliverableMeta(file.path);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDropdownOpen(false);
        moreTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [dropdownOpen]);

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(file.path);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const canClickTitle = Boolean(onPreview) || allowOpen;
  const handleTitleClick = onPreview ?? onOpen;

  return (
    <div
      className="rounded-agent-lg border border-agent-border bg-agent-canvas p-2.5 shadow-xs transition-all hover:border-agent-border/80"
      data-deliverable-card=""
      data-turn-file=""
      data-kind={file.kind}
    >
      <div className="flex items-center justify-between gap-2.5">
        {/* 左侧：文件图标 */}
        <div className="shrink-0">
          <DeliverableIcon meta={meta} />
        </div>

        {/* 中间：文件名与类型信息 */}
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={handleTitleClick}
            disabled={!canClickTitle || (!onPreview && busy)}
            title={file.path}
            className={`block w-full truncate text-left text-xs font-medium text-agent-foreground ${
              canClickTitle ? 'hover:underline cursor-pointer' : 'cursor-default'
            }`}
          >
            {name}
          </button>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-agent-muted-foreground">
            <span className="truncate" title={file.description}>
              {file.description ?? `${t(meta.label)} · ${meta.extBadge}`}
            </span>
            {size && (
              <>
                <span className="shrink-0 opacity-40">·</span>
                <span className="shrink-0 tabular-nums">{size}</span>
              </>
            )}
          </div>
        </div>

        {/* 右侧：应用内预览主按钮（若支持）+ 下载 + 打开方式/更多下拉 */}
        <div className="relative flex shrink-0 items-center gap-1.5" ref={menuRef}>
          {onPreview ? (
            <button
              type="button"
              data-testid="deliverable-preview"
              onClick={onPreview}
              title={file.path}
              className="flex h-[26px] items-center gap-1 rounded-agent-md border border-agent-border bg-agent-foreground/[0.04] px-2.5 text-xs font-medium text-agent-foreground shadow-xs transition-colors hover:border-agent-border/80 hover:bg-agent-foreground/[0.08]"
            >
              <LuEye className="h-3.5 w-3.5 text-agent-muted-foreground" />
              <span>{t('Preview')}</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={onDownload}
            disabled={!allowDownload || downloading}
            title={file.path}
            className="flex h-[26px] items-center gap-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs font-medium text-agent-foreground shadow-xs transition-colors hover:border-agent-border/80 hover:bg-agent-muted/50 disabled:opacity-50"
          >
            {downloading ? (
              <LuLoaderCircle className="h-3.5 w-3.5 animate-spin text-agent-muted-foreground" />
            ) : (
              <LuDownload className="h-3.5 w-3.5 text-agent-muted-foreground" />
            )}
            <span>{t('Download')}</span>
          </button>

          {onPreview ? (
            <button
              ref={moreTriggerRef}
              type="button"
              onClick={() => setDropdownOpen(!dropdownOpen)}
              disabled={!allowOpen}
              aria-label={t('More actions')}
              aria-expanded={dropdownOpen}
              className="flex h-[26px] items-center justify-center rounded-agent-md border border-agent-border bg-agent-canvas px-1.5 text-agent-muted-foreground shadow-xs transition-colors hover:border-agent-border/80 hover:bg-agent-muted/50 hover:text-agent-foreground disabled:opacity-50"
            >
              <LuChevronDown className="h-3.5 w-3.5" />
            </button>
          ) : (
            <div className="flex items-center rounded-agent-md border border-agent-border bg-agent-canvas shadow-xs hover:border-agent-border/80 transition-colors">
              <button
                type="button"
                onClick={onOpen}
                disabled={!allowOpen || busy}
                title={file.path}
                className="flex items-center gap-1.5 rounded-l-agent-md px-2.5 py-1 text-xs font-medium text-agent-foreground hover:bg-agent-muted/50 transition-colors disabled:cursor-wait"
              >
                {busy ? (
                  <LuLoaderCircle className="h-3.5 w-3.5 animate-spin text-agent-muted-foreground" />
                ) : null}
                <span>{t('Open with')}</span>
              </button>
              <button
                ref={moreTriggerRef}
                type="button"
                onClick={() => setDropdownOpen(!dropdownOpen)}
                disabled={!allowOpen}
                aria-label={t('More actions')}
                aria-expanded={dropdownOpen}
                className="border-l border-agent-border px-1.5 py-1 text-agent-muted-foreground hover:bg-agent-muted/50 hover:text-agent-foreground rounded-r-agent-md transition-colors"
              >
                <LuChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 下拉菜单 */}
          {dropdownOpen && (
            <div className="absolute right-0 top-full z-30 mt-1.5 w-44 rounded-agent-md border border-agent-border bg-agent-canvas py-1 shadow-lg text-xs">
              <button
                type="button"
                onClick={() => {
                  setDropdownOpen(false);
                  onOpen();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-agent-foreground hover:bg-agent-foreground/5"
              >
                <LuExternalLink className="h-3.5 w-3.5 text-agent-muted-foreground" />
                <span>{t('Open with default app')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setDropdownOpen(false);
                  onReveal();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-agent-foreground hover:bg-agent-foreground/5"
              >
                <LuFolderOpen className="h-3.5 w-3.5 text-agent-muted-foreground" />
                <span>{t('Show in folder')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleCopyPath();
                  setTimeout(() => setDropdownOpen(false), 800);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-agent-foreground hover:bg-agent-foreground/5"
              >
                {copied ? (
                  <LuCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <LuCopy className="h-3.5 w-3.5 text-agent-muted-foreground" />
                )}
                <span>{copied ? t('Copied full path') : t('Copy file path')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="mt-2 px-1 text-[0.6875rem] text-agent-destructive" role="status">
          {t('Could not open: {error}', { error })}
        </div>
      )}
      {downloadError && (
        <div className="mt-2 px-1 text-[0.6875rem] text-agent-destructive" role="status">
          {t('Could not download: {error}', { error: downloadError })}
        </div>
      )}
    </div>
  );
}

function DeliverableIcon({ meta }: { meta: DeliverableFileMeta }) {
  switch (meta.themeColor) {
    case 'emerald':
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-emerald-500/35 text-emerald-600 dark:text-emerald-400">
          <LuFileSpreadsheet className="h-4 w-4" />
        </div>
      );
    case 'amber':
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-amber-500/35 text-amber-600 dark:text-amber-400">
          <LuPresentation className="h-4 w-4" />
        </div>
      );
    case 'rose':
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-rose-500/35 text-rose-600 dark:text-rose-400">
          <LuFileText className="h-4 w-4" />
        </div>
      );
    case 'blue':
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-blue-500/35 text-blue-600 dark:text-blue-400">
          <LuFileText className="h-4 w-4" />
        </div>
      );
    case 'purple':
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-purple-500/35 text-purple-600 dark:text-purple-400">
          <LuImage className="h-4 w-4" />
        </div>
      );
    default:
      return (
        <div className="flex h-8 w-8 items-center justify-center rounded-agent-md border border-agent-border text-agent-muted-foreground">
          <LuFile className="h-4 w-4" />
        </div>
      );
  }
}

// ─────────────────────────────────────────────────────────────
// 中间修改文件卡片 / 过程文件轻折叠条 (Edited Files)
// ─────────────────────────────────────────────────────────────

interface EditedFilesCardProps {
  files: TurnFile[];
  totalAdditions: number;
  totalDeletions: number;
  compact?: boolean;
  onOpen: (file: TurnFile) => void;
  onUndo?: () => void;
  openingPath: string | null;
  openError: { path: string; message: string } | null;
  allowOpen: boolean;
}

function EditedFilesList({
  files,
  compact,
  onOpen,
  openingPath,
  openError,
  allowOpen,
}: {
  files: TurnFile[];
  compact: boolean;
  onOpen: (file: TurnFile) => void;
  openingPath: string | null;
  openError: { path: string; message: string } | null;
  allowOpen: boolean;
}) {
  return (
    <ul
      className={
        compact
          ? 'mt-1 ml-2 max-h-52 overflow-y-auto border-l border-agent-border/60 pl-2.5 space-y-0.5'
          : 'max-h-60 overflow-y-auto border-t border-agent-border/60 divide-y divide-agent-border/40 py-0.5'
      }
    >
      {files.map((file) => {
        const displayPath = formatIntermediateDisplayPath(file.path);
        const size = formatFileSize(file.size);
        const busy = openingPath === file.path;
        const error = openError?.path === file.path ? openError.message : null;
        const hasDiffStats =
          typeof file.additions === 'number' || typeof file.deletions === 'number';

        return (
          <li key={file.path}>
            <button
              type="button"
              onClick={() => onOpen(file)}
              disabled={!allowOpen || openingPath !== null}
              title={file.path}
              className={`group flex w-full items-center justify-between ${
                compact ? 'rounded px-1.5 py-1' : 'px-3 py-1.5'
              } text-left text-xs transition-colors ${
                allowOpen
                  ? 'hover:bg-agent-foreground/5 cursor-pointer disabled:cursor-wait'
                  : 'cursor-default'
              }`}
              data-turn-file=""
              data-kind={file.kind}
            >
              <span className="min-w-0 flex-1 truncate text-xs text-agent-foreground/90 group-hover:text-agent-foreground">
                {displayPath}
              </span>

              <span className="shrink-0 pl-2">
                {busy ? (
                  <LuLoaderCircle className="h-3.5 w-3.5 animate-spin text-agent-muted-foreground" />
                ) : hasDiffStats ? (
                  <span className="flex items-center gap-1.5 font-mono text-[0.6875rem] tabular-nums">
                    <span className="font-medium text-emerald-600 dark:text-emerald-400">
                      +{file.additions ?? 0}
                    </span>
                    <span className="text-agent-muted-foreground">
                      -{file.deletions ?? 0}
                    </span>
                  </span>
                ) : size ? (
                  <span className="text-[0.6875rem] text-agent-muted-foreground tabular-nums">
                    {size}
                  </span>
                ) : null}
              </span>
            </button>

            {error && (
              <div className="px-3 pb-1 text-[0.6875rem] text-agent-destructive" role="status">
                {t('Could not open: {error}', { error })}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function EditedFilesCard({
  files,
  totalAdditions,
  totalDeletions,
  compact = false,
  onOpen,
  onUndo,
  openingPath,
  openError,
  allowOpen,
}: EditedFilesCardProps) {
  const [expanded, setExpanded] = useState(false);

  if (compact) {
    const label =
      files.length === 1
        ? t('1 helper file change')
        : t('{count} helper file changes', { count: files.length });

    return (
      <div data-edited-files-card="" data-compact="true" className="pt-0.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="inline-flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[0.6875rem] text-agent-muted-foreground transition-colors hover:text-agent-foreground cursor-pointer"
        >
          {expanded ? (
            <LuChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <LuChevronRight className="h-3 w-3 shrink-0" />
          )}
          <span className="truncate">{label}</span>
          {(totalAdditions > 0 || totalDeletions > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[0.6875rem] tabular-nums">
              <span className="font-medium text-emerald-600 dark:text-emerald-400">
                +{totalAdditions}
              </span>
              <span>-{totalDeletions}</span>
            </span>
          )}
        </button>

        {expanded && (
          <EditedFilesList
            files={files}
            compact
            onOpen={onOpen}
            openingPath={openingPath}
            openError={openError}
            allowOpen={allowOpen}
          />
        )}
      </div>
    );
  }

  return (
    <div
      className="rounded-agent-lg border border-agent-border bg-agent-canvas shadow-xs overflow-hidden"
      data-edited-files-card=""
    >
      {/* 头部标题与统计（默认折叠，点击标题栏或查看详情展开） */}
      <div
        className="flex items-center justify-between px-3 py-2 cursor-pointer hover:bg-agent-foreground/[0.03] transition-colors select-none"
        onClick={() => setExpanded(!expanded)}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-agent-sm border border-agent-border bg-agent-muted/30 text-agent-foreground/80">
            <LuFileDiff className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-agent-foreground">
              {t('Changed {count} files', { count: files.length })}
            </div>
            {(totalAdditions > 0 || totalDeletions > 0) && (
              <div className="flex items-center gap-1.5 font-mono text-[0.6875rem] tabular-nums text-agent-muted-foreground">
                <span className="font-medium text-emerald-600 dark:text-emerald-400">
                  +{totalAdditions}
                </span>
                <span>-{totalDeletions}</span>
              </div>
            )}
          </div>
        </div>

        {/* 右侧动作按钮：仅在提供真实回滚回调时渲染 Undo */}
        <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
          {onUndo ? (
            <button
              type="button"
              onClick={onUndo}
              title={t('Undo file changes from this turn')}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-agent-muted-foreground hover:bg-agent-foreground/5 hover:text-agent-foreground transition-colors"
            >
              <span>{t('Undo')}</span>
              <LuUndo2 className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-0.5 text-xs font-medium text-agent-foreground hover:bg-agent-muted/50 transition-colors"
          >
            {t('View details')}
          </button>
        </div>
      </div>

      {/* 文件列表 */}
      {expanded && (
        <EditedFilesList
          files={files}
          compact={false}
          onOpen={onOpen}
          openingPath={openingPath}
          openError={openError}
          allowOpen={allowOpen}
        />
      )}
    </div>
  );
}

export default TurnFilesCard;
