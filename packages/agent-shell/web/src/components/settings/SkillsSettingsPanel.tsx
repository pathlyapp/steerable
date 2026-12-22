import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  LuBlocks,
  LuFolderOpen,
  LuLoaderCircle,
  LuShield,
  LuShieldAlert,
  LuShieldCheck,
  LuTrash2,
} from 'react-icons/lu';
import { t } from '@/i18n';
import { getHostBridge, hasHostBridge } from '@/lib/host-bridge';
import type {
  InstalledSkillProvenance,
  InstallVerifiedSkillBundleResponse,
  SkillTrustLevel,
  SkillTrustPolicySummary,
  VerifiedSkillReport,
  VerifySkillBundleResponse,
} from '@/lib/local-api';
import { getPackHiddenSlashSkills } from '@/packs/registry';

/**
 * SkillsSettingsPanel — 本地与签名校验技能管理面板（导入目录 / 校验安装 .sskill.tgz / 信任徽章 / 卸载）。
 *
 * 渲染在 `/settings?section=plugins` 的 Skills 分类（AgentLayout 右侧内容区）。
 */

const BUILTIN_SKILLS = [
  '00-identity',
  '10-goal',
  '11-loop',
  '12-create-skill',
  '70-plan-mode',
  '80-tool-usage',
  '81-anti-deferred',
  '82-data-grounding',
  '85-local-exec',
  '86-proactive-coding',
  'identity',
  'goal',
  'loop',
  'create-skill',
  'plan-mode',
  'tool-usage',
  'anti-deferred',
  'anti-deferred-execution',
  'data-grounding',
  'local-exec',
  'proactive-coding',
];

function isBuiltinSkillName(name: string): boolean {
  return BUILTIN_SKILLS.includes(name) || getPackHiddenSlashSkills().has(name);
}

function isHttpOrHttpsUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function trustLevelLabel(level: SkillTrustLevel): string {
  switch (level) {
    case 'signed-trusted':
      return t('Signed & trusted');
    case 'signed-unpinned':
      return t('Signed (unpinned key)');
    case 'unsigned-digest-verified':
      return t('Digest verified');
  }
}

