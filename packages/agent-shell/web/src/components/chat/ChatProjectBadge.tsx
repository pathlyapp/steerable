import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  LuCheck,
  LuChevronDown,
  LuFolder,
  LuFolderOpen,
  LuFolderPen,
  LuFolderPlus,
  LuFolderX,
  LuLoaderCircle,
  LuPlus,
  LuSearch,
} from 'react-icons/lu';
import { BRAND_NAME } from '@/brand';
import { CreateProjectModal } from '@/components/CreateProjectModal';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';
import {
  createProject,
  updateChatProject,
  updateProject,
  type LocalProject,
} from '@/lib/local-api';
import { t } from '@/i18n';

/**
 * 项目徽章 / 选择器（WorkBuddy 式项目与本地目录选择器）：
 *   - ProjectPickerButton — 新建首屏下托盘选择器（搜索项目 + 新建项目 + 选择本地文件夹一步绑定）
 *   - ChatProjectBadge    — 会话内项目徽章（切换/移动到其他项目、一键关联本地文件夹、修改目录、移出项目）
 */

function normalizeFolderPath(raw: string): string {
  return raw.replace(/[\\/]+$/, '') || raw;
}

export async function pickOrCreateProjectFromDirectory(
  projects: readonly LocalProject[],
  onProjectsChanged: () => void | Promise<void>,
): Promise<LocalProject | null> {
  if (!hasHostBridge()) return null;
  const result = await getHostBridge()?.local?.selectDirectory?.({
    title: t('Choose local folder'),
  });
  if (!result || result.canceled || result.filePaths.length === 0) return null;

  const chosen = normalizeFolderPath(result.filePaths[0]!);
  const existing = projects.find(
    (p) => normalizeFolderPath(p.folderPath) === chosen,
  );
  if (existing) return existing;

  const baseName =
    chosen.split(/[\\/]/).filter(Boolean).pop() || t('Untitled project');
  const created = await createProject({ name: baseName, folderPath: chosen });
  await onProjectsChanged();
  return created.project ?? null;
}

function filterProjectsByQuery(
  list: readonly LocalProject[],
  query: string,
): LocalProject[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  return list.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.folderPath.toLowerCase().includes(q),
  );
}

/* ---------------- 共享内部件 ---------------- */

function useMenuDismiss(
  rootRef: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [rootRef, open, onClose]);
}

