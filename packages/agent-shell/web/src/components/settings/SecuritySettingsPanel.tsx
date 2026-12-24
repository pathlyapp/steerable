import { useCallback, useEffect, useState } from 'react';
import { LuLoaderCircle } from 'react-icons/lu';
import { t } from '@/i18n';
import { hasHostBridge } from '@/lib/host-bridge';
import {
  getSidecarSandboxPosture,
  type EgressPosture,
  type SidecarSandboxPosture,
} from '@/lib/local-api';
import { SettingRow, SettingStatusBadge } from './primitives';

/**
 * SecuritySettingsPanel — W4-3 layer-1（sidecar 进程沙箱）态势的持久披露。
 *
 * 采用 Codex 式细分割线行与直观状态徽标，同时完整保留诚实告知语义：
 * 收容失败明确披露「无法收容、已拒绝启动」，部分强制明确标注「partial」。
 */

type PostureReason = SidecarSandboxPosture['reason'];

const REFUSED_REASON_TEXT: Partial<Record<PostureReason, string>> = {
  platform_unsupported: 'No process sandbox backend is available on this platform',
  seatbelt_missing: '/usr/bin/sandbox-exec not found',
  profile_failed: 'Failed to generate the sandbox configuration (Seatbelt profile)',
  wrap_failed: 'The Linux process sandbox (bwrap / Landlock) could not wrap the sidecar',
  helper_missing: 'win-spawn-helper.exe not found',
};

const OPT_OUT_REASON_TEXT: Partial<Record<PostureReason, string>> = {
  disabled_by_option: 'Turned off with sandbox: false',
  disabled_by_env: 'Turned off with STEERABLE_SIDECAR_SANDBOX=0',
};

function activeHeadline(backend: SidecarSandboxPosture['backend']): string {
  switch (backend) {
    case 'seatbelt':
      return t('Seatbelt · partial enforcement');
    case 'bwrap':
      return t('bwrap · partial enforcement');
    case 'landlock':
      return t('Landlock · partial enforcement');
    case 'windows-restricted-token':
      return t('Windows restricted token · partial enforcement');
    case 'none':
      return t('Not sandboxed');
  }
}

function activeBody(backend: SidecarSandboxPosture['backend']): string {
  switch (backend) {
    case 'seatbelt':
      return t(
        'The sidecar process runs under macOS Seatbelt: writes are limited to ~/.steerable and the temp directory. Outbound network to remote hosts can only be limited by port (Seatbelt does not recognize host names), so this is recorded as "partial" rather than "full".',
      );
    case 'bwrap':
      return t(
        'The sidecar process runs under bubblewrap: writes are limited to ~/.steerable and the temp directory. Outbound network stays open (the sidecar needs to reach the LLM), so this is recorded as "partial".',
      );
    case 'landlock':
      return t(
        'The sidecar process runs under Linux Landlock: writes are limited to ~/.steerable and the temp directory. Outbound network stays open (the sidecar needs to reach the LLM), so this is recorded as "partial".',
      );
    case 'windows-restricted-token':
      return t(
        'The sidecar process runs under a Windows restricted token (Sub-Medium integrity) + Job Object: writes are limited to ~/.steerable, and host private storage (credentials, OAuth vault, memory) denies reads. Kernel network filtering (WFP) is not used without elevation, so this is recorded as "partial".',
      );
    case 'none':
      return '';
  }
}

