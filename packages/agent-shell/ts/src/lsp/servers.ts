/**
 * Built-in language server registry and local binary discovery.
 *
 * Covers TypeScript/JavaScript, Python, and Rust out of the box without adding
 * bundled language server weight. Missing binaries silently degrade at runtime
 * and surface clearly in `steerable-cli doctor`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LSP_LANGUAGE_GROUPS = ['typescript', 'python', 'rust'] as const;

export type LspLanguageGroup = (typeof LSP_LANGUAGE_GROUPS)[number];

export type LspLanguageId =
  | 'typescript'
  | 'typescriptreact'
  | 'javascript'
  | 'javascriptreact'
  | 'python'
  | 'rust';

export interface FileLanguageMatch {
  readonly group: LspLanguageGroup;
  readonly languageId: LspLanguageId;
}

export interface LspServerCommand {
  readonly group: LspLanguageGroup;
  readonly label: string;
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly source: 'override' | 'env' | 'project' | 'path' | 'home';
}

export interface LspServerOverrideSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly serverName?: string;
}

export type LspServerOverrides = Partial<Record<LspLanguageGroup, LspServerOverrideSpec>>;

export interface DetectedLspServer {
  readonly group: LspLanguageGroup;
  readonly label: string;
  readonly available: boolean;
  readonly resolved: LspServerCommand | null;
  readonly installHint: string;
}

export interface LspDetectOptions {
  readonly projectRoot?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly overrides?: LspServerOverrides;
}

const EXTENSION_MAP: Readonly<Record<string, FileLanguageMatch>> = {
  '.ts': { group: 'typescript', languageId: 'typescript' },
  '.mts': { group: 'typescript', languageId: 'typescript' },
  '.cts': { group: 'typescript', languageId: 'typescript' },
  '.tsx': { group: 'typescript', languageId: 'typescriptreact' },
  '.js': { group: 'typescript', languageId: 'javascript' },
  '.mjs': { group: 'typescript', languageId: 'javascript' },
  '.cjs': { group: 'typescript', languageId: 'javascript' },
  '.jsx': { group: 'typescript', languageId: 'javascriptreact' },
  '.py': { group: 'python', languageId: 'python' },
  '.pyi': { group: 'python', languageId: 'python' },
  '.rs': { group: 'rust', languageId: 'rust' },
};

interface CandidateBinary {
  readonly serverName: string;
  readonly bin: string;
  readonly args: readonly string[];
  readonly projectRelDirs: readonly string[];
  readonly homeRelDirs: readonly string[];
}

interface GroupCatalogEntry {
  readonly label: string;
  readonly envVar: string;
  readonly installHint: string;
  readonly candidates: readonly CandidateBinary[];
}

const GROUP_CATALOG: Readonly<Record<LspLanguageGroup, GroupCatalogEntry>> = {
  typescript: {
    label: 'TypeScript / JavaScript',
    envVar: 'STEERABLE_LSP_TYPESCRIPT_CMD',
    installHint: 'npm install -g typescript typescript-language-server',
    candidates: [
      {
        serverName: 'typescript-language-server',
        bin: 'typescript-language-server',
        args: ['--stdio'],
        projectRelDirs: ['node_modules/.bin'],
        homeRelDirs: [],
      },
      {
        serverName: 'vtsls',
        bin: 'vtsls',
        args: ['--stdio'],
        projectRelDirs: ['node_modules/.bin'],
        homeRelDirs: [],
      },
    ],
  },
  python: {
    label: 'Python',
    envVar: 'STEERABLE_LSP_PYTHON_CMD',
    installHint: 'npm install -g pyright',
    candidates: [
      {
        serverName: 'pyright-langserver',
        bin: 'pyright-langserver',
        args: ['--stdio'],
        projectRelDirs: ['.venv/bin', '.venv/Scripts', 'node_modules/.bin'],
        homeRelDirs: ['.local/bin'],
      },
      {
        serverName: 'basedpyright-langserver',
        bin: 'basedpyright-langserver',
        args: ['--stdio'],
        projectRelDirs: ['.venv/bin', '.venv/Scripts'],
        homeRelDirs: ['.local/bin'],
      },
      {
        serverName: 'pylsp',
        bin: 'pylsp',
        args: [],
        projectRelDirs: ['.venv/bin', '.venv/Scripts'],
        homeRelDirs: ['.local/bin'],
      },
    ],
  },
  rust: {
    label: 'Rust',
    envVar: 'STEERABLE_LSP_RUST_CMD',
    installHint: 'rustup component add rust-analyzer',
    candidates: [
      {
        serverName: 'rust-analyzer',
        bin: 'rust-analyzer',
        args: [],
        projectRelDirs: [],
        homeRelDirs: ['.cargo/bin'],
      },
    ],
  },
};

export function languageForFilePath(filePath: string): FileLanguageMatch | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_MAP[ext] ?? null;
}

export function installHintForGroup(group: LspLanguageGroup): string {
  return GROUP_CATALOG[group].installHint;
}

function isExecutableFile(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function platformBinNames(bin: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [bin];
  if (/\.(exe|cmd|bat)$/i.test(bin)) return [bin];
  return [`${bin}.cmd`, `${bin}.exe`, `${bin}.bat`, bin];
}

function findInDirectory(dir: string, bin: string, platform: NodeJS.Platform): string | null {
  if (!dir) return null;
  for (const name of platformBinNames(bin, platform)) {
    const full = path.join(dir, name);
    if (isExecutableFile(full, platform)) return full;
  }
  return null;
}

function parseEnvCommand(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((item) => typeof item === 'string' && item.length > 0)
      ) {
        return { command: parsed[0], args: parsed.slice(1) };
      }
    } catch {
      return null;
    }
  }
  return { command: trimmed, args: [] };
}

/**
 * Resolves the command used to launch a language server for `group`, or `null`
 * if none of the known binaries are installed.
 */