function BadgeButton({
  label,
  active,
  compact = false,
  compactOnNarrow = false,
  open,
  busy,
  onClick,
  title,
}: {
  label: string;
  active: boolean;
  compact?: boolean;
  compactOnNarrow?: boolean;
  open: boolean;
  busy: boolean;
  onClick: () => void;
  title?: string;
}) {
  if (compact) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={busy}
        title={title}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="project-badge-button"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-agent-muted-foreground/65 transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:opacity-60"
      >
        {busy ? (
          <LuLoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : (
          <LuFolderPlus className="h-3.5 w-3.5 shrink-0" />
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={title}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      data-testid="project-badge-button"
      className={`inline-flex h-6 max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-[0.75rem] leading-[1.45] transition-colors hover:bg-agent-foreground/5 hover:text-agent-foreground disabled:opacity-60 ${
        compactOnNarrow ? '@max-[420px]:w-6 @max-[420px]:justify-center @max-[420px]:px-0' : ''
      } ${
        active
          ? 'text-agent-foreground/90 font-medium'
          : 'text-agent-muted-foreground'
      }`}
    >
      {busy ? (
        <LuLoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : active ? (
        <LuFolder className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <LuFolderPlus className="h-3.5 w-3.5 shrink-0" />
      )}
      <span className={`max-w-[180px] truncate ${compactOnNarrow ? '@max-[420px]:sr-only' : ''}`}>{label}</span>
      <LuChevronDown
        className={`h-3 w-3 shrink-0 opacity-75 transition-transform ${open ? 'rotate-180' : ''} ${
          compactOnNarrow ? '@max-[420px]:hidden' : ''
        }`}
      />
    </button>
  );
}

function MenuShell({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <div
      role="menu"
      className="absolute bottom-full left-0 z-50 mb-1.5 w-64 max-w-[calc(100cqw-1rem)] overflow-hidden rounded-agent-lg border border-agent-border bg-agent-canvas p-1.5 shadow-lg"
    >
      {children}
    </div>
  );
}

function ProjectSearchBox({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <div className="mb-1 flex items-center gap-1.5 rounded-agent-md bg-agent-muted/60 px-2 py-1">
      <LuSearch className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t('Search projects…')}
        aria-label={t('Search projects…')}
        data-testid="project-search-input"
        className="min-w-0 flex-1 border-0 bg-transparent text-xs text-agent-foreground placeholder:text-agent-muted-foreground/70 outline-none"
      />
    </div>
  );
}

function MenuSectionLabel({
  children,
  onAdd,
}: {
  children: ReactNode;
  onAdd?: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-1 px-2 py-1">
      <div className="text-[0.625rem] font-semibold uppercase tracking-wider text-agent-muted-foreground">
        {children}
      </div>
      {onAdd && (
        <button
          type="button"
          onClick={onAdd}
          className="flex h-5 w-5 items-center justify-center rounded-full text-agent-muted-foreground transition-colors hover:bg-agent-foreground/10 hover:text-agent-foreground"
          title={t('New project')}
          aria-label={t('New project')}
        >
          <LuPlus className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function CreateProjectMenuItem({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
    >
      <LuFolderPlus className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      {t('New project')}
    </button>
  );
}

function ChooseLocalFolderMenuItem({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid="pick-local-folder"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
    >
      <LuFolderOpen className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      {t('Choose local folder')}
    </button>
  );
}

function ProjectMenuRow({
  project,
  selected,
  onClick,
}: {
  project: LocalProject;
  selected?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
      title={project.folderPath}
    >
      <LuFolder className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {selected && (
        <LuCheck className="h-3 w-3 shrink-0 text-agent-muted-foreground" />
      )}
    </button>
  );
}

/* ---------------- 会话内徽章（chat-bound） ---------------- */

export function ChatProjectBadge({
  chatId,
  project,
  projects,
  onProjectsChanged,
  onChatProjectChanged,
}: {
  chatId: string;
  project: LocalProject | null;
  projects: LocalProject[];
  onProjectsChanged: () => void | Promise<void>;
  onChatProjectChanged: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);
  useMenuDismiss(rootRef, open, closeMenu);

  const openCreate = () => {
    closeMenu();
    setCreateOpen(true);
  };

  const otherProjects = useMemo(
    () => (project ? projects.filter((p) => p.id !== project.id) : projects),
    [project, projects],
  );
  const filteredOtherProjects = useMemo(
    () => filterProjectsByQuery(otherProjects, query),
    [otherProjects, query],
  );

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      closeMenu();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const moveTo = (projectId: string | null) =>
    run(async () => {
      await updateChatProject(chatId, projectId);
      await onChatProjectChanged();
    });

  const pickLocalFolder = () =>
    run(async () => {
      const target = await pickOrCreateProjectFromDirectory(
        projects,
        onProjectsChanged,
      );
      if (!target) return;
      await updateChatProject(chatId, target.id);
      await onChatProjectChanged();
    });

  const changeFolder = () =>
    run(async () => {
      if (!hasHostBridge() || !project) return;
      const result = await getHostBridge()!.local?.selectDirectory({
        title: t('Choose a new folder for "{name}"', { name: project.name }),
      });
      if (!result || result.canceled || result.filePaths.length === 0) return;
      await updateProject(project.id, { folderPath: result.filePaths[0] });
      await onProjectsChanged();
    });

  return (
    <div ref={rootRef} className="relative">
      <BadgeButton
        label={project ? project.name : t('Choose a project')}
        active={Boolean(project)}
        compact={!project}
        compactOnNarrow={Boolean(project)}
        open={open}
        busy={busy}
        onClick={() => {
          setError(null);
          if (open) closeMenu();
          else setOpen(true);
        }}
        title={
          project
            ? `${project.folderPath}\n${t('Click to manage the project or change its folder')}`
            : t(
                'Link this chat to a project (file writes are limited to the project home folder, its source folders, and their subfolders)',
              )
        }
      />

      {open && (
        <MenuShell>
          {otherProjects.length > 0 && (
            <ProjectSearchBox value={query} onChange={setQuery} />
          )}

          {project ? (
            <>
              <MenuSectionLabel>{t('Current project')}</MenuSectionLabel>
              <div
                className="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-agent-foreground"
                title={project.folderPath}
              >
                <LuFolder className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {project.name}
                </span>
                <LuCheck className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
              </div>
              <div
                className="truncate px-2 pb-1 text-[0.625rem] font-mono text-agent-muted-foreground/70"
                title={project.folderPath}
              >
                {project.folderPath}
              </div>
            </>
          ) : (
            <MenuSectionLabel onAdd={openCreate}>{t('Link to a project')}</MenuSectionLabel>
          )}

          {otherProjects.length > 0 && (
            <>
              {project && (
                <div className="mx-1 my-1 border-t border-agent-border/60" />
              )}
              {project && <MenuSectionLabel>{t('Move to')}</MenuSectionLabel>}
              {filteredOtherProjects.length > 0 ? (
                <div className="max-h-40 overflow-y-auto">
                  {filteredOtherProjects.map((p) => (
                    <ProjectMenuRow
                      key={p.id}
                      project={p}
                      onClick={() => void moveTo(p.id)}
                    />
                  ))}
                </div>
              ) : (
                <div className="px-2 py-2 text-center text-[0.6875rem] text-agent-muted-foreground/70">
                  {t('No matching projects')}
                </div>
              )}
            </>
          )}

          {!project && projects.length === 0 && (
            <div className="px-2 py-1.5 text-[0.6875rem] text-agent-muted-foreground/70">
              {t('No projects yet')}
            </div>
          )}

          <div className="mx-1 my-1 border-t border-agent-border/60" />
          <CreateProjectMenuItem onClick={openCreate} />
          {hasHostBridge() && (
            <ChooseLocalFolderMenuItem onClick={() => void pickLocalFolder()} />
          )}

          {project && (
            <>
              <div className="mx-1 my-1 border-t border-agent-border/60" />
              <button
                type="button"
                role="menuitem"
                onClick={() => void changeFolder()}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
              >
                <LuFolderPen className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                {t('Change project folder...')}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void moveTo(null)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
              >
                <LuFolderX className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
                {t('Remove from project (becomes a chat without a project)')}
              </button>
            </>
          )}

          {error && (
            <div className="mx-1 mt-1 rounded bg-agent-destructive/10 px-2 py-1 text-[0.6875rem] text-agent-destructive">
              {error}
            </div>
          )}
        </MenuShell>
      )}

      <CreateProjectModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={async (input) => {
          const res = await createProject({
            name: input.name,
            ...(input.sourceFolders.length > 0 ? { sourceFolders: input.sourceFolders } : {}),
          });
          await onProjectsChanged();
          if (res.project?.id) {
            await updateChatProject(chatId, res.project.id);
            await onChatProjectChanged();
          }
        }}
      />
    </div>
  );
}

/* ---------------- 落地页选择器（受控，无 chat） ---------------- */

export function ProjectPickerButton({
  projects,
  value,
  onChange,
  onProjectsChanged,
}: {
  projects: LocalProject[];
  value: string | null;
  onChange: (projectId: string | null) => void;
  onProjectsChanged: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);
  useMenuDismiss(rootRef, open, closeMenu);
  const canPickDirectory = hasHostBridge() && Boolean(getHostBridge()?.local?.selectDirectory);
  const selected = value ? (projects.find((p) => p.id === value) ?? null) : null;
  const filteredProjects = useMemo(
    () => filterProjectsByQuery(projects, query),
    [projects, query],
  );

  const openCreate = () => {
    closeMenu();
    setCreateOpen(true);
  };

  const handlePickLocalFolder = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const target = await pickOrCreateProjectFromDirectory(
        projects,
        onProjectsChanged,
      );
      if (target) {
        onChange(target.id);
        closeMenu();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <BadgeButton
        label={selected ? selected.name : t('Choose a project')}
        active={Boolean(selected)}
        open={open}
        busy={busy}
        onClick={() => {
          if (open) closeMenu();
          else setOpen(true);
        }}
        title={
          selected
            ? `${selected.folderPath}\n${t('New chats will be linked to this project')}`
            : t(
                'Choose a project for the new chat. Without one, a workspace for this chat is created under Documents/{brand}/conversations/',
                { brand: BRAND_NAME },
              )
        }
      />

      {open && (
        <MenuShell>
          {projects.length > 0 && (
            <ProjectSearchBox value={query} onChange={setQuery} />
          )}
          <MenuSectionLabel onAdd={projects.length ? openCreate : undefined}>{t('Project for new chat')}</MenuSectionLabel>
          {canPickDirectory && projects.length === 0 && (
            <div className="mb-1 rounded bg-agent-muted/60">
              <ChooseLocalFolderMenuItem onClick={() => void handlePickLocalFolder()} />
              <p className="px-2 pb-2 text-[0.6875rem] text-agent-muted-foreground">
                {t('Choose a folder to read and edit project files, or use a separate workspace for this chat.')}
              </p>
            </div>
          )}
          {!query.trim() && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onChange(null);
                closeMenu();
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-foreground/5"
            >
              <LuFolderX className="h-3.5 w-3.5 shrink-0 text-agent-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{t('No project')}</span>
              {!selected && (
                <LuCheck className="h-3 w-3 shrink-0 text-agent-muted-foreground" />
              )}
            </button>
          )}
          {projects.length > 0 ? (
            filteredProjects.length > 0 ? (
              <div className="max-h-40 overflow-y-auto">
                {filteredProjects.map((p) => (
                  <ProjectMenuRow
                    key={p.id}
                    project={p}
                    selected={p.id === value}
                    onClick={() => {
                      onChange(p.id);
                      closeMenu();
                    }}
                  />
                ))}
              </div>
            ) : (
              <div className="px-2 py-2 text-center text-[0.6875rem] text-agent-muted-foreground/70">
                {t('No matching projects')}
              </div>
            )
          ) : null}

          <div className="mx-1 my-1 border-t border-agent-border/60" />
          <CreateProjectMenuItem onClick={openCreate} />
          {projects.length > 0 && canPickDirectory && (
            <ChooseLocalFolderMenuItem onClick={() => void handlePickLocalFolder()} />
          )}
        </MenuShell>
      )}

      <CreateProjectModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={async (input) => {
          const res = await createProject({
            name: input.name,
            ...(input.sourceFolders.length > 0 ? { sourceFolders: input.sourceFolders } : {}),
          });
          await onProjectsChanged();
          if (res.project?.id) onChange(res.project.id);
        }}
      />
    </div>
  );
}

export default ChatProjectBadge;
