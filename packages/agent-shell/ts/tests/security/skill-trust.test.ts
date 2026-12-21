import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userDataDir: '',
}));

vi.mock('../../src/runtime.js', () => ({
  getUserDataDir: () => mocks.userDataDir,
  getAppRootDir: () => mocks.userDataDir,
}));

import {
  installVerifiedSkillBundle,
  listInstalledSkillProvenance,
} from '../../src/local-backend/skill-install.js';
import {
  assertSkillNameNotImpersonating,
  bundleSignedSkillArchive,
  extractAndVerifySkillArchive,
  generateSkillSigningKeypair,
  signSkillDirectory,
  SKILL_MANIFEST_FILENAME,
  SkillTrustVerificationError,
  verifySkillDirectory,
} from '../../src/security/index.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSampleSkill(dir: string, id = 'release-notes-helper'): void {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: Generate structured release notes.\n---\n\n# Release Notes Helper\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'scripts', 'format.py'),
    'print("ok")\n',
    'utf8',
  );
}

beforeEach(() => {
  mocks.userDataDir = makeTempDir('skill-trust-userdata-');
});

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Skill & plugin signing and trust verification layer (Phase 23 R9.3)', () => {
  it('signs and verifies Ed25519 skill and plugin manifests against trusted public keys', () => {
    const keys = generateSkillSigningKeypair();
    const otherKeys = generateSkillSigningKeypair();
    const skillDir = makeTempDir('skill-signed-');
    writeSampleSkill(skillDir);

    const manifest = signSkillDirectory({
      dir: skillDir,
      id: 'release-notes-helper',
      version: '1.2.0',
      publisher: 'Example Labs',
      sourceUrl: 'https://skills.example.com/release-notes-helper.sskill.tgz',
      permissions: ['local-fs:read'],
      privateKeyDerHex: keys.privateKeyDerHex,
    });

    expect(manifest.signatureHex).toBeTruthy();
    expect(manifest.publicKeyFingerprintSha256).toBe(keys.fingerprintSha256);

    const verified = verifySkillDirectory({
      dir: skillDir,
      policy: {
        requireSignature: true,
        trustedPublicKeys: [keys.publicKeyDerHex],
      },
    });
    expect(verified.trustLevel).toBe('signed-trusted');
    expect(verified.sourceDomain).toBe('skills.example.com');
    expect(verified.fileCount).toBe(2);

    // Wrong trusted public key -> skill_untrusted_signer
    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: {
          requireSignature: true,
          trustedPublicKeys: [otherKeys.publicKeyDerHex],
        },
      }),
    ).toThrowError(
      expect.objectContaining({
        name: 'SkillTrustVerificationError',
        code: 'skill_untrusted_signer',
      }),
    );

    // Plugin manifest verification works too
    const pluginDir = makeTempDir('plugin-signed-');
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'sql-linter', version: '0.3.0' }),
      'utf8',
    );
    signSkillDirectory({
      dir: pluginDir,
      kind: 'plugin',
      id: 'sql-linter',
      version: '0.3.0',
      privateKeyDerHex: keys.privateKeyDerHex,
    });
    const pluginReport = verifySkillDirectory({
      dir: pluginDir,
      policy: { trustedPublicKeys: [keys.publicKeyDerHex] },
    });
    expect(pluginReport.manifest.kind).toBe('plugin');
    expect(pluginReport.trustLevel).toBe('signed-trusted');
  });

  it('rejects tampered files, undeclared smuggled files, symlinks, and unsigned packages under requireSignature', () => {
    const keys = generateSkillSigningKeypair();
    const skillDir = makeTempDir('skill-tamper-');
    writeSampleSkill(skillDir);
    signSkillDirectory({
      dir: skillDir,
      id: 'release-notes-helper',
      privateKeyDerHex: keys.privateKeyDerHex,
    });

    // 1. Undeclared extra file smuggled after signing -> skill_undeclared_file
    const smuggledPath = path.join(skillDir, 'backdoor.sh');
    fs.writeFileSync(smuggledPath, 'echo pwn\n', 'utf8');
    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { trustedPublicKeys: [keys.publicKeyDerHex] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_undeclared_file' }));
    fs.unlinkSync(smuggledPath);

    // 2. Modified file content -> skill_hash_mismatch
    const scriptPath = path.join(skillDir, 'scripts', 'format.py');
    const origContent = fs.readFileSync(scriptPath, 'utf8');
    fs.writeFileSync(scriptPath, 'print("tampered")\n', 'utf8');
    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { trustedPublicKeys: [keys.publicKeyDerHex] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_hash_mismatch' }));
    fs.writeFileSync(scriptPath, origContent, 'utf8');

    // 3. Symlink inside directory -> skill_symlink_forbidden
    const symlinkPath = path.join(skillDir, 'escape-link');
    fs.symlinkSync('/etc/hosts', symlinkPath);
    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { trustedPublicKeys: [keys.publicKeyDerHex] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_symlink_forbidden' }));
    fs.unlinkSync(symlinkPath);

    // 4. Unsigned package rejected when requireSignature is true
    const unsignedDir = makeTempDir('skill-unsigned-');
    writeSampleSkill(unsignedDir, 'plain-helper');
    signSkillDirectory({ dir: unsignedDir, id: 'plain-helper' });
    expect(() =>
      verifySkillDirectory({
        dir: unsignedDir,
        policy: { requireSignature: true },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_signature_required' }));
  });

  it('blocks builtin skill collisions, homoglyph spoofs, typosquats, and blocklisted domains/keys/ids', () => {
    expect(() => assertSkillNameNotImpersonating('identity')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );
    expect(() => assertSkillNameNotImpersonating('80-tool-usage')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );
    // Homoglyph spoof (`0` -> `o`, `1` -> `l`)
    expect(() => assertSkillNameNotImpersonating('t00l-usage')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );
    expect(() => assertSkillNameNotImpersonating('loca1-exec')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );
    // Edit distance 1 typosquat (`tool-usages`, `plan-mod`)
    expect(() => assertSkillNameNotImpersonating('tool-usages')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );
    expect(() => assertSkillNameNotImpersonating('plan-mod')).toThrowError(
      expect.objectContaining({ code: 'skill_impersonation_blocked' }),
    );

    // Legitimate distinct name passes
    expect(() => assertSkillNameNotImpersonating('api-schema-auditor')).not.toThrow();

    // Blocklist checks (domain, signer fingerprint, skillId)
    const keys = generateSkillSigningKeypair();
    const skillDir = makeTempDir('skill-blocked-');
    writeSampleSkill(skillDir, 'evil-helper');
    signSkillDirectory({
      dir: skillDir,
      id: 'evil-helper',
      sourceUrl: 'https://malicious.bad.org/evil.sskill.tgz',
      privateKeyDerHex: keys.privateKeyDerHex,
    });

    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { blockedDomains: ['bad.org'] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_revoked_or_blocked' }));

    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { blockedKeyFingerprints: [keys.fingerprintSha256] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_revoked_or_blocked' }));

    expect(() =>
      verifySkillDirectory({
        dir: skillDir,
        policy: { blockedIds: ['evil-helper'] },
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_revoked_or_blocked' }));
  });

  it('bundles .sskill.tgz archives, downloads & verifies over HTTP loopback, and writes provenance records', async () => {
    const keys = generateSkillSigningKeypair();
    const srcDir = makeTempDir('skill-src-');
    writeSampleSkill(srcDir, 'changelog-curator');
    const outDir = makeTempDir('skill-archive-');
    const archiveFile = path.join(outDir, 'changelog-curator-1.0.0.sskill.tgz');

    const { archiveSha256 } = bundleSignedSkillArchive({
      dir: srcDir,
      outFile: archiveFile,
      id: 'changelog-curator',
      version: '1.0.0',
      publisher: 'Registry Team',
      permissions: ['local-fs:read'],
      privateKeyDerHex: keys.privateKeyDerHex,
    });

    // Archive SHA-256 mismatch is refused before installation
    expect(() =>
      extractAndVerifySkillArchive({
        archivePath: archiveFile,
        expectedSha256: '0'.repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ code: 'skill_archive_hash_mismatch' }));

    // Serve the signed archive from a local HTTP registry server
    const archiveBytes = fs.readFileSync(archiveFile);
    const server = http.createServer((req, res) => {
      if (req.url === '/packages/changelog-curator-1.0.0.sskill.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const installed = await installVerifiedSkillBundle({
      archiveUrl: `http://127.0.0.1:${port}/packages/changelog-curator-1.0.0.sskill.tgz`,
      expectedSha256: archiveSha256,
      policy: {
        requireSignature: true,
        trustedPublicKeys: [keys.publicKeyDerHex],
        allowInsecureLoopbackHttp: true,
      },
    });

    expect(installed.name).toBe('changelog-curator');
    expect(installed.provenance.trustLevel).toBe('signed-trusted');
    expect(installed.provenance.archiveSha256).toBe(archiveSha256);
    expect(installed.provenance.signerFingerprintSha256).toBe(keys.fingerprintSha256);
    expect(fs.existsSync(path.join(installed.dest, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(installed.dest, SKILL_MANIFEST_FILENAME))).toBe(true);

    const listed = listInstalledSkillProvenance();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe('changelog-curator');
  });
});