function EgressPostureRow({ egress }: { egress: EgressPosture }) {
  if (egress.mode === 'per-host-proxy') {
    return (
      <SettingRow
        title={t('Outbound network control')}
        badge={<SettingStatusBadge tone="success">{t('Active')}</SettingStatusBadge>}
        description={t(
          'Egress control: the per-host allowlist proxy is active. Requests outside the allowlist ask you to allow them one by one (valid for this session only).',
        )}
      />
    );
  }
  if (egress.mode === 'disabled') {
    return (
      <SettingRow
        title={t('Outbound network control')}
        badge={<SettingStatusBadge tone="neutral">{t('Off')}</SettingStatusBadge>}
        description={t('Egress control: off{reason}.', {
          reason: egress.reason ? ` — ${egress.reason}` : '',
        })}
      />
    );
  }
  return (
    <SettingRow
      title={t('Outbound network control')}
      badge={<SettingStatusBadge tone="warning">{t('Fallback')}</SettingStatusBadge>}
      description={
        <span className="text-amber-600 dark:text-amber-400">
          {t('Egress control: fell back to port level (coarser control){reason}.', {
            reason: egress.reason ? ` — ${egress.reason}` : '',
          })}
        </span>
      }
    />
  );
}

export function SecuritySettingsPanel() {
  const [posture, setPosture] = useState<SidecarSandboxPosture | null>(null);
  const [egress, setEgress] = useState<EgressPosture | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  const fetchPosture = useCallback(async () => {
    if (!hasHostBridge()) return;
    setLoading(true);
    setUnavailable(null);
    try {
      const res = await getSidecarSandboxPosture();
      setPosture(res.posture ?? null);
      setEgress(res.egress ?? null);
      if (!res.posture) setUnavailable(t('Could not read sandbox status'));
    } catch {
      setPosture(null);
      setEgress(null);
      setUnavailable(t('Sidecar not ready — could not read sandbox status'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchPosture();
  }, [fetchPosture]);

  const refusedReason = posture ? REFUSED_REASON_TEXT[posture.reason] : undefined;
  const optOutReason = posture ? OPT_OUT_REASON_TEXT[posture.reason] : undefined;

  if (!hasHostBridge()) {
    return (
      <p className="py-2 text-xs text-agent-muted-foreground">
        {t('Open this in the desktop app')}
      </p>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-agent-muted-foreground">
        <LuLoaderCircle className="h-3.5 w-3.5 animate-spin" />
        {t('Loading sandbox status...')}
      </div>
    );
  }

  if (unavailable) {
    return <p className="py-2 text-xs text-agent-muted-foreground">{unavailable}</p>;
  }

  return (
    <div className="divide-y divide-agent-border/60 border-t border-b border-agent-border/60">
      {posture && refusedReason ? (
        <div className="py-3.5">
          <div className="space-y-1.5 rounded-agent-md border border-agent-destructive/20 bg-agent-destructive/10 p-3 text-xs text-agent-destructive">
            <p className="font-medium">
              {t('Cannot contain the process, so startup was refused — {reason}.', {
                reason: t(refusedReason),
              })}
            </p>
            <p>
              {t(
                'The sidecar process that holds the provider API keys did not start, so it is not running without isolation either.',
              )}{' '}
              {t(
                'The only way to run it unsandboxed is to set STEERABLE_SIDECAR_SANDBOX=0 explicitly.',
              )}
            </p>
            <p>
              {t(
                'For isolation, install the containment backend for your platform (macOS Seatbelt, Linux bwrap/Landlock, Windows win-spawn-helper), or run this app in a container.',
              )}
            </p>
          </div>
        </div>
      ) : posture && optOutReason ? (
        <SettingRow
          align="start"
          title={t('Turned off manually — {reason}.', { reason: t(optOutReason) })}
          badge={<SettingStatusBadge tone="neutral">{t('Off')}</SettingStatusBadge>}
          description={t(
            'The sidecar process (which holds the provider API keys) runs without OS isolation. To restore it, remove the setting and restart the app.',
          )}
        />
      ) : posture ? (
        <SettingRow
          align="start"
          title={activeHeadline(posture.backend)}
          badge={
            posture.backend === 'none' ? (
              <SettingStatusBadge tone="neutral">{t('Off')}</SettingStatusBadge>
            ) : (
              <SettingStatusBadge tone="success">{t('Active')}</SettingStatusBadge>
            )
          }
          description={activeBody(posture.backend)}
        />
      ) : null}

      {egress && <EgressPostureRow egress={egress} />}
    </div>
  );
}
