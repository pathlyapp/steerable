/**
 * Signed Skill & Plugin Manifest, SHA-256 Digest & Ed25519 Trust Verifier
 * (Phase 23 R9.3).
 *
 * Provides deterministic manifest signing (`skill-manifest.sig.json`),
 * `.sskill.tgz` archive bundling, fail-closed verification (symlink refusal,
 * path traversal refusal, per-file SHA-256 verification, undeclared file
 * refusal, Ed25519 signature verification), builtin skill impersonation /
 * typosquatting protection, revocation/domain blocklist checks, and verified
 * remote/archive installation with provenance audit records.
 */

import { execFileSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHELL_BUILTIN_SKILLS } from '../local-backend/skill-loader.js';
import { readBoundedResponseBytes } from '../capabilities/image-gen/storage.js';

export const SKILL_MANIFEST_FILENAME = 'skill-manifest.sig.json';
export const SKILL_PROVENANCE_FILENAME = 'skill-provenance.json';
export const MAX_SKILL_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_SKILL_FETCH_TIMEOUT_MS = 30_000;

export type ExtensionArtifactKind = 'skill' | 'plugin';

export type SkillTrustLevel =
  | 'signed-trusted'
  | 'signed-unpinned'
  | 'unsigned-digest-verified';

export interface SignedSkillManifest {
  readonly formatVersion: 1;
  readonly kind: ExtensionArtifactKind;
  readonly id: string;
  readonly version: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly sourceUrl?: string;
  readonly permissions?: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly publicKeyDerHex?: string;
  readonly publicKeyFingerprintSha256?: string;
  readonly signatureHex?: string;
}

export interface SkillTrustPolicy {
  readonly requireSignature?: boolean;
  readonly trustedPublicKeys?: readonly string[];
  readonly protectedNames?: readonly string[];
  readonly blockedIds?: readonly string[];
  readonly blockedSha256?: readonly string[];
  readonly blockedKeyFingerprints?: readonly string[];
  readonly blockedDomains?: readonly string[];
  readonly allowedDomains?: readonly string[];
  readonly allowInsecureLoopbackHttp?: boolean;
}

export interface VerifiedSkillReport {
  readonly manifest: SignedSkillManifest;
  readonly trustLevel: SkillTrustLevel;
  readonly signerFingerprintSha256: string | null;
  readonly sourceDomain: string | null;
  readonly archiveSha256: string | null;
  readonly fileCount: number;
}

export interface InstalledSkillProvenance {
  readonly formatVersion: 1;
  readonly installedAt: string;
  readonly kind: ExtensionArtifactKind;
  readonly id: string;
  readonly version: string;
  readonly publisher?: string;
  readonly sourceUrl?: string;
  readonly sourceDomain: string | null;
  readonly archiveSha256: string | null;
  readonly trustLevel: SkillTrustLevel;
  readonly signerFingerprintSha256: string | null;
  readonly permissions: readonly string[];
}

export interface RemoteSkillIndexEntry {
  readonly id: string;
  readonly kind?: ExtensionArtifactKind;
  readonly version: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly archiveUrl: string;
  readonly archiveSha256: string;
  readonly permissions?: readonly string[];
}

export interface SignedRemoteSkillIndex {
  readonly formatVersion: 1;
  readonly registryId: string;
  readonly updatedAt: string;
  readonly skills: readonly RemoteSkillIndexEntry[];
  readonly publicKeyDerHex?: string;
  readonly signatureHex?: string;
}

export type SkillTrustErrorCode =
  | 'skill_symlink_forbidden'
  | 'skill_invalid_path'
  | 'skill_missing_manifest'
  | 'skill_malformed_manifest'
  | 'skill_missing_entry'
  | 'skill_hash_mismatch'
  | 'skill_undeclared_file'
  | 'skill_archive_hash_mismatch'
  | 'skill_signature_required'
  | 'skill_untrusted_signer'
  | 'skill_invalid_signature'
  | 'skill_impersonation_blocked'
  | 'skill_revoked_or_blocked'
  | 'skill_disallowed_url';

