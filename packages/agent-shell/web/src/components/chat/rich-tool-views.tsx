import { useCallback, useEffect, useState } from 'react';
import {
  LuCheck,
  LuCircle,
  LuCircleDot,
  LuCircleSlash,
  LuExternalLink,
  LuImage,
} from 'react-icons/lu';
import { getLocalFileDownload, openLocalPath, resolveLocalPaths } from '@/lib/local-api';
import { hostToolCapability, hostToolChrome } from '@/lib/host-tools';
import { t } from '@/i18n';
import { UnifiedDiff } from './UnifiedDiff';
import {
  parseImageAction,
  truncateOutputMiddle,
  type ExecutedActionLike,
  type FileChangePreview,
  type ImageActionPreview,
  type MemoryActionView,
  type TodoWriteActionView,
  type WebFetchActionView,
  type WebSearchActionView,
} from './executed-actions-model';

const MAX_IMAGE_CACHE_ENTRIES = 64;
const imageDataUrlCache = new Map<string, string>();
const resolvedPathCache = new Map<string, string>();
const inflightLoads = new Map<string, Promise<{ dataUrl: string | null; resolvedPath: string | null }>>();

function putLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function clearLocalImageCacheForTests(): void {
  imageDataUrlCache.clear();
  resolvedPathCache.clear();
  inflightLoads.clear();
}

function looksAbsolutePath(raw: string): boolean {
  return raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw);
}

async function resolveTargetFilePath(rawPath: string, chatId?: string | null): Promise<string> {
  if (looksAbsolutePath(rawPath)) return rawPath;
  const cacheKey = `${chatId ?? ''}:${rawPath}`;
  const cached = resolvedPathCache.get(cacheKey);
  if (cached) return cached;
  if (typeof resolveLocalPaths === 'function') {
    try {
      const res = await resolveLocalPaths([rawPath], chatId);
      const hit = res?.resolved?.[0]?.path;
      if (hit) {
        putLru(resolvedPathCache, cacheKey, hit, MAX_IMAGE_CACHE_ENTRIES);
        return hit;
      }
    } catch {
      // Fall back to raw path when resolution endpoint is unavailable or mocked.
    }
  }
  return rawPath;
}

async function loadLocalImage(
  chatId: string,
  rawPath: string,
): Promise<{ dataUrl: string | null; resolvedPath: string | null }> {
  const cacheKey = `${chatId}:${rawPath}`;
  const cachedUrl = imageDataUrlCache.get(cacheKey);
  if (cachedUrl) {
    return {
      dataUrl: cachedUrl,
      resolvedPath: resolvedPathCache.get(cacheKey) ?? rawPath,
    };
  }
  const existing = inflightLoads.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    try {
      const targetPath = await resolveTargetFilePath(rawPath, chatId);
      const downloaded = await getLocalFileDownload(chatId, targetPath);
      if (!downloaded?.base64) return { dataUrl: null, resolvedPath: targetPath };
      const mime =
        downloaded.mime && downloaded.mime.startsWith('image/')
          ? downloaded.mime
          : 'image/png';
      const dataUrl = `data:${mime};base64,${downloaded.base64}`;
      putLru(imageDataUrlCache, cacheKey, dataUrl, MAX_IMAGE_CACHE_ENTRIES);
      putLru(resolvedPathCache, cacheKey, targetPath, MAX_IMAGE_CACHE_ENTRIES);
      return { dataUrl, resolvedPath: targetPath };
    } catch {
      return { dataUrl: null, resolvedPath: looksAbsolutePath(rawPath) ? rawPath : null };
    } finally {
      inflightLoads.delete(cacheKey);
    }
  })();

  inflightLoads.set(cacheKey, task);
  return task;
}

