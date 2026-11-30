/**
 * Lightweight, fail-safe read-only shell command classifier shared by Web and TUI.
 *
 * Mirrors Codex `codex-shell-command::parse_command`: single-purpose read-only
 * exploration commands (`ls`, `cat`, `sed -n`, `rg`, `find`) are mapped to
 * human-readable intents (`list`, `read`, `skill`, `search`). Any redirection,
 * command substitution, control-flow keyword, multi-statement chain (other than
 * a leading `cd <dir> &&`), or mutating flag immediately falls back to `'run'`.
 */

export type ClassifiedShellAction =
  | { kind: 'list'; paths: string[]; rawCommand: string }
  | { kind: 'read'; files: string[]; rawCommand: string }
  | { kind: 'skill'; skillName: string; path: string; rawCommand: string }
  | { kind: 'search'; query: string | null; path: string | null; rawCommand: string }
  | { kind: 'run'; command: string; rawCommand: string };

const SHELL_NAMES = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh']);

const CONTROL_KEYWORDS = new Set([
  'for',
  'while',
  'until',
  'if',
  'case',
  'select',
  'function',
  '{',
  '(',
  'do',
  'then',
  'time',
  'coproc',
]);

const SAFE_PIPE_FILTERS = new Set([
  'head',
  'tail',
  'wc',
  'cat',
  'nl',
  'sort',
  'uniq',
  'cut',
]);

const HARMLESS_ENV_RE = /^(?:LC_[A-Z_]+|LANG|PAGER|GIT_PAGER|NO_COLOR|TERM)=/;

/** Extract skill directory identifier when a path points to `.../ <skillName> / SKILL.md`. */
export function extractSkillNameFromPath(rawPath: string): string | null {
  const cleaned = rawPath.trim().replace(/:L\d+(?:-\d+)?$/, '');
  const match = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/i.exec(cleaned);
  return match && match[1] ? match[1] : null;
}

function collapseOneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && isAsciiWhitespace(text[i]!)) i += 1;
  return i;
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Strip a leading `/usr/bin/env`, `/bin/`, or `/usr/bin/` prefix.
 * Returns the remainder, or null when the prefix is absent.
 */
function stripShellPrefix(text: string, prefix: string): string | null {
  if (!text.startsWith(prefix)) return null;
  return text.slice(prefix.length);
}

/**
 * Read `sh -c <script>` without a backtracking regular expression.
 * The script is caller-controlled and can be long.
 */
function splitShellInvocation(text: string): string | null {
  let rest = text;
  const afterEnv = stripShellPrefix(rest, '/usr/bin/env');
  if (afterEnv !== null) {
    const next = skipWhitespace(afterEnv, 0);
    if (next === 0) return null;
    rest = afterEnv.slice(next);
  }
  const afterUsrBin = stripShellPrefix(rest, '/usr/bin/');
  if (afterUsrBin !== null) rest = afterUsrBin;
  else {
    const afterBin = stripShellPrefix(rest, '/bin/');
    if (afterBin !== null) rest = afterBin;
  }

  let nameEnd = 0;
  while (nameEnd < rest.length && !isAsciiWhitespace(rest[nameEnd]!)) nameEnd += 1;
  if (nameEnd === 0 || nameEnd === rest.length) return null;
  if (!SHELL_NAMES.has(rest.slice(0, nameEnd))) return null;

  let i = skipWhitespace(rest, nameEnd);
  if (rest[i] !== '-') return null;
  let flagEnd = i + 1;
  while (flagEnd < rest.length && isAsciiLetter(rest[flagEnd]!)) flagEnd += 1;
  if (flagEnd === i + 1 || rest[flagEnd - 1] !== 'c') return null;
  if (flagEnd < rest.length && !isAsciiWhitespace(rest[flagEnd]!)) return null;
  i = skipWhitespace(rest, flagEnd);
  if (i >= rest.length) return null;
  return rest.slice(i);
}

/** Strip outer `/bin/zsh -lc '...'` or `bash -c "..."` wrapper if present. */
export function unwrapShellWrapper(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const script = splitShellInvocation(trimmed);
  if (!script) return trimmed;
  const arg = script.trim();
  if (arg.length >= 2 && arg.startsWith("'") && arg.endsWith("'")) {
    return arg.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"')) {
    let inner = '';
    const body = arg.slice(1, -1);
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] === '\\' && i + 1 < body.length) {
        const next = body[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          inner += next;
          i += 1;
          continue;
        }
      }
      inner += body[i];
    }
    return inner;
  }
  return arg;
}