export class SkillTrustVerificationError extends Error {
  readonly code: SkillTrustErrorCode;

  constructor(code: SkillTrustErrorCode, message: string) {
    super(message);
    this.name = 'SkillTrustVerificationError';
    this.code = code;
  }
}

export function sha256Hex(bytes: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function publicKeyFingerprintFromDerHex(publicKeyDerHex: string): string {
  return sha256Hex(Buffer.from(publicKeyDerHex.trim(), 'hex'));
}

export function generateSkillSigningKeypair(): {
  readonly publicKeyDerHex: string;
  readonly privateKeyDerHex: string;
  readonly fingerprintSha256: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyDerHex = publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('hex');
  const privateKeyDerHex = privateKey
    .export({ type: 'pkcs8', format: 'der' })
    .toString('hex');
  return {
    publicKeyDerHex,
    privateKeyDerHex,
    fingerprintSha256: publicKeyFingerprintFromDerHex(publicKeyDerHex),
  };
}

function derivePublicKeyDerHexFromPrivate(privateKeyDerHex: string): string {
  const privKey = createPrivateKey({
    key: Buffer.from(privateKeyDerHex, 'hex'),
    format: 'der',
    type: 'pkcs8',
  });
  return createPublicKey(privKey)
    .export({ type: 'spki', format: 'der' })
    .toString('hex');
}

export function canonicalSkillManifestPayload(
  manifest: Omit<SignedSkillManifest, 'signatureHex'>,
): string {
  const sortedFiles = Object.fromEntries(
    Object.entries(manifest.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const sortedPermissions = manifest.permissions ? [...manifest.permissions] : undefined;
  return JSON.stringify({
    formatVersion: manifest.formatVersion,
    kind: manifest.kind,
    id: manifest.id,
    version: manifest.version,
    ...(manifest.publisher ? { publisher: manifest.publisher } : {}),
    ...(manifest.description ? { description: manifest.description } : {}),
    ...(manifest.sourceUrl ? { sourceUrl: manifest.sourceUrl } : {}),
    ...(sortedPermissions ? { permissions: sortedPermissions } : {}),
    files: sortedFiles,
    ...(manifest.publicKeyDerHex ? { publicKeyDerHex: manifest.publicKeyDerHex } : {}),
    ...(manifest.publicKeyFingerprintSha256
      ? { publicKeyFingerprintSha256: manifest.publicKeyFingerprintSha256 }
      : {}),
  });
}

function validateRelativeEntryPath(relPath: string): void {
  if (
    !relPath ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    path.posix.isAbsolute(relPath) ||
    relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new SkillTrustVerificationError(
      'skill_invalid_path',
      `Invalid or traversal path "${relPath}" inside skill/plugin bundle`,
    );
  }
}

export function scanSkillDirectoryNoSymlinks(
  rootDir: string,
  relPrefix = '',
): Record<string, string> {
  const files: Record<string, string> = {};
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === '.git' ||
      entry.name === 'node_modules' ||
      entry.name === '__pycache__' ||
      entry.name === '.DS_Store' ||
      entry.name === SKILL_MANIFEST_FILENAME ||
      entry.name === SKILL_PROVENANCE_FILENAME
    ) {
      continue;
    }
    const full = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    validateRelativeEntryPath(rel);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      throw new SkillTrustVerificationError(
        'skill_symlink_forbidden',
        `Symlink "${rel}" is forbidden inside a skill or plugin package`,
      );
    }
    if (lstat.isDirectory()) {
      Object.assign(files, scanSkillDirectoryNoSymlinks(full, rel));
    } else if (lstat.isFile()) {
      files[rel] = sha256Hex(fs.readFileSync(full));
    }
  }
  return files;
}