export function SkillsSettingsPanel() {
  const [skills, setSkills] = useState<any[]>([]);
  const [trustPolicy, setTrustPolicy] = useState<SkillTrustPolicySummary | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<'directory' | 'bundle'>('directory');

  // Local directory import state
  const [importPath, setImportPath] = useState('');
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);

  // Verified bundle (.sskill.tgz / URL) state
  const [bundleSource, setBundleSource] = useState('');
  const [bundleSha256, setBundleSha256] = useState('');
  const [verifyingBundle, setVerifyingBundle] = useState(false);
  const [installingBundle, setInstallingBundle] = useState(false);
  const [verifyReport, setVerifyReport] = useState<VerifiedSkillReport | null>(null);
  const [bundleStatus, setBundleStatus] = useState<string | null>(null);

  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchSkills = useCallback(async () => {
    if (!hasHostBridge()) return;
    setSkillsLoading(true);
    setError(null);
    try {
      const bridge = getHostBridge()!;
      const [skillsRes, policyRes] = await Promise.all([
        bridge.localBackend.request<{ skills: any[] }>({
          method: 'GET',
          path: '/api/v2/chat-agents/skills',
        }),
        bridge.localBackend
          .request<SkillTrustPolicySummary>({
            method: 'GET',
            path: '/api/v2/skills/trust-policy',
          })
          .catch(() => null),
      ]);
      setSkills(Array.isArray(skillsRes?.skills) ? skillsRes.skills : []);
      if (policyRes && Array.isArray(policyRes.installedProvenance)) {
        setTrustPolicy(policyRes);
      }
    } catch (err) {
      console.error('Failed to load skill list:', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSkillsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchSkills();
  }, [fetchSkills]);

  const provenanceById = useMemo(() => {
    const map = new Map<string, InstalledSkillProvenance>();
    for (const item of trustPolicy?.installedProvenance ?? []) {
      if (item && typeof item.id === 'string') {
        map.set(item.id.toLowerCase(), item);
      }
    }
    return map;
  }, [trustPolicy]);

  const handleBrowseFolder = async () => {
    if (!hasHostBridge()) return;
    try {
      const bridge = getHostBridge();
      if (bridge?.local?.selectDirectory) {
        setImportStatus(t('Opening folder picker...'));
        const result = await bridge.local.selectDirectory();
        if (result && !result.canceled && result.filePaths.length > 0) {
          const selectedPath = result.filePaths[0];
          setImportPath(selectedPath);
          setImportStatus(t('Selected path: {path}', { path: selectedPath }));
        } else {
          setImportStatus(t('Folder selection canceled'));
        }
      } else {
        setError(t('This version of the app does not support the folder picker'));
      }
    } catch (err) {
      console.error('Failed to select folder:', err);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportSkill = async () => {
    const trimmed = importPath.trim();
    if (!trimmed) return;
    setImporting(true);
    setError(null);
    setImportStatus(t('Importing local skill...'));
    try {
      const res = await getHostBridge()!.localBackend.request<{ success: boolean; name: string }>({
        method: 'POST',
        path: '/api/v2/chat-agents/skills/import',
        body: { path: trimmed },
      });
      if (res.success) {
        setImportPath('');
        setImportStatus(t('Import succeeded. Added skill "{name}"', { name: res.name }));
        await fetchSkills();
      } else {
        setError(t('Failed to import skill'));
        setImportStatus(t('Import failed: could not copy the skill to the runtime directory'));
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setError(errMsg);
      setImportStatus(t('Import error: {error}', { error: errMsg }));
    } finally {
      setImporting(false);
    }
  };

  const buildBundlePayload = () => {
    const source = bundleSource.trim();
    const expectedSha256 = bundleSha256.trim() || undefined;
    const isUrl = isHttpOrHttpsUrl(source);
    return {
      ...(isUrl ? { archiveUrl: source } : { archivePath: source }),
      ...(expectedSha256 ? { expectedSha256 } : {}),
    };
  };

  const handleVerifyBundle = async () => {
    const source = bundleSource.trim();
    if (!source || !hasHostBridge()) return;
    setVerifyingBundle(true);
    setError(null);
    setVerifyReport(null);
    setBundleStatus(t('Verifying skill bundle signature and file digests...'));
    try {
      const res = await getHostBridge()!.localBackend.request<VerifySkillBundleResponse>({
        method: 'POST',
        path: '/api/v2/skills/verify',
        body: buildBundlePayload(),
      });
      if (res.ok && res.report) {
        setVerifyReport(res.report);
        setBundleStatus(
          t('Verification passed: {id} v{version} ({trust})', {
            id: res.report.manifest.id,
            version: res.report.manifest.version,
            trust: trustLevelLabel(res.report.trustLevel),
          }),
        );
      } else {
        const msg = res.error || t('Skill bundle verification failed');
        setError(msg);
        setBundleStatus(msg);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setError(errMsg);
      setBundleStatus(errMsg);
    } finally {
      setVerifyingBundle(false);
    }
  };

  const handleInstallVerifiedBundle = async () => {
    const source = bundleSource.trim();
    if (!source || !hasHostBridge()) return;
    setInstallingBundle(true);
    setError(null);
    setBundleStatus(t('Verifying and installing skill bundle...'));
    try {
      const res = await getHostBridge()!.localBackend.request<InstallVerifiedSkillBundleResponse>({
        method: 'POST',
        path: '/api/v2/skills/install-verified',
        body: buildBundlePayload(),
      });
      if (res.success && res.name) {
        setBundleSource('');
        setBundleSha256('');
        setVerifyReport(null);
        setBundleStatus(
          t('Installed verified skill "{name}" ({trust})', {
            name: res.name,
            trust: res.trustLevel ? trustLevelLabel(res.trustLevel) : t('Digest verified'),
          }),
        );
        await fetchSkills();
      } else {
        const msg = res.error || t('Failed to install verified skill bundle');
        setError(msg);
        setBundleStatus(msg);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setError(errMsg);
      setBundleStatus(errMsg);
    } finally {
      setInstallingBundle(false);
    }
  };

  const handleDeleteSkill = async (name: string) => {
    if (isBuiltinSkillName(name)) return;
    setDeletingName(name);
    setError(null);
    try {
      const res = await getHostBridge()!.localBackend.request<{ success: boolean }>({
        method: 'DELETE',
        path: `/api/v2/chat-agents/skills/delete/${encodeURIComponent(name)}`,
      });
      if (res.success) {
        await fetchSkills();
      } else {
        setError(t('Failed to delete skill'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingName(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-agent-foreground">{t('Installed skills')}</h3>
          <p className="mt-1 text-xs leading-relaxed text-agent-muted-foreground">
            {t('Skills are available to experts and can be selected when you create one.')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setImportOpen((open) => !open)}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-agent-foreground px-3.5 text-xs font-medium text-agent-canvas transition-opacity hover:opacity-90"
          data-testid="skills-import-toggle"
        >
          <LuFolderOpen className="h-3.5 w-3.5" />
          {importOpen ? t('Close') : t('Add skill')}
        </button>
      </div>

      {importOpen && (
        <div className="space-y-3 border-t border-b border-agent-border/60 py-4">
          <div className="inline-flex rounded-agent-md border border-agent-border bg-agent-muted/40 p-0.5 text-xs">
            <button
              type="button"
              data-testid="skills-import-mode-directory"
              onClick={() => setImportMode('directory')}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${
                importMode === 'directory'
                  ? 'bg-agent-canvas text-agent-foreground shadow-xs'
                  : 'text-agent-muted-foreground hover:text-agent-foreground'
              }`}
            >
              {t('Local directory')}
            </button>
            <button
              type="button"
              data-testid="skills-import-mode-bundle"
              onClick={() => setImportMode('bundle')}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${
                importMode === 'bundle'
                  ? 'bg-agent-canvas text-agent-foreground shadow-xs'
                  : 'text-agent-muted-foreground hover:text-agent-foreground'
              }`}
            >
              {t('Verified bundle (.sskill.tgz)')}
            </button>
          </div>

          {importMode === 'directory' ? (
            <div className="space-y-2.5">
              <h4 className="text-xs font-medium text-agent-foreground">
                {t('Import local skill directory')}
              </h4>
              <p className="text-[0.6875rem] text-agent-muted-foreground">
                {t('Skills saved in the current project (or working directory) under')}{' '}
                <code>skills/{t('skill-name')}/</code>{' '}
                {t('appear in the list below automatically. No import needed.')}{' '}
                {t('You can also import other local directories here (any folder with')}{' '}
                <code>SKILL.md</code> {t('inside, for example')} <code>my-team/sql-tools</code>
                {t(').')}
              </p>
              <div className="flex gap-2">
                <div className="relative flex flex-1 items-center">
                  <input
                    type="text"
                    value={importPath}
                    onChange={(e) => setImportPath(e.target.value)}
                    placeholder={t(
                      'Enter a skill path, or click the button on the right to choose a folder',
                    )}
                    className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas pr-8 pl-3 text-xs text-agent-foreground focus:ring-2 focus:ring-agent-foreground/30 focus:outline-none"
                    disabled={importing}
                    data-testid="skills-import-path"
                  />
                  <button
                    type="button"
                    onClick={handleBrowseFolder}
                    disabled={importing}
                    className="absolute right-2.5 text-agent-muted-foreground transition-colors hover:text-agent-foreground"
                    title={t('Choose a local folder')}
                    data-testid="skills-import-browse"
                  >
                    <LuFolderOpen className="h-4 w-4" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleImportSkill}
                  disabled={importing || !importPath.trim()}
                  data-testid="skills-import-submit"
                  className={`h-8 rounded-full px-4 text-xs font-medium transition-all ${
                    importing || !importPath.trim()
                      ? 'cursor-not-allowed bg-agent-muted text-agent-muted-foreground'
                      : 'bg-agent-foreground text-agent-canvas hover:opacity-90'
                  }`}
                >
                  {importing ? (
                    <LuLoaderCircle className="h-3 w-3 animate-spin" />
                  ) : (
                    t('Import')
                  )}
                </button>
              </div>
              {importStatus && (
                <p
                  className="mt-1 rounded border border-agent-border/20 bg-agent-muted/10 px-2 py-1 text-[0.625rem] text-agent-muted-foreground"
                  data-testid="skills-import-status"
                >
                  {importStatus}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2.5" data-testid="skills-bundle-panel">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-medium text-agent-foreground">
                  {t('Install verified skill bundle')}
                </h4>
                {trustPolicy && (
                  <span
                    data-testid="skills-trust-policy-summary"
                    className="inline-flex items-center gap-1 rounded bg-agent-muted px-2 py-0.5 text-[0.625rem] text-agent-muted-foreground"
                  >
                    <LuShieldCheck className="h-3 w-3" />
                    {trustPolicy.requireSignature
                      ? t('Ed25519 signature required')
                      : t('Ed25519 signature & SHA-256 digest verification')}
                    {' · '}
                    {t('Trusted keys: {count}', {
                      count: trustPolicy.trustedKeyFingerprints.length,
                    })}
                  </span>
                )}
              </div>
              <p className="text-[0.6875rem] text-agent-muted-foreground">
                {t(
                  'Install a signed .sskill.tgz archive from an HTTPS URL or local path. Every file hash, manifest signature, and protected skill name is verified before unpacking.',
                )}
              </p>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  data-testid="skills-bundle-source"
                  value={bundleSource}
                  disabled={verifyingBundle || installingBundle}
                  onChange={(e) => {
                    setBundleSource(e.target.value);
                    setVerifyReport(null);
                  }}
                  placeholder={t('HTTPS URL or local .sskill.tgz path')}
                  className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3 text-xs text-agent-foreground focus:ring-2 focus:ring-agent-foreground/30 focus:outline-none"
                />
                <input
                  type="text"
                  data-testid="skills-bundle-sha256"
                  value={bundleSha256}
                  disabled={verifyingBundle || installingBundle}
                  onChange={(e) => {
                    setBundleSha256(e.target.value);
                    setVerifyReport(null);
                  }}
                  placeholder={t('Expected SHA-256 digest (optional for local archive)')}
                  className="h-8 w-full rounded-agent-md border border-agent-border bg-agent-canvas px-3 font-mono text-xs text-agent-foreground focus:ring-2 focus:ring-agent-foreground/30 focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="skills-bundle-verify"
                  disabled={verifyingBundle || installingBundle || !bundleSource.trim()}
                  onClick={() => void handleVerifyBundle()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-agent-border px-3.5 text-xs font-medium text-agent-foreground hover:bg-agent-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {verifyingBundle && <LuLoaderCircle className="h-3 w-3 animate-spin" />}
                  {t('Verify')}
                </button>
                <button
                  type="button"
                  data-testid="skills-bundle-install"
                  disabled={verifyingBundle || installingBundle || !bundleSource.trim()}
                  onClick={() => void handleInstallVerifiedBundle()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-agent-foreground px-4 text-xs font-medium text-agent-canvas hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {installingBundle && <LuLoaderCircle className="h-3 w-3 animate-spin" />}
                  {t('Install verified bundle')}
                </button>
              </div>

              {verifyReport && (
                <div
                  data-testid="skills-bundle-verify-report"
                  className="rounded-agent-md border border-emerald-500/30 bg-emerald-500/5 p-2.5 text-[0.6875rem] text-agent-foreground"
                >
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    <span>
                      {verifyReport.manifest.id} v{verifyReport.manifest.version}
                    </span>
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.625rem] text-emerald-700 dark:text-emerald-300">
                      {trustLevelLabel(verifyReport.trustLevel)}
                    </span>
                    {verifyReport.manifest.publisher && (
                      <span className="text-agent-muted-foreground">
                        {t('Publisher: {publisher}', {
                          publisher: verifyReport.manifest.publisher,
                        })}
                      </span>
                    )}
                    <span className="text-agent-muted-foreground">
                      {t('{count} verified files', { count: verifyReport.fileCount })}
                    </span>
                  </div>
                </div>
              )}

              {bundleStatus && (
                <p
                  data-testid="skills-bundle-status"
                  className="rounded border border-agent-border/20 bg-agent-muted/10 px-2 py-1 text-[0.625rem] text-agent-muted-foreground"
                >
                  {bundleStatus}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* Skills List */}
      <div className="space-y-2">
        <h4 className="text-sm font-semibold text-agent-foreground">{t('Available skills')}</h4>
        {skillsLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-agent-muted-foreground">
            <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />
            {t('Fetching loaded skills...')}
          </div>
        ) : skills.length === 0 ? (
          <p className="py-4 text-xs text-agent-muted-foreground italic">
            {t('No loaded skills yet')}
          </p>
        ) : (
          <div
            className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
            data-testid="skills-list"
          >
            {skills.map((skill) => {
              const origin = skill.origin as string | undefined;
              const isBuiltin =
                origin === 'builtin' ||
                (origin !== 'user' &&
                  origin !== 'workspace' &&
                  (skill.isBuiltin ?? isBuiltinSkillName(skill.name)));
              const isWorkspace = origin === 'workspace';
              const canUninstall = !isBuiltin && !isWorkspace && !isBuiltinSkillName(skill.name);
              const provenance = provenanceById.get(String(skill.name ?? '').toLowerCase());
              return (
                <div
                  key={skill.name}
                  className="flex min-h-28 items-start justify-between gap-3 rounded-agent-md border border-agent-border/60 bg-agent-canvas/70 p-4 transition-colors hover:border-agent-border hover:bg-agent-canvas"
                  data-testid={`skill-row-${skill.name}`}
                  data-skill-name={skill.name}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <LuBlocks className="h-3.5 w-3.5 flex-shrink-0 text-agent-muted-foreground" />
                      <span className="truncate text-xs font-medium text-agent-foreground">
                        {skill.displayName || skill.name}
                      </span>
                      {skill.displayName && (
                        <span className="truncate text-[0.625rem] text-agent-muted-foreground/70">
                          {skill.name}
                        </span>
                      )}
                      {provenance && (
                        <span className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 font-mono text-[0.5625rem] font-medium text-agent-muted-foreground">
                          v{provenance.version}
                        </span>
                      )}
                      {provenance && (
                        <span
                          data-testid={`skill-trust-badge-${skill.name}`}
                          title={
                            [
                              provenance.publisher
                                ? t('Publisher: {publisher}', { publisher: provenance.publisher })
                                : null,
                              provenance.signerFingerprintSha256
                                ? `Ed25519: ${provenance.signerFingerprintSha256.slice(0, 16)}…`
                                : null,
                              provenance.archiveSha256
                                ? `SHA-256: ${provenance.archiveSha256.slice(0, 16)}…`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ') || undefined
                          }
                          className={`inline-flex flex-shrink-0 origin-left scale-95 items-center gap-0.5 rounded px-1.5 py-0.2 text-[0.5625rem] font-medium ${
                            provenance.trustLevel === 'signed-trusted'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : provenance.trustLevel === 'signed-unpinned'
                                ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {provenance.trustLevel === 'signed-trusted' ? (
                            <LuShieldCheck className="h-2.5 w-2.5" />
                          ) : provenance.trustLevel === 'signed-unpinned' ? (
                            <LuShield className="h-2.5 w-2.5" />
                          ) : (
                            <LuShieldAlert className="h-2.5 w-2.5" />
                          )}
                          {trustLevelLabel(provenance.trustLevel)}
                        </span>
                      )}
                      {isBuiltin && (
                        <span className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 text-[0.5625rem] font-medium text-agent-muted-foreground">
                          {t('Built-in')}
                        </span>
                      )}
                      {isWorkspace && (
                        <span
                          className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 text-[0.5625rem] font-medium text-agent-muted-foreground"
                          title={t(
                            'From the skills/ folder of the project or working directory. Anything saved there appears in this list.',
                          )}
                        >
                          {t('Workspace')}
                        </span>
                      )}
                      {skill.layer === 'eager' ? (
                        <span
                          className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 text-[0.5625rem] font-medium text-agent-muted-foreground"
                          title={t(
                            'Always-on layer: the body is always injected into the system prompt',
                          )}
                        >
                          {t('Always on')}
                        </span>
                      ) : (
                        <span
                          className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 text-[0.5625rem] font-medium text-agent-muted-foreground"
                          title={t(
                            'On-demand layer: only listed in the catalog. The model loads it through the skill tool when needed.',
                          )}
                        >
                          {t('On demand')}
                        </span>
                      )}
                      {skill.modelInvocable === false && (
                        <span
                          className="flex-shrink-0 origin-left scale-95 rounded bg-agent-muted px-1 py-0.2 text-[0.5625rem] font-medium text-agent-muted-foreground"
                          title={t(
                            'disable-model-invocation: the model cannot call it. Trigger it manually with /name.',
                          )}
                        >
                          {t('Manual only')}
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <p className="line-clamp-2 text-[0.6875rem] leading-relaxed text-agent-muted-foreground">
                        {skill.description}
                      </p>
                    )}
                  </div>
                  {canUninstall && (
                    <button
                      type="button"
                      onClick={() => handleDeleteSkill(skill.name)}
                      disabled={deletingName === skill.name}
                      className="rounded-full p-1 text-agent-muted-foreground transition-colors hover:bg-agent-muted hover:text-agent-destructive"
                      title={t('Uninstall this skill')}
                      data-testid={`skill-uninstall-${skill.name}`}
                    >
                      {deletingName === skill.name ? (
                        <LuLoaderCircle className="h-3 w-3 animate-spin" />
                      ) : (
                        <LuTrash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="rounded-agent-md border border-agent-destructive/30 bg-agent-destructive/5 px-3 py-2 text-xs text-agent-destructive"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