function useImagePreviewSource(
  preview: ImageActionPreview,
  chatId?: string | null,
): { dataUrl: string | null; resolvedPath: string | null } {
  const canReadLocal = hostToolCapability('local-fs');
  const cacheKey = chatId && preview.path ? `${chatId}:${preview.path}` : null;
  const [state, setState] = useState<{ dataUrl: string | null; resolvedPath: string | null }>(() => {
    if (preview.inlineDataUrl) {
      return { dataUrl: preview.inlineDataUrl, resolvedPath: preview.path };
    }
    if (cacheKey && imageDataUrlCache.has(cacheKey)) {
      return {
        dataUrl: imageDataUrlCache.get(cacheKey) ?? null,
        resolvedPath: resolvedPathCache.get(cacheKey) ?? preview.path,
      };
    }
    return { dataUrl: null, resolvedPath: preview.path };
  });

  useEffect(() => {
    if (preview.inlineDataUrl) {
      setState({ dataUrl: preview.inlineDataUrl, resolvedPath: preview.path });
      return;
    }
    if (!chatId || !preview.path || !canReadLocal) return;
    if (cacheKey && imageDataUrlCache.has(cacheKey)) {
      setState({
        dataUrl: imageDataUrlCache.get(cacheKey) ?? null,
        resolvedPath: resolvedPathCache.get(cacheKey) ?? preview.path,
      });
      return;
    }
    let cancelled = false;
    void loadLocalImage(chatId, preview.path).then((res) => {
      if (!cancelled) setState(res);
    });
    return () => {
      cancelled = true;
    };
  }, [preview.inlineDataUrl, preview.path, preview.settled, chatId, cacheKey, canReadLocal]);

  return state;
}

function computeCropOverlayStyle(
  preview: ImageActionPreview,
  naturalSize: { w: number; h: number } | null,
): { left: string; top: string; width: string; height: string } | null {
  const imgWidth = preview.width ?? naturalSize?.w ?? null;
  const imgHeight = preview.height ?? naturalSize?.h ?? null;
  if (!preview.region || !imgWidth || !imgHeight || imgWidth <= 0 || imgHeight <= 0) {
    return null;
  }
  return {
    left: `${Math.max(0, Math.min(100, (preview.region.x / imgWidth) * 100))}%`,
    top: `${Math.max(0, Math.min(100, (preview.region.y / imgHeight) * 100))}%`,
    width: `${Math.max(2, Math.min(100, (preview.region.w / imgWidth) * 100))}%`,
    height: `${Math.max(2, Math.min(100, (preview.region.h / imgHeight) * 100))}%`,
  };
}

export function ImageToolThumb({
  preview,
  chatId,
}: {
  preview: ImageActionPreview;
  chatId?: string | null;
}) {
  const { dataUrl } = useImagePreviewSource(preview, chatId);
  if (dataUrl) {
    return (
      <img
        src={dataUrl}
        alt=""
        aria-hidden
        data-testid="tool-image-thumb"
        className="h-4 w-4 shrink-0 rounded-sm object-cover ring-1 ring-agent-border/70"
      />
    );
  }
  return <LuImage className="h-3 w-3 shrink-0 text-agent-muted-foreground" aria-hidden />;
}

export function ImageCollapsedPreview({
  preview,
  chatId,
  inTimeline = true,
  onExpand,
}: {
  preview: ImageActionPreview;
  chatId?: string | null;
  inTimeline?: boolean;
  onExpand: () => void;
}) {
  const { dataUrl } = useImagePreviewSource(preview, chatId);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  if (!dataUrl) return null;

  const cropStyle = computeCropOverlayStyle(preview, naturalSize);
  return (
    <div className={inTimeline ? 'ml-5 mt-0.5 mb-1.5' : 'px-2.5 pb-2'}>
      <button
        type="button"
        onClick={onExpand}
        data-testid="tool-image-inline-preview"
        aria-label={preview.displayName}
        title={preview.path ?? preview.displayName}
        className="relative inline-block max-w-full cursor-pointer overflow-hidden rounded-md border border-agent-border/80 bg-agent-muted/30 shadow-2xs transition-all hover:border-agent-accent/60 hover:shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-agent-accent"
      >
        <img
          src={dataUrl}
          alt={preview.displayName}
          data-testid="tool-image-thumb"
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth && el.naturalHeight) {
              setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
            }
          }}
          className="block max-h-24 max-w-[200px] object-contain"
        />
        {cropStyle ? (
          <span
            style={cropStyle}
            className="pointer-events-none absolute border border-dashed border-amber-400 bg-amber-400/20"
          />
        ) : null}
      </button>
    </div>
  );
}

const MAX_FOLD_STRIP_THUMBS = 6;

