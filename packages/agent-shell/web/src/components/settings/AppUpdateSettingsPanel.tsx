import { LuInfo } from 'react-icons/lu';
import { BRAND_NAME, getBrandFramework } from '@/brand';
import { useAppRelease } from '@/components/SidebarRelease';
import { t } from '@/i18n';
import { SettingRow, SettingSection } from './primitives';

function frameworkHost(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

/**
 * 版本与更新面板：
 *   - 独立挂载（未传 showFallbackBrand）且无桌面版本信息时保持返回 null，兼容存量单测；
 *   - 在「关于」子页（showFallbackBrand=true）常驻展示应用名称与当前版本号，不额外渲染冗余二级标题。
 */
export function AppUpdateSettingsPanel({
  showFallbackBrand = false,
}: {
  showFallbackBrand?: boolean;
} = {}) {
  const release = useAppRelease();
  const framework = getBrandFramework();
  if (!release.version && !showFallbackBrand) return null;

  const detail =
    release.actionTitle && release.actionTitle !== release.actionLabel
      ? release.actionTitle
      : null;

  const body = (
    <div className="space-y-4">
      <SettingSection>
        <SettingRow
          title={release.version ? t('Current version') : BRAND_NAME}
          description={
            <>
              {release.version ? (
                <span className="tabular-nums" data-testid="settings-app-version">
                  v{release.version}
                </span>
              ) : (
                <span data-testid="settings-app-version">{t('Web client')}</span>
              )}
              {detail ? <span className="mt-1 block">{detail}</span> : null}
            </>
          }
          control={
            release.actionLabel ? (
              <button
                type="button"
                className={[
                  'flex h-7 shrink-0 items-center rounded-full px-3 text-xs transition-colors',
                  release.emphasize
                    ? 'bg-agent-foreground font-medium text-agent-canvas hover:opacity-90'
                    : 'border border-agent-border text-agent-foreground hover:bg-agent-foreground/5',
                  release.clickable ? '' : 'cursor-default opacity-60',
                ].join(' ')}
                data-testid="settings-app-update"
                title={release.actionTitle}
                disabled={!release.clickable}
                onClick={release.run}
              >
                {release.actionLabel}
              </button>
            ) : null
          }
        />
      </SettingSection>

      {framework ? (
        <SettingSection title={t('Framework')} testId="settings-section-framework">
          <SettingRow
            align="start"
            title={framework.name}
            description={
              <>
                <p>{t(framework.summary)}</p>
                <a
                  href={framework.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1.5 inline-flex text-agent-foreground underline decoration-agent-border underline-offset-2 hover:decoration-agent-foreground"
                  data-testid="settings-framework-link"
                >
                  {frameworkHost(framework.url)}
                </a>
              </>
            }
          />
        </SettingSection>
      ) : null}

      {release.releaseNotes ? (
        <div
          className="rounded-lg border border-agent-border/70 bg-agent-muted/20 p-3.5 text-xs"
          data-testid="settings-app-release-notes"
        >
          <p className="font-medium text-agent-foreground">
            {release.availableVersion
              ? t('Release notes · v{version}', { version: release.availableVersion })
              : t('Release notes')}
          </p>
          <div className="mt-1.5 whitespace-pre-line leading-relaxed text-agent-muted-foreground">
            {release.releaseNotes}
          </div>
        </div>
      ) : null}
    </div>
  );

  if (showFallbackBrand) {
    return body;
  }

  return (
    <section className="space-y-2" data-testid="settings-section-update">
      <h2 className="flex items-center gap-1.5 text-xs font-semibold text-agent-foreground">
        <LuInfo className="h-3.5 w-3.5 text-agent-muted-foreground" />
        {t('About')}
      </h2>
      {body}
    </section>
  );
}