interface ScanResult {
  safe: boolean;
  andSegments: string[];
}

/**
 * Scan unquoted characters for redirection, substitution, semicolons, newlines,
 * `||`, background `&`, and split top-level `&&` segments.
 */
function scanTopLevelAndSegments(script: string): ScanResult {
  let quote: "'" | '"' | null = null;
  const segments: string[] = [];
  let start = 0;

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '`') return { safe: false, andSegments: [] };
      if (ch === '$' && script[i + 1] === '(') return { safe: false, andSegments: [] };
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '`') {
      return { safe: false, andSegments: [] };
    }
    if (ch === '$' && script[i + 1] === '(') {
      return { safe: false, andSegments: [] };
    }
    if (ch === '<') {
      return { safe: false, andSegments: [] };
    }
    if (ch === '>') {
      // Allow only `2>&1` or `2>/dev/null` / `2> /dev/null`
      const prev = i > 0 ? script[i - 1] : '';
      const prev2 = i > 1 ? script[i - 2] : '';
      const isFd2 = prev === '2' && (i === 1 || /\s/.test(prev2));
      if (!isFd2) return { safe: false, andSegments: [] };
      const rest = script.slice(i + 1);
      const redirMatch = /^(?:&1(?=\s|$|\|)|[ \t]*\/dev\/null(?=\s|$|\|))/.exec(rest);
      if (!redirMatch) return { safe: false, andSegments: [] };
      i += redirMatch[0].length;
      continue;
    }
    if (ch === '|' && script[i + 1] === '|') {
      return { safe: false, andSegments: [] };
    }
    if (ch === '&') {
      if (script[i + 1] === '&') {
        segments.push(script.slice(start, i).trim());
        i += 1;
        start = i + 1;
        continue;
      }
      return { safe: false, andSegments: [] };
    }
  }

  if (quote !== null) return { safe: false, andSegments: [] };
  segments.push(script.slice(start).trim());
  return { safe: segments.every((s) => s.length > 0), andSegments: segments };
}