function RoundFoldStripThumb({
  itemKey,
  preview,
  chatId,
  onExpand,
  onReady,
}: {
  itemKey: string;
  preview: ImageActionPreview;
  chatId?: string | null;
  onExpand: () => void;
  onReady: (key: string, loaded: boolean) => void;
}) {
  const { dataUrl } = useImagePreviewSource(preview, chatId);
  const loaded = Boolean(dataUrl);
  useEffect(() => {
    onReady(itemKey, loaded);
  }, [itemKey, loaded, onReady]);
  if (!dataUrl) return null;
  return (
    <button
      type="button"
      onClick={onExpand}
      title={preview.displayName}
      aria-label={preview.displayName}
      data-testid="round-fold-image-thumb"
      className="relative shrink-0 cursor-pointer overflow-hidden rounded border border-agent-border/80 bg-agent-muted/30 shadow-2xs transition-all hover:border-agent-accent/60 hover:shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-agent-accent"
    >
      <img
        src={dataUrl}
        alt={preview.displayName}
        className="block h-12 max-w-[96px] object-contain"
      />
    </button>
  );
}

export function ImageRoundFoldStrip({
  actions,
  chatId,
  onExpand,
}: {
  actions: readonly ExecutedActionLike[];
  chatId?: string | null;
  onExpand: () => void;
}) {
  const [loadedByKey, setLoadedByKey] = useState<Record<string, boolean>>({});
  const handleThumbReady = useCallback((key: string, loaded: boolean) => {
    setLoadedByKey((prev) => (prev[key] === loaded ? prev : { ...prev, [key]: loaded }));
  }, []);
  const seen = new Set<string>();
  const unique: Array<{ key: string; preview: ImageActionPreview }> = [];
  for (const action of actions) {
    const parsed = parseImageAction(action);
    if (!parsed) continue;
    const key = parsed.inlineDataUrl ?? parsed.path ?? parsed.displayName;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ key, preview: parsed });
  }
  if (unique.length === 0) return null;
  const canLoadAny = unique.some(
    ({ preview }) =>
      Boolean(preview.inlineDataUrl) ||
      Boolean(chatId && preview.path && hostToolCapability('local-fs')),
  );
  if (!canLoadAny) return null;

  const visible = unique.slice(0, MAX_FOLD_STRIP_THUMBS);
  const overflow = unique.length - visible.length;
  const hasAnyLoaded = visible.some(({ key }) => loadedByKey[key] === true);

  return (
    <div
      data-testid="round-fold-image-strip"
      className="ml-5 flex flex-wrap items-center gap-1.5 empty:hidden"
    >
      {visible.map(({ key, preview }) => (
        <RoundFoldStripThumb
          key={key}
          itemKey={key}
          preview={preview}
          chatId={chatId}
          onExpand={onExpand}
          onReady={handleThumbReady}
        />
      ))}
      {overflow > 0 && hasAnyLoaded ? (
        <button
          type="button"
          onClick={onExpand}
          className="inline-flex h-12 cursor-pointer items-center rounded border border-agent-border/70 bg-agent-muted/40 px-2 font-mono text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
        >
          +{overflow}
        </button>
      ) : null}
    </div>
  );
}

export function ImageTrailingMeta({ preview }: { preview: ImageActionPreview }) {
  const parts: string[] = [];
  if (preview.width && preview.height) {
    parts.push(`${preview.width}×${preview.height}`);
  }
  if (preview.region) {
    parts.push(t('cropped'));
  }
  if (parts.length === 0) return null;
  return (
    <span className="font-mono text-[0.625rem] tabular-nums text-agent-muted-foreground">
      {parts.join(' · ')}
    </span>
  );
}