export function resolveLanguageServer(
  group: LspLanguageGroup,
  options: LspDetectOptions = {},
): LspServerCommand | null {
  const entry = GROUP_CATALOG[group];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();

  const override = options.overrides?.[group];
  if (override && override.command.trim()) {
    return {
      group,
      label: entry.label,
      serverName: override.serverName ?? path.basename(override.command),
      command: override.command,
      args: override.args ?? [],
      source: 'override',
    };
  }

  const rawEnv = env[entry.envVar];
  if (typeof rawEnv === 'string' && rawEnv.trim()) {
    const parsed = parseEnvCommand(rawEnv);
    if (parsed) {
      const defaultArgs =
        parsed.args.length > 0 ? parsed.args : [...(entry.candidates[0]?.args ?? [])];
      return {
        group,
        label: entry.label,
        serverName: path.basename(parsed.command),
        command: parsed.command,
        args: defaultArgs,
        source: 'env',
      };
    }
  }

  if (env.STEERABLE_LSP_DISABLED === '1') {
    return null;
  }

  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = (env.PATH ?? env.Path ?? '')
    .split(pathDelimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const candidate of entry.candidates) {
    if (options.projectRoot) {
      for (const relDir of candidate.projectRelDirs) {
        const hit = findInDirectory(path.join(options.projectRoot, relDir), candidate.bin, platform);
        if (hit) {
          return {
            group,
            label: entry.label,
            serverName: candidate.serverName,
            command: hit,
            args: candidate.args,
            source: 'project',
          };
        }
      }
    }

    for (const dir of pathDirs) {
      const hit = findInDirectory(dir, candidate.bin, platform);
      if (hit) {
        return {
          group,
          label: entry.label,
          serverName: candidate.serverName,
          command: hit,
          args: candidate.args,
          source: 'path',
        };
      }
    }

    if (homeDir) {
      for (const relDir of candidate.homeRelDirs) {
        const hit = findInDirectory(path.join(homeDir, relDir), candidate.bin, platform);
        if (hit) {
          return {
            group,
            label: entry.label,
            serverName: candidate.serverName,
            command: hit,
            args: candidate.args,
            source: 'home',
          };
        }
      }
    }
  }

  return null;
}

/**
 * Probes all built-in language server groups for `doctor` and capability checks.
 */
export function detectLanguageServers(options: LspDetectOptions = {}): DetectedLspServer[] {
  return LSP_LANGUAGE_GROUPS.map((group) => {
    const entry = GROUP_CATALOG[group];
    const resolved = resolveLanguageServer(group, options);
    return {
      group,
      label: entry.label,
      available: resolved !== null,
      resolved,
      installHint: entry.installHint,
    };
  });
}
