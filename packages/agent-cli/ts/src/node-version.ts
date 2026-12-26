/**
 * Minimum Node for every command-line subcommand, including `tui`.
 *
 * `tui` runs the built-in `TuiAltScreen` terminal UI on Node 22.19+ and
 * automatically upgrades to `@opentui/core` (`RECOMMENDED_NODE_OPENTUI`) on
 * Node 26.4+ when available. Every non-TUI module stays free of renderer
 * imports.
 *
 * `better-sqlite3` and `node-pty` ship prebuilt binaries for this line.
 */
export const REQUIRED_NODE = '22.19.0';

/** Minimum Node for the optional `@opentui/core` native FFI renderer. */
export const RECOMMENDED_NODE_OPENTUI = '26.4.0';

/** Minimum Node for `tui` (unified with {@link REQUIRED_NODE}). */
export const REQUIRED_NODE_TUI = REQUIRED_NODE;

export interface NodeVersionWriter {
  write(chunk: string): unknown;
}

/** @param current Installed version, with or without a leading `v`. @param required `major.minor.patch`. @returns Whether `current` is at least `required`. */
export function satisfies(current: string, required: string): boolean {
  const left = readVersion(current);
  const right = readVersion(required);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

/** @param current Installed version. @param stderr Where the failure text is written. @param product Command name, such as `agent`. @returns `0` when the version is new enough, otherwise `1`. */
export function ensureSupportedNode(
  current: string,
  stderr: NodeVersionWriter,
  product: string,
): number {
  if (satisfies(current, REQUIRED_NODE)) return 0;
  const shown = current.replace(/^v/, '');
  stderr.write(
    `${product} 需要 Node.js ${REQUIRED_NODE} 或更高版本，当前为 ${shown}。\n升级方法：https://nodejs.org/\n`,
  );
  return 1;
}

/**
 * @param current Installed version.
 * @returns Whether the terminal interface can run on it.
 */
export function supportsTui(current: string): boolean {
  return satisfies(current, REQUIRED_NODE);
}

/**
 * @param current Installed version.
 * @returns Whether the optional `@opentui/core` native FFI renderer can load on it.
 */
export function supportsOpenTui(current: string): boolean {
  return satisfies(current, RECOMMENDED_NODE_OPENTUI);
}

/** @param current Installed version. @returns One doctor row, including whether it meets {@link REQUIRED_NODE}. */
export function nodeDoctorLine(current: string): string {
  const shown = current.replace(/^v/, '');
  const mark = satisfies(current, REQUIRED_NODE) ? '✓' : '✗';
  return `Node.js: ${shown}（需要 ≥ ${REQUIRED_NODE}） ${mark}\n`;
}

function readVersion(value: string): [number, number, number] | null {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
