import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();

vi.mock('@/lib/host-bridge', () => ({
  hasHostBridge: () => true,
  getHostBridge: () => ({
    localBackend: { request },
    local: {},
  }),
}));

const { SkillsSettingsPanel } = await import('./SkillsSettingsPanel');

beforeEach(() => {
  request.mockReset();
});

afterEach(cleanup);

describe('SkillsSettingsPanel', () => {
  it('shows a 工作区 badge and hides uninstall for workspace skills', async () => {
    request.mockResolvedValue({
      skills: [
        {
          name: 'compute-recursion',
          displayName: '递归函数计算',
          description: '算递推第 n 项',
          origin: 'workspace',
          isBuiltin: false,
          layer: 'catalog',
          modelInvocable: false,
        },
      ],
    });
    render(<SkillsSettingsPanel />);
    const row = await screen.findByTestId('skill-row-compute-recursion');
    expect(row.textContent).toContain('Workspace');
    expect(row.textContent).not.toContain('Built-in');
    expect(screen.queryByTestId('skill-uninstall-compute-recursion')).toBeNull();
  });

  it('keeps uninstall on imported user skills', async () => {
    request.mockResolvedValue({
      skills: [
        {
          name: 'frontend-design',
          displayName: '',
          description: 'UI skill',
          origin: 'user',
          isBuiltin: false,
          layer: 'catalog',
          modelInvocable: true,
        },
      ],
    });
    render(<SkillsSettingsPanel />);
    await screen.findByTestId('skill-row-frontend-design');
    expect(screen.getByTestId('skill-uninstall-frontend-design')).toBeTruthy();
  });

  it('renders trust provenance badges and verifies + installs .sskill.tgz bundles', async () => {
    let installedSigned = false;
    request.mockImplementation(async (input: { method: string; path: string; body?: any }) => {
      if (input.method === 'GET' && input.path === '/api/v2/chat-agents/skills') {
        return {
          skills: installedSigned
            ? [
                {
                  name: 'audit-helper',
                  displayName: 'Audit Helper',
                  description: 'Signed audit skill',
                  origin: 'user',
                  isBuiltin: false,
                  layer: 'catalog',
                  modelInvocable: true,
                },
              ]
            : [],
        };
      }
      if (input.method === 'GET' && input.path === '/api/v2/skills/trust-policy') {
        return {
          requireSignature: true,
          trustedKeyFingerprints: ['abcd1234ef567890'],
          protectedNames: ['00-identity'],
          blockedDomains: [],
          blockedIds: [],
          installedProvenance: installedSigned
            ? [
                {
                  formatVersion: 1,
                  installedAt: '2026-12-22T00:00:00.000Z',
                  kind: 'skill',
                  id: 'audit-helper',
                  version: '1.2.0',
                  publisher: 'Acme Security',
                  sourceDomain: 'skills.acme.example',
                  archiveSha256: 'a'.repeat(64),
                  trustLevel: 'signed-trusted',
                  signerFingerprintSha256: 'b'.repeat(64),
                  permissions: [],
                },
              ]
            : [],
        };
      }
      if (input.method === 'POST' && input.path === '/api/v2/skills/verify') {
        return {
          ok: true,
          report: {
            manifest: {
              formatVersion: 1,
              kind: 'skill',
              id: 'audit-helper',
              version: '1.2.0',
              publisher: 'Acme Security',
              files: { 'SKILL.md': 'c'.repeat(64) },
            },
            trustLevel: 'signed-trusted',
            signerFingerprintSha256: 'b'.repeat(64),
            sourceDomain: 'skills.acme.example',
            archiveSha256: 'a'.repeat(64),
            fileCount: 1,
          },
        };
      }
      if (input.method === 'POST' && input.path === '/api/v2/skills/install-verified') {
        installedSigned = true;
        return {
          success: true,
          name: 'audit-helper',
          trustLevel: 'signed-trusted',
        };
      }
      return {};
    });

    render(<SkillsSettingsPanel />);
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/api/v2/skills/trust-policy' }),
      );
    });

    fireEvent.click(screen.getByTestId('skills-import-toggle'));
    fireEvent.click(screen.getByTestId('skills-import-mode-bundle'));

    expect(screen.getByTestId('skills-trust-policy-summary').textContent).toContain(
      'Ed25519 signature required',
    );

    fireEvent.change(screen.getByTestId('skills-bundle-source'), {
      target: { value: 'https://skills.acme.example/audit-helper-1.2.0.sskill.tgz' },
    });
    fireEvent.change(screen.getByTestId('skills-bundle-sha256'), {
      target: { value: 'a'.repeat(64) },
    });

    fireEvent.click(screen.getByTestId('skills-bundle-verify'));
    const reportEl = await screen.findByTestId('skills-bundle-verify-report');
    expect(reportEl.textContent).toContain('audit-helper v1.2.0');
    expect(reportEl.textContent).toContain('Signed & trusted');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: '/api/v2/skills/verify',
      body: {
        archiveUrl: 'https://skills.acme.example/audit-helper-1.2.0.sskill.tgz',
        expectedSha256: 'a'.repeat(64),
      },
    });

    fireEvent.click(screen.getByTestId('skills-bundle-install'));
    const row = await screen.findByTestId('skill-row-audit-helper');
    expect(row.textContent).toContain('v1.2.0');
    expect(screen.getByTestId('skill-trust-badge-audit-helper').textContent).toContain(
      'Signed & trusted',
    );
  });
});
