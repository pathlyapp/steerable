/**
 * Copy a skill directory into the user skills root (settings import +
 * auto-register when the agent writes a SKILL.md outside known roots).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getUserDataDir } from '../runtime.js';
import {
  assertSkillNameNotImpersonating,
  downloadRemoteSkillArchive,
  extractAndVerifySkillArchive,
  scanSkillDirectoryNoSymlinks,
  SKILL_PROVENANCE_FILENAME,
  verifySkillDirectory,
  type InstalledSkillProvenance,
  type SkillTrustPolicy,
  type VerifiedSkillReport,
} from '../security/skill-trust.js';
import { fileLockPath } from '../storage/process-locks.js';
import { acquireWriteLease } from '../storage/write-lease.js';
import { getSkillsDir, getUserSkillsDir, listSkillRoots } from './skill-loader.js';

export function resolveUserPath(inputPath: string): string {
  const expanded = inputPath.startsWith('~')
    ? path.join(os.homedir(), inputPath.slice(1))
    : inputPath;
  return path.resolve(expanded);
}

export function parseSkillNameFromMarkdown(
  skillMdContent: string,
  fallbackDirName: string,
): string {
  let skillName = '';
  if (skillMdContent.startsWith('---')) {
    const rest = skillMdContent.slice(3);
    const end = rest.indexOf('\n---');
    if (end !== -1) {
      const fmRaw = rest.slice(0, end);
      const nameMatch = fmRaw.match(/^name:\s*(.+)$/m);
      if (nameMatch?.[1]) {
        skillName = nameMatch[1].trim().replace(/^["']|["']$/g, '');
      }
    }
  }
  if (!skillName) skillName = fallbackDirName;
  return skillName.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

export function installSkillFromDirectory(sourceDir: string): { name: string; dest: string } {
  const skillMdPath = path.join(sourceDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) {
    throw new Error(`未找到技能文件，请检查路径中是否存在 SKILL.md 文件: ${sourceDir}`);
  }
  const skillName = parseSkillNameFromMarkdown(
    fs.readFileSync(skillMdPath, 'utf8'),
    path.basename(sourceDir),
  );
  assertSkillNameNotImpersonating(skillName);
  scanSkillDirectoryNoSymlinks(sourceDir);
  const dest = path.join(getUserSkillsDir(), skillName);
  const lease = acquireWriteLease(fileLockPath(getUserDataDir(), 'user-skills'), 5_000);
  try {
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(sourceDir, dest, { recursive: true });
  } finally {
    lease.release();
  }
  return { name: skillName, dest };
}

export async function installVerifiedSkillBundle(options: {
  readonly sourceDir?: string;
  readonly archivePath?: string;
  readonly archiveUrl?: string;
  readonly expectedSha256?: string;
  readonly policy?: SkillTrustPolicy;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly name: string;
  readonly dest: string;
  readonly report: VerifiedSkillReport;
  readonly provenance: InstalledSkillProvenance;
}> {
  let cleanupDirs: string[] = [];
  try {
    let stageDir: string;
    let report: VerifiedSkillReport;
    let effectiveUrl = options.archiveUrl;

    if (options.archiveUrl) {
      const dl = await downloadRemoteSkillArchive({
        archiveUrl: options.archiveUrl,
        expectedSha256: options.expectedSha256,
        policy: options.policy,
        fetchImpl: options.fetchImpl,
      });
      cleanupDirs.push(path.dirname(dl.tempArchivePath));
      const extracted = extractAndVerifySkillArchive({
        archivePath: dl.tempArchivePath,
        expectedSha256: dl.archiveSha256,
        policy: options.policy,
        sourceUrlOverride: options.archiveUrl,
      });
      cleanupDirs.push(extracted.extractDir);
      stageDir = extracted.extractDir;
      report = extracted.report;
    } else if (options.archivePath) {
      const resolvedArchive = resolveUserPath(options.archivePath);
      const extracted = extractAndVerifySkillArchive({
        archivePath: resolvedArchive,
        expectedSha256: options.expectedSha256,
        policy: options.policy,
      });
      cleanupDirs.push(extracted.extractDir);
      stageDir = extracted.extractDir;
      report = extracted.report;
    } else if (options.sourceDir) {
      stageDir = resolveUserPath(options.sourceDir);
      report = verifySkillDirectory({
        dir: stageDir,
        policy: options.policy,
      });
      effectiveUrl = report.manifest.sourceUrl;
    } else {
      throw new Error('One of sourceDir, archivePath, or archiveUrl is required');
    }

    const skillId = report.manifest.id.trim().toLowerCase();
    const dest = path.join(getUserSkillsDir(), skillId);
    const provenance: InstalledSkillProvenance = {
      formatVersion: 1,
      installedAt: new Date().toISOString(),
      kind: report.manifest.kind,
      id: skillId,
      version: report.manifest.version,
      ...(report.manifest.publisher ? { publisher: report.manifest.publisher } : {}),
      ...(effectiveUrl ? { sourceUrl: effectiveUrl } : {}),
      sourceDomain: report.sourceDomain,
      archiveSha256: report.archiveSha256,
      trustLevel: report.trustLevel,
      signerFingerprintSha256: report.signerFingerprintSha256,
      permissions: report.manifest.permissions ?? [],
    };

    const lease = acquireWriteLease(fileLockPath(getUserDataDir(), 'user-skills'), 5_000);
    try {
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(stageDir, dest, { recursive: true });
      fs.writeFileSync(
        path.join(dest, SKILL_PROVENANCE_FILENAME),
        `${JSON.stringify(provenance, null, 2)}\n`,
        'utf8',
      );
    } finally {
      lease.release();
    }

    return {
      name: skillId,
      dest,
      report,
      provenance,
    };
  } finally {
    for (const dir of cleanupDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

export function listInstalledSkillProvenance(): InstalledSkillProvenance[] {
  const root = getUserSkillsDir();
  if (!fs.existsSync(root)) return [];
  const out: InstalledSkillProvenance[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const provPath = path.join(root, entry.name, SKILL_PROVENANCE_FILENAME);
    if (!fs.existsSync(provPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(provPath, 'utf8')) as InstalledSkillProvenance;
      if (parsed && parsed.formatVersion === 1 && typeof parsed.id === 'string') {
        out.push(parsed);
      }
    } catch {
      // Ignore malformed manually-edited provenance files
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function isInside(candidate: string, root: string): boolean {
  const resolved = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

/**
 * After a successful write/edit of SKILL.md: if that skill dir is not
 * already on a listed root (builtin / workspace / user), copy it into
 * the user skills directory so Skill 设置 and `/` pick it up without a
 * manual import. No-ops for anything that isn't `…/skills/<name>/SKILL.md`.
 */
export function maybeAutoInstallWrittenSkill(writtenPath: string): { name: string } | null {
  const filePath = resolveUserPath(writtenPath);
  if (path.basename(filePath) !== 'SKILL.md') return null;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;

  const skillDir = path.dirname(filePath);
  const root = path.dirname(skillDir);
  if (path.basename(root) !== 'skills') return null;
  if (isInside(skillDir, getUserSkillsDir()) || isInside(skillDir, getSkillsDir())) {
    return null;
  }
  if (listSkillRoots().some((listed) => path.resolve(listed) === path.resolve(root))) {
    return null;
  }
  return { name: installSkillFromDirectory(skillDir).name };
}