function homoglyphSkeleton(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/[_.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/0/g, 'o')
    .replace(/1/g, 'l');
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    // Adjacent transposition check
    if (
      edits === 0 &&
      a.length === b.length &&
      i + 1 < a.length &&
      a[i] === b[j + 1] &&
      a[i + 1] === b[j]
    ) {
      edits += 1;
      i += 2;
      j += 2;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) {
      i += 1;
    } else if (b.length > a.length) {
      j += 1;
    } else {
      i += 1;
      j += 1;
    }
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

export function listProtectedBuiltinSkillNames(extra?: readonly string[]): string[] {
  const set = new Set<string>();
  for (const item of SHELL_BUILTIN_SKILLS) {
    set.add(item.dir.toLowerCase());
    set.add(item.name.toLowerCase());
  }
  for (const name of extra ?? []) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) set.add(trimmed);
  }
  return [...set];
}

export function assertSkillNameNotImpersonating(
  candidateId: string,
  extraProtectedNames?: readonly string[],
): void {
  const normalized = candidateId.trim().toLowerCase();
  if (!normalized || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalized)) {
    throw new SkillTrustVerificationError(
      'skill_invalid_path',
      `Invalid skill/plugin identifier "${candidateId}" (must match /^[a-z0-9][a-z0-9_-]{0,63}$/)`,
    );
  }

  const protectedList = listProtectedBuiltinSkillNames(extraProtectedNames);
  const candidateSkeleton = homoglyphSkeleton(normalized);

  for (const builtin of protectedList) {
    if (normalized === builtin) {
      throw new SkillTrustVerificationError(
        'skill_impersonation_blocked',
        `Skill/plugin "${candidateId}" collides with protected builtin skill "${builtin}"`,
      );
    }
    const builtinSkeleton = homoglyphSkeleton(builtin);
    if (candidateSkeleton === builtinSkeleton) {
      throw new SkillTrustVerificationError(
        'skill_impersonation_blocked',
        `Skill/plugin "${candidateId}" visually impersonates protected builtin skill "${builtin}"`,
      );
    }
    // Strip leading numeric ordering prefix from builtin dir (e.g. `85-local-exec` -> `local-exec`)
    const strippedBuiltin = builtin.replace(/^\d+-/, '');
    if (
      strippedBuiltin.length >= 5 &&
      normalized.length >= 5 &&
      editDistanceAtMostOne(normalized, strippedBuiltin)
    ) {
      throw new SkillTrustVerificationError(
        'skill_impersonation_blocked',
        `Skill/plugin "${candidateId}" is a near-duplicate (typosquat) of protected builtin skill "${strippedBuiltin}"`,
      );
    }
  }
}

export function resolveEffectiveSkillTrustPolicy(
  override?: SkillTrustPolicy,
): Required<
  Pick<
    SkillTrustPolicy,
    | 'requireSignature'
    | 'trustedPublicKeys'
    | 'protectedNames'
    | 'blockedIds'
    | 'blockedSha256'
    | 'blockedKeyFingerprints'
    | 'blockedDomains'
    | 'allowedDomains'
    | 'allowInsecureLoopbackHttp'
  >