function splitUnquotedPipes(segment: string): string[] {
  let quote: "'" | '"' | null = null;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '|') {
      parts.push(segment.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(segment.slice(start).trim());
  return parts;
}

function stripBenignStderrRedirs(segment: string): string {
  return segment
    .replace(/(?:^|\s)2>&1(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|$)/g, ' ')
    .trim();
}

function tokenizeWords(segment: string): string[] | null {
  const cleaned = stripBenignStderrRedirs(segment);
  if (!cleaned) return null;
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cleaned.length) {
        current += cleaned[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < cleaned.length) {
      current += cleaned[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function isSafePipeFilter(pipeSegment: string): boolean {
  const words = tokenizeWords(pipeSegment);
  if (!words || words.length === 0) return false;
  const cmd = baseCommandName(words[0]!);
  if (cmd === 'sed') {
    const hasQuiet = words.slice(1).some((w) => w === '-n' || w === '--quiet' || w === '--silent');
    const hasInPlace = words.slice(1).some((w) => w.startsWith('-i') || w === '--in-place' || w === '-f');
    return hasQuiet && !hasInPlace;
  }
  if (!SAFE_PIPE_FILTERS.has(cmd)) return false;
  // `sort -o file` writes to a file
  if (cmd === 'sort' && words.slice(1).some((w) => w === '-o' || w.startsWith('--output'))) {
    return false;
  }
  return true;
}

function baseCommandName(word: string): string {
  const idx = word.lastIndexOf('/');
  return idx >= 0 ? word.slice(idx + 1) : word;
}

function joinCdPrefix(cdDir: string | null, target: string): string {
  if (!cdDir || target.startsWith('/') || target.startsWith('~')) return target;
  if (target === '.') return cdDir;
  const cleanDir = cdDir.replace(/\/+$/, '');
  const cleanTarget = target.replace(/^\.\//, '');
  return `${cleanDir}/${cleanTarget}`;
}

function classifyReadFiles(
  files: string[],
  cdDir: string | null,
  rawCommand: string,
): ClassifiedShellAction | null {
  if (files.length === 0) return null;
  const resolved = files.map((file) => joinCdPrefix(cdDir, file));
  if (resolved.length === 1) {
    const skillName = extractSkillNameFromPath(resolved[0]!);
    if (skillName) {
      return { kind: 'skill', skillName, path: resolved[0]!, rawCommand };
    }
  }
  return { kind: 'read', files: resolved, rawCommand };
}

const SEARCH_VALUE_FLAGS = new Set([
  '-e',
  '--regexp',
  '-f',
  '--file',
  '-g',
  '--glob',
  '--iglob',
  '-t',
  '--type',
  '-T',
  '--type-not',
  '-A',
  '--after-context',
  '-B',
  '--before-context',
  '-C',
  '--context',
  '-m',
  '--max-count',
  '--max-depth',
  '--max-filesize',
  '--threads',
  '-j',
  '--color',
  '--Include',
  '--include',
  '--exclude',
  '--exclude-dir',
]);

function parseGrepArgs(
  args: string[],
  cdDir: string | null,
  rawCommand: string,
): ClassifiedShellAction {
  if (args.includes('--files')) {
    const pos = args.filter((a) => !a.startsWith('-'));
    const target = pos[0] ? joinCdPrefix(cdDir, pos[0]) : cdDir ?? '.';
    return { kind: 'list', paths: [target], rawCommand };
  }
  let explicitQuery: string | null = null;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-e' || arg === '--regexp') {
      const val = args[i + 1];
      if (val !== undefined) {
        explicitQuery ??= val;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('-e') && arg.length > 2) {
      explicitQuery ??= arg.slice(2);
      continue;
    }
    if (SEARCH_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  const query = explicitQuery ?? positional[0] ?? null;
  const rawPath = explicitQuery ? positional[0] ?? null : positional[1] ?? null;
  const path = rawPath ? joinCdPrefix(cdDir, rawPath) : cdDir;
  return { kind: 'search', query, path, rawCommand };
}

function parseFindArgs(
  cmd: string,
  args: string[],
  cdDir: string | null,
  rawCommand: string,
  fallbackCommand: string,
): ClassifiedShellAction {
  if (cmd === 'find') {
    const unsafe = args.some(
      (a) =>
        a === '-exec' ||
        a === '-execdir' ||
        a === '-ok' ||
        a === '-okdir' ||
        a === '-delete' ||
        a === '-fls' ||
        a === '-fprint' ||
        a === '-fprint0' ||
        a === '-fprintf',
    );
    if (unsafe) return { kind: 'run', command: fallbackCommand, rawCommand };

    let root: string | null = null;
    let query: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '-name' || arg === '-iname' || arg === '-path' || arg === '-ipath' || arg === '-regex') {
        if (args[i + 1]) query ??= args[i + 1]!;
        i += 1;
        continue;
      }
      if (!arg.startsWith('-') && arg !== '!' && arg !== '(' && arg !== ')' && root === null) {
        root = arg;
      }
    }
    return {
      kind: 'search',
      query,
      path: root ? joinCdPrefix(cdDir, root) : cdDir ?? '.',
      rawCommand,
    };
  }

  // `fd` / `fdfind`
  const unsafeFd = args.some(
    (a) => a === '-x' || a === '--exec' || a === '-X' || a === '--exec-batch',
  );
  if (unsafeFd) return { kind: 'run', command: fallbackCommand, rawCommand };
  const positional = args.filter((a) => !a.startsWith('-'));
  const query = positional[0] ?? null;
  const rawPath = positional[1] ?? null;
  return {
    kind: 'search',
    query,
    path: rawPath ? joinCdPrefix(cdDir, rawPath) : cdDir,
    rawCommand,
  };
}

/**
 * Classify a shell command into a read-only exploration action (`list`, `read`,
 * `skill`, `search`) or a general execution (`run`).
 */
export function classifyShellCommand(rawCommand: string): ClassifiedShellAction {
  const unwrapped = unwrapShellWrapper(rawCommand);
  const fallbackCommand = collapseOneLine(unwrapped);
  const fallback: ClassifiedShellAction = {
    kind: 'run',
    command: fallbackCommand,
    rawCommand,
  };
  if (!fallbackCommand) return fallback;

  const scanned = scanTopLevelAndSegments(unwrapped);
  if (!scanned.safe || scanned.andSegments.length === 0) return fallback;

  let cdDir: string | null = null;
  let mainSegment = scanned.andSegments[0]!;

  if (scanned.andSegments.length > 1) {
    // Allow only leading `cd <dir> && ...` before one final read-only segment.
    for (let i = 0; i < scanned.andSegments.length - 1; i += 1) {
      const cdWords = tokenizeWords(scanned.andSegments[i]!);
      if (!cdWords || cdWords[0] !== 'cd' || cdWords.length !== 2 || cdWords[1]!.startsWith('-')) {
        return fallback;
      }
      cdDir = joinCdPrefix(cdDir, cdWords[1]!);
    }
    mainSegment = scanned.andSegments[scanned.andSegments.length - 1]!;
  }

  const pipeParts = splitUnquotedPipes(mainSegment);
  if (pipeParts.some((p) => p.length === 0)) return fallback;
  for (let i = 1; i < pipeParts.length; i += 1) {
    if (!isSafePipeFilter(pipeParts[i]!)) return fallback;
  }

  const rawWords = tokenizeWords(pipeParts[0]!);
  if (!rawWords || rawWords.length === 0) return fallback;

  let wordIdx = 0;
  while (wordIdx < rawWords.length && HARMLESS_ENV_RE.test(rawWords[wordIdx]!)) {
    wordIdx += 1;
  }
  const words = rawWords.slice(wordIdx);
  if (words.length === 0) return fallback;
  if (words[0]!.includes('=') && !words[0]!.startsWith('-')) return fallback;

  const first = words[0]!;
  if (CONTROL_KEYWORDS.has(first)) return fallback;
  const cmd = baseCommandName(first);
  const args = words.slice(1);

  if (cmd === 'pwd' && args.every((a) => a.startsWith('-'))) {
    return { kind: 'list', paths: [cdDir ?? '.'], rawCommand };
  }

  if (cmd === 'ls' || cmd === 'lsd' || cmd === 'exa' || cmd === 'eza' || cmd === 'tree') {
    const paths: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--') {
        paths.push(...args.slice(i + 1));
        break;
      }
      if ((cmd === 'tree' || cmd === 'lsd' || cmd === 'exa' || cmd === 'eza') && (arg === '-L' || arg === '--depth' || arg === '-I')) {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      paths.push(arg);
    }
    const resolved =
      paths.length > 0 ? paths.map((p) => joinCdPrefix(cdDir, p)) : [cdDir ?? '.'];
    return { kind: 'list', paths: resolved, rawCommand };
  }

  if (
    cmd === 'cat' ||
    cmd === 'head' ||
    cmd === 'tail' ||
    cmd === 'nl' ||
    cmd === 'bat' ||
    cmd === 'Get-Content' ||
    cmd === 'gc'
  ) {
    const files: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--') {
        files.push(...args.slice(i + 1));
        break;
      }
      if (arg === '-n' || arg === '-c' || arg === '--lines' || arg === '--bytes' || arg === '-TotalCount' || arg === '-Tail') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      files.push(arg);
    }
    return classifyReadFiles(files, cdDir, rawCommand) ?? fallback;
  }

  if (cmd === 'sed') {
    let quiet = false;
    const positional: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '-n' || arg === '--quiet' || arg === '--silent') {
        quiet = true;
        continue;
      }
      if (arg.startsWith('-i') || arg === '--in-place' || arg === '-f' || arg === '--file') {
        return fallback;
      }
      if (arg === '-e' || arg === '--expression') {
        const expr = args[i + 1] ?? '';
        if (!/^[0-9,$+;p\s]+$/.test(expr)) return fallback;
        i += 1;
        positional.unshift(expr);
        continue;
      }
      if (arg.startsWith('-')) continue;
      positional.push(arg);
    }
    if (!quiet || positional.length < 2) return fallback;
    const scriptExpr = positional[0]!;
    if (!/^[0-9,$+;p\s]+$/.test(scriptExpr)) return fallback;
    return classifyReadFiles(positional.slice(1), cdDir, rawCommand) ?? fallback;
  }

  if (cmd === 'rg' || cmd === 'ripgrep' || cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    return parseGrepArgs(args, cdDir, rawCommand);
  }

  if (cmd === 'git' && args[0] === 'grep') {
    return parseGrepArgs(args.slice(1), cdDir, rawCommand);
  }

  if (cmd === 'find' || cmd === 'fd' || cmd === 'fdfind') {
    return parseFindArgs(cmd, args, cdDir, rawCommand, fallbackCommand);
  }

  return fallback;
}