export function ImageToolPreview({
  preview,
  chatId,
}: {
  preview: ImageActionPreview;
  chatId?: string | null;
}) {
  const { dataUrl, resolvedPath } = useImagePreviewSource(preview, chatId);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const allowOpen = hostToolChrome('local-fs') && Boolean(resolvedPath || preview.path);
  const cropStyle = computeCropOverlayStyle(preview, naturalSize);

  const handleOpen = async () => {
    const raw = resolvedPath ?? preview.path;
    if (!raw) return;
    const target = await resolveTargetFilePath(raw, chatId);
    await openLocalPath(target).catch(() => {});
  };

  return (
    <div className="space-y-1.5 text-[0.6875rem]" data-testid="image-tool-preview">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-[0.625rem] text-agent-muted-foreground">
          {preview.path ?? preview.displayName}
        </span>
        {allowOpen ? (
          <button
            type="button"
            onClick={() => void handleOpen()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
          >
            <LuExternalLink className="h-3 w-3" />
            <span>{t('Open image')}</span>
          </button>
        ) : null}
      </div>
      {dataUrl ? (
        <div className="relative inline-block max-w-full overflow-hidden rounded-md border border-agent-border bg-agent-muted/30">
          <img
            src={dataUrl}
            alt={preview.displayName}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight) {
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
            className="block max-h-64 max-w-full object-contain"
          />
          {cropStyle ? (
            <div
              data-testid="image-crop-box"
              style={cropStyle}
              className="pointer-events-none absolute border-2 border-dashed border-amber-400 bg-amber-400/15 shadow-xs"
            />
          ) : null}
        </div>
      ) : (
        <div className="text-[0.6875rem] italic text-agent-muted-foreground">
          {preview.displayName}
        </div>
      )}
    </div>
  );
}

/**
 * Reusable R4 output viewer: shows head 5 + expandable middle fold + tail 5
 * when output exceeds 12 lines so both header context and trailing errors stay visible.
 */
export function MiddleTruncatedPre({
  text,
  tone = 'neutral',
}: {
  text: string;
  tone?: 'neutral' | 'error';
}) {
  const [showAll, setShowAll] = useState(false);
  const sliced = truncateOutputMiddle(text, { headLines: 5, tailLines: 5, minTotalLines: 12 });
  const toneClass =
    tone === 'error'
      ? 'bg-rose-50/60 text-rose-700 dark:bg-rose-950/25 dark:text-rose-300'
      : 'bg-agent-muted/40 text-agent-foreground';

  if (!sliced.truncated) {
    return (
      <pre
        className={`max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded px-2 py-1.5 font-mono text-[0.6875rem] ${toneClass}`}
      >
        {text}
      </pre>
    );
  }

  if (showAll) {
    return (
      <div className="space-y-1">
        <pre
          className={`max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded px-2 py-1.5 font-mono text-[0.6875rem] ${toneClass}`}
        >
          {text}
        </pre>
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="cursor-pointer rounded px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
        >
          {t('Collapse middle lines')}
        </button>
      </div>
    );
  }

  return (
    <div className={`overflow-hidden rounded font-mono text-[0.6875rem] ${toneClass}`}>
      <pre className="whitespace-pre-wrap break-words px-2 pt-1.5 pb-1">{sliced.head}</pre>
      <button
        type="button"
        onClick={() => setShowAll(true)}
        data-testid="expand-middle-lines"
        className="flex w-full cursor-pointer items-center gap-1 border-y border-agent-border/50 bg-agent-muted/50 px-2 py-1 text-left font-sans text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
      >
        <span>{t('… +{count} lines (show all)', { count: sliced.omittedLines })}</span>
      </button>
      <pre className="whitespace-pre-wrap break-words px-2 pt-1 pb-1.5">{sliced.tail}</pre>
    </div>
  );
}

export function FileChangeTrailingMeta({ preview }: { preview: FileChangePreview }) {
  if (preview.isWrite && preview.totalLines !== null && preview.removedLines === 0 && !preview.diff) {
    return (
      <span className="font-mono text-[0.6875rem] tabular-nums text-agent-muted-foreground">
        {t('{count} lines', { count: preview.totalLines })}
      </span>
    );
  }
  if (preview.addedLines === 0 && preview.removedLines === 0) return null;
  return (
    <span
      data-testid="diff-stats"
      className="inline-flex items-center gap-1 font-mono text-[0.6875rem] tabular-nums"
    >
      {preview.addedLines > 0 ? (
        <span className="text-emerald-600 dark:text-emerald-400">+{preview.addedLines}</span>
      ) : null}
      {preview.removedLines > 0 ? (
        <span className="text-rose-600 dark:text-rose-400">-{preview.removedLines}</span>
      ) : null}
    </span>
  );
}

export function FileChangeDetailsView({
  preview,
  chatId,
}: {
  preview: FileChangePreview;
  chatId?: string | null;
}) {
  const allowOpen = hostToolChrome('local-fs') && Boolean(preview.path);

  const handleOpen = async () => {
    const target = await resolveTargetFilePath(preview.path, chatId);
    await openLocalPath(target).catch(() => {});
  };

  return (
    <div className="space-y-1.5 text-[0.6875rem]">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-mono text-[0.625rem] text-agent-muted-foreground">
          {preview.path}
        </span>
        {allowOpen ? (
          <button
            type="button"
            onClick={() => void handleOpen()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[0.625rem] text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-foreground"
          >
            <LuExternalLink className="h-3 w-3" />
            <span>{t('Open file')}</span>
          </button>
        ) : null}
      </div>
      {preview.error ? <MiddleTruncatedPre text={preview.error} tone="error" /> : null}
      {preview.diff ? (
        <UnifiedDiff diff={preview.diff} />
      ) : preview.contentPreview ? (
        <MiddleTruncatedPre text={preview.contentPreview} />
      ) : null}
    </div>
  );
}

export function WebSearchResultsView({ view }: { view: WebSearchActionView }) {
  if (view.results.length === 0) {
    return (
      <div className="text-[0.6875rem] italic text-agent-muted-foreground">
        {t('no matches')}
      </div>
    );
  }
  return (
    <ul className="space-y-1.5 text-[0.6875rem]" data-testid="web-search-results">
      {view.results.map((item, idx) => (
        <li
          key={`${item.url}-${idx}`}
          className="rounded bg-agent-muted/35 px-2 py-1.5"
        >
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 rounded bg-agent-muted px-1 py-0.5 font-mono text-[0.625rem] text-agent-muted-foreground">
              {item.host}
            </span>
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-w-0 flex-1 items-center gap-1 truncate font-medium text-agent-foreground hover:underline"
            >
              <span className="truncate">{item.title}</span>
              <LuExternalLink className="h-3 w-3 shrink-0 text-agent-muted-foreground" />
            </a>
          </div>
          {item.snippet ? (
            <p className="mt-0.5 line-clamp-2 text-[0.6875rem] text-agent-muted-foreground">
              {item.snippet}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function WebFetchDetailsView({ view }: { view: WebFetchActionView }) {
  return (
    <div className="space-y-1.5 text-[0.6875rem]" data-testid="web-fetch-details">
      {view.url ? (
        <div className="flex items-center justify-between gap-2">
          <a
            href={view.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[0.625rem] text-agent-muted-foreground hover:text-agent-foreground hover:underline"
          >
            <span className="truncate">{view.url}</span>
            <LuExternalLink className="h-3 w-3 shrink-0" />
          </a>
          <span className="shrink-0 font-mono text-[0.625rem] text-agent-muted-foreground">
            {[view.status ? String(view.status) : null, view.sizeLabel]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
      ) : null}
      {view.excerpt ? <MiddleTruncatedPre text={view.excerpt} /> : null}
    </div>
  );
}

export function TodoChecklistView({ view }: { view: TodoWriteActionView }) {
  return (
    <ul className="space-y-1 text-[0.6875rem]" data-testid="todo-checklist">
      {view.items.map((item) => {
        const isDone = item.status === 'completed';
        const isActive = item.status === 'in_progress';
        const isCancelled = item.status === 'cancelled';
        return (
          <li key={item.id} className="flex items-start gap-1.5">
            {isDone ? (
              <LuCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : isActive ? (
              <LuCircleDot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            ) : isCancelled ? (
              <LuCircleSlash className="mt-0.5 h-3.5 w-3.5 shrink-0 text-agent-muted-foreground/60" />
            ) : (
              <LuCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
            )}
            <span
              className={
                isDone || isCancelled
                  ? 'text-agent-muted-foreground line-through'
                  : isActive
                    ? 'font-medium text-agent-foreground'
                    : 'text-agent-foreground'
              }
            >
              {item.content}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function MemoryDetailsView({ view }: { view: MemoryActionView }) {
  return (
    <div className="space-y-1 text-[0.6875rem]" data-testid="memory-details">
      {view.scope ? (
        <div className="font-mono text-[0.625rem] text-agent-muted-foreground">
          scope: {view.scope}
        </div>
      ) : null}
      {view.detail ? <MiddleTruncatedPre text={view.detail} /> : null}
    </div>
  );
}