> {
  const envTrustedKeys = (process.env.STEERABLE_SKILL_TRUSTED_KEYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const envBlockedIds = (process.env.STEERABLE_SKILL_BLOCKED_IDS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const envBlockedDomains = (process.env.STEERABLE_SKILL_BLOCKED_DOMAINS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const trustedPublicKeys = [
    ...new Set([...(override?.trustedPublicKeys ?? []), ...envTrustedKeys]),
  ];
  const requireSignature =
    override?.requireSignature ??
    (process.env.STEERABLE_SKILL_REQUIRE_SIGNATURE === '1' || trustedPublicKeys.length > 0);

  return {
    requireSignature,
    trustedPublicKeys,
    protectedNames: listProtectedBuiltinSkillNames(override?.protectedNames),
    blockedIds: [
      ...new Set([
        ...(override?.blockedIds ?? []).map((s) => s.toLowerCase()),
        ...envBlockedIds,
      ]),
    ],
    blockedSha256: [
      ...new Set((override?.blockedSha256 ?? []).map((s) => s.toLowerCase())),
    ],
    blockedKeyFingerprints: [
      ...new Set((override?.blockedKeyFingerprints ?? []).map((s) => s.toLowerCase())),
    ],
    blockedDomains: [
      ...new Set([
        ...(override?.blockedDomains ?? []).map((s) => s.toLowerCase()),
        ...envBlockedDomains,
      ]),
    ],
    allowedDomains: [
      ...new Set((override?.allowedDomains ?? []).map((s) => s.toLowerCase())),
    ],
    allowInsecureLoopbackHttp: override?.allowInsecureLoopbackHttp ?? false,
  };
}

export function extractAndValidateSourceDomain(
  rawUrl: string,
  policy: ReturnType<typeof resolveEffectiveSkillTrustPolicy>,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SkillTrustVerificationError(
      'skill_disallowed_url',
      `Malformed skill/plugin source URL: "${rawUrl}"`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback && policy.allowInsecureLoopbackHttp)) {
    throw new SkillTrustVerificationError(
      'skill_disallowed_url',
      `Remote skill/plugin source URL must use HTTPS (got "${parsed.protocol}")`,
    );
  }
  const matchesDomain = (domain: string) =>
    hostname === domain || hostname.endsWith(`.${domain}`);
  if (policy.blockedDomains.some(matchesDomain)) {
    throw new SkillTrustVerificationError(
      'skill_revoked_or_blocked',
      `Skill/plugin source domain "${hostname}" is on the security blocklist`,
    );
  }
  if (policy.allowedDomains.length > 0 && !policy.allowedDomains.some(matchesDomain)) {
    throw new SkillTrustVerificationError(
      'skill_disallowed_url',
      `Skill/plugin source domain "${hostname}" is not in allowedDomains`,
    );
  }
  return hostname;
}

function assertEntryFilesPresent(
  kind: ExtensionArtifactKind,
  files: Readonly<Record<string, string>>,
): void {
  if (kind === 'skill') {
    if (!files['SKILL.md']) {
      throw new SkillTrustVerificationError(
        'skill_missing_entry',
        'Skill package is missing required SKILL.md entry file',
      );
    }
    return;
  }
  if (!files['plugin.json'] && !files['pyproject.toml'] && !files['index.js']) {
    throw new SkillTrustVerificationError(
      'skill_missing_entry',
      'Plugin package must include plugin.json, pyproject.toml, or index.js',
    );
  }
}

export function signSkillDirectory(options: {
  readonly dir: string;
  readonly kind?: ExtensionArtifactKind;
  readonly id: string;
  readonly version?: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly sourceUrl?: string;
  readonly permissions?: readonly string[];
  readonly privateKeyDerHex?: string;
  readonly writeManifestFile?: boolean;
}): SignedSkillManifest {
  const kind = options.kind ?? 'skill';
  const id = options.id.trim().toLowerCase();
  assertSkillNameNotImpersonating(id);

  const files = scanSkillDirectoryNoSymlinks(options.dir);
  assertEntryFilesPresent(kind, files);

  const publicKeyDerHex = options.privateKeyDerHex
    ? derivePublicKeyDerHexFromPrivate(options.privateKeyDerHex)
    : undefined;
  const publicKeyFingerprintSha256 = publicKeyDerHex
    ? publicKeyFingerprintFromDerHex(publicKeyDerHex)
    : undefined;

  const unsigned: Omit<SignedSkillManifest, 'signatureHex'> = {
    formatVersion: 1,
    kind,
    id,
    version: options.version?.trim() || '0.1.0',
    ...(options.publisher ? { publisher: options.publisher.trim() } : {}),
    ...(options.description ? { description: options.description.trim() } : {}),
    ...(options.sourceUrl ? { sourceUrl: options.sourceUrl.trim() } : {}),
    ...(options.permissions ? { permissions: [...options.permissions] } : {}),
    files,
    ...(publicKeyDerHex ? { publicKeyDerHex } : {}),
    ...(publicKeyFingerprintSha256 ? { publicKeyFingerprintSha256 } : {}),
  };

  let signatureHex: string | undefined;
  if (options.privateKeyDerHex) {
    const privKey = createPrivateKey({
      key: Buffer.from(options.privateKeyDerHex, 'hex'),
      format: 'der',
      type: 'pkcs8',
    });
    const payload = Buffer.from(canonicalSkillManifestPayload(unsigned), 'utf8');
    signatureHex = sign(null, payload, privKey).toString('hex');
  }

  const manifest: SignedSkillManifest = {
    ...unsigned,
    ...(signatureHex ? { signatureHex } : {}),
  };

  if (options.writeManifestFile !== false) {
    fs.writeFileSync(
      path.join(options.dir, SKILL_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
  }
  return manifest;
}

export function bundleSignedSkillArchive(options: {
  readonly dir: string;
  readonly outFile: string;
  readonly kind?: ExtensionArtifactKind;
  readonly id: string;
  readonly version?: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly sourceUrl?: string;
  readonly permissions?: readonly string[];
  readonly privateKeyDerHex?: string;
}): { readonly manifest: SignedSkillManifest; readonly archiveSha256: string } {
  const manifest = signSkillDirectory({
    ...options,
    writeManifestFile: false,
  });

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sskill-bundle-'));
  try {
    for (const rel of Object.keys(manifest.files)) {
      const src = path.join(options.dir, rel);
      const dst = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    fs.writeFileSync(
      path.join(stageDir, SKILL_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
    const resolvedOut = path.resolve(options.outFile);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    execFileSync('tar', ['-czf', resolvedOut, '-C', stageDir, '.']);
    const archiveSha256 = sha256Hex(fs.readFileSync(resolvedOut));
    return { manifest, archiveSha256 };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export function verifySkillDirectory(options: {
  readonly dir: string;
  readonly policy?: SkillTrustPolicy;
  readonly archiveSha256?: string | null;
  readonly sourceUrlOverride?: string;
}): VerifiedSkillReport {
  const effectivePolicy = resolveEffectiveSkillTrustPolicy(options.policy);
  const manifestPath = path.join(options.dir, SKILL_MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    throw new SkillTrustVerificationError(
      'skill_missing_manifest',
      `Skill/plugin directory is missing ${SKILL_MANIFEST_FILENAME}`,
    );
  }

  let manifest: SignedSkillManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SignedSkillManifest;
  } catch (err) {
    throw new SkillTrustVerificationError(
      'skill_malformed_manifest',
      `Failed to parse ${SKILL_MANIFEST_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    !manifest ||
    manifest.formatVersion !== 1 ||
    (manifest.kind !== 'skill' && manifest.kind !== 'plugin') ||
    typeof manifest.id !== 'string' ||
    typeof manifest.version !== 'string' ||
    !manifest.files ||
    typeof manifest.files !== 'object'
  ) {
    throw new SkillTrustVerificationError(
      'skill_malformed_manifest',
      `Invalid ${SKILL_MANIFEST_FILENAME} schema`,
    );
  }

  const normalizedId = manifest.id.trim().toLowerCase();
  assertSkillNameNotImpersonating(normalizedId, effectivePolicy.protectedNames);

  if (effectivePolicy.blockedIds.includes(normalizedId)) {
    throw new SkillTrustVerificationError(
      'skill_revoked_or_blocked',
      `Skill/plugin "${normalizedId}" is on the security blocklist`,
    );
  }

  if (
    options.archiveSha256 &&
    effectivePolicy.blockedSha256.includes(options.archiveSha256.toLowerCase())
  ) {
    throw new SkillTrustVerificationError(
      'skill_revoked_or_blocked',
      `Archive SHA-256 "${options.archiveSha256}" has been revoked`,
    );
  }

  const effectiveSourceUrl = options.sourceUrlOverride ?? manifest.sourceUrl;
  const sourceDomain = effectiveSourceUrl
    ? extractAndValidateSourceDomain(effectiveSourceUrl, effectivePolicy)
    : null;

  assertEntryFilesPresent(manifest.kind, manifest.files);
  for (const rel of Object.keys(manifest.files)) {
    validateRelativeEntryPath(rel);
  }

  // Scan actual directory (refuses symlinks) and check bidirectional exact match
  const actualFiles = scanSkillDirectoryNoSymlinks(options.dir);
  for (const [rel, expectedHash] of Object.entries(manifest.files)) {
    const actualHash = actualFiles[rel];
    if (!actualHash) {
      throw new SkillTrustVerificationError(
        'skill_hash_mismatch',
        `Declared file "${rel}" is missing from skill/plugin package "${normalizedId}"`,
      );
    }
    if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
      throw new SkillTrustVerificationError(
        'skill_hash_mismatch',
        `SHA-256 mismatch on "${rel}" in "${normalizedId}" (expected ${expectedHash}, got ${actualHash})`,
      );
    }
  }
  for (const rel of Object.keys(actualFiles)) {
    if (!(rel in manifest.files)) {
      throw new SkillTrustVerificationError(
        'skill_undeclared_file',
        `Undeclared file "${rel}" found inside "${normalizedId}" package`,
      );
    }
  }

  // Cryptographic Ed25519 signature verification
  let trustLevel: SkillTrustLevel = 'unsigned-digest-verified';
  let signerFingerprintSha256: string | null = null;

  const candidateTrustedKeys = effectivePolicy.trustedPublicKeys;
  if (manifest.signatureHex) {
    const payload = Buffer.from(canonicalSkillManifestPayload(manifest), 'utf8');
    const sigBuf = Buffer.from(manifest.signatureHex, 'hex');

    const keysToTry =
      candidateTrustedKeys.length > 0
        ? candidateTrustedKeys
        : manifest.publicKeyDerHex
          ? [manifest.publicKeyDerHex]
          : [];

    if (keysToTry.length === 0) {
      throw new SkillTrustVerificationError(
        'skill_invalid_signature',
        `Package "${normalizedId}" carries a signature without a verifiable public key`,
      );
    }

    let matchedKeyHex: string | null = null;
    for (const keyHex of keysToTry) {
      try {
        const pubKey = createPublicKey({
          key: Buffer.from(keyHex, 'hex'),
          format: 'der',
          type: 'spki',
        });
        if (verify(null, payload, pubKey, sigBuf)) {
          matchedKeyHex = keyHex;
          break;
        }
      } catch {
        // Continue trying remaining trusted keys
      }
    }

    if (!matchedKeyHex) {
      const code: SkillTrustErrorCode =
        candidateTrustedKeys.length > 0 &&
        manifest.publicKeyDerHex &&
        !candidateTrustedKeys.some(
          (k) => k.toLowerCase() === manifest.publicKeyDerHex!.toLowerCase(),
        )
          ? 'skill_untrusted_signer'
          : 'skill_invalid_signature';
      throw new SkillTrustVerificationError(
        code,
        code === 'skill_untrusted_signer'
          ? `Package "${normalizedId}" was signed by an untrusted Ed25519 key`
          : `Ed25519 signature verification failed for "${normalizedId}"`,
      );
    }

    signerFingerprintSha256 = publicKeyFingerprintFromDerHex(matchedKeyHex);
    if (
      effectivePolicy.blockedKeyFingerprints.includes(
        signerFingerprintSha256.toLowerCase(),
      )
    ) {
      throw new SkillTrustVerificationError(
        'skill_revoked_or_blocked',
        `Signer key "${signerFingerprintSha256}" has been revoked`,
      );
    }
    trustLevel =
      candidateTrustedKeys.length > 0 ? 'signed-trusted' : 'signed-unpinned';
  } else if (effectivePolicy.requireSignature) {
    throw new SkillTrustVerificationError(
      'skill_signature_required',
      `Package "${normalizedId}" is unsigned, but the active trust policy requires Ed25519 signatures`,
    );
  }

  return {
    manifest,
    trustLevel,
    signerFingerprintSha256,
    sourceDomain,
    archiveSha256: options.archiveSha256 ?? null,
    fileCount: Object.keys(manifest.files).length,
  };
}

function assertArchiveEntriesSafe(archivePath: string): void {
  const listing = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  for (const rawLine of listing.split('\n')) {
    const trimmed = rawLine.trim().replace(/^\.\//, '').replace(/\/+$/, '');
    if (!trimmed || trimmed === '.') continue;
    validateRelativeEntryPath(trimmed);
  }
}

export function extractAndVerifySkillArchive(options: {
  readonly archivePath: string;
  readonly expectedSha256?: string;
  readonly policy?: SkillTrustPolicy;
  readonly sourceUrlOverride?: string;
}): { readonly extractDir: string; readonly report: VerifiedSkillReport } {
  const archiveBytes = fs.readFileSync(options.archivePath);
  if (archiveBytes.byteLength > MAX_SKILL_ARCHIVE_BYTES) {
    throw new SkillTrustVerificationError(
      'skill_malformed_manifest',
      `Skill archive exceeds 10 MiB limit (${archiveBytes.byteLength} bytes)`,
    );
  }
  const actualSha256 = sha256Hex(archiveBytes);
  if (
    options.expectedSha256 &&
    options.expectedSha256.trim().toLowerCase() !== actualSha256.toLowerCase()
  ) {
    throw new SkillTrustVerificationError(
      'skill_archive_hash_mismatch',
      `Archive SHA-256 mismatch (expected ${options.expectedSha256}, got ${actualSha256})`,
    );
  }

  assertArchiveEntriesSafe(options.archivePath);
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sskill-verify-'));
  try {
    execFileSync('tar', ['-xzf', options.archivePath, '-C', extractDir]);
    const report = verifySkillDirectory({
      dir: extractDir,
      policy: options.policy,
      archiveSha256: actualSha256,
      sourceUrlOverride: options.sourceUrlOverride,
    });
    return { extractDir, report };
  } catch (err) {
    fs.rmSync(extractDir, { recursive: true, force: true });
    throw err;
  }
}

export async function downloadRemoteSkillArchive(options: {
  readonly archiveUrl: string;
  readonly expectedSha256?: string;
  readonly policy?: SkillTrustPolicy;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<{ readonly tempArchivePath: string; readonly archiveSha256: string; readonly sourceDomain: string }> {
  const effectivePolicy = resolveEffectiveSkillTrustPolicy(options.policy);
  const sourceDomain = extractAndValidateSourceDomain(options.archiveUrl, effectivePolicy);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Remote skill download timed out')),
    options.timeoutMs ?? DEFAULT_SKILL_FETCH_TIMEOUT_MS,
  );
  try {
    const response = await fetchFn(options.archiveUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Remote skill download HTTP ${response.status}`);
    }
    const bytes = await readBoundedResponseBytes(response, MAX_SKILL_ARCHIVE_BYTES);
    const archiveSha256 = sha256Hex(bytes);
    if (
      options.expectedSha256 &&
      options.expectedSha256.trim().toLowerCase() !== archiveSha256.toLowerCase()
    ) {
      throw new SkillTrustVerificationError(
        'skill_archive_hash_mismatch',
        `Downloaded skill archive SHA-256 mismatch (expected ${options.expectedSha256}, got ${archiveSha256})`,
      );
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sskill-dl-'));
    const tempArchivePath = path.join(tempDir, 'bundle.sskill.tgz');
    fs.writeFileSync(tempArchivePath, bytes);
    return { tempArchivePath, archiveSha256, sourceDomain };
  } finally {
    clearTimeout(timer);
  }
}
