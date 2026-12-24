/**
 * Pure standard 5-field Cron parser & timezone-aware occurrence calculator.
 *
 * Supports:
 * - Standard 5-field expressions: `minute hour dayOfMonth month dayOfWeek`
 * - Macros: `@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`, `@yearly`, `@annually`
 * - Wildcards (`*`), ranges (`1-5`), steps (`*\/15`, `9-17/2`), lists (`1,15,30`)
 * - Month aliases (`JAN`..`DEC`) and day-of-week aliases (`SUN`..`SAT`, `0` or `7` = Sunday)
 * - Standard Vixie-cron DOM/DOW union when both fields are restricted (neither is `*`)
 * - IANA timezone evaluation via `Intl.DateTimeFormat`
 */

const MACROS: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

export interface ParsedCronExpression {
  readonly normalized: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseTokenValue(
  raw: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  mapSevenToZero?: boolean,
): number {
  const lower = raw.trim().toLowerCase();
  if (aliases && lower in aliases) {
    return aliases[lower]!;
  }
  if (!/^\d+$/.test(lower)) {
    throw new Error(`Invalid cron field token "${raw}"`);
  }
  let num = Number(lower);
  if (mapSevenToZero && num === 7) num = 0;
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Cron value "${raw}" out of range (${min}-${max})`);
  }
  return num;
}

function parseField(
  rawField: string,
  min: number,
  max: number,
  options?: {
    aliases?: Readonly<Record<string, number>>;
    mapSevenToZero?: boolean;
  },
): { values: Set<number>; isWildcard: boolean } {
  const field = rawField.trim();
  if (!field) throw new Error('Empty cron field');
  const isWildcard = field === '*' || field.startsWith('*/');
  const values = new Set<number>();

  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Invalid cron list in "${rawField}"`);
    const slashParts = trimmed.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax "${trimmed}"`);
    }
    const rangeExpr = slashParts[0]!;
    const stepExpr = slashParts[1];
    let step = 1;
    if (stepExpr !== undefined) {
      if (!/^\d+$/.test(stepExpr)) {
        throw new Error(`Invalid cron step "${stepExpr}"`);
      }
      step = Number(stepExpr);
      if (step <= 0) {
        throw new Error(`Cron step must be positive in "${trimmed}"`);
      }
    }

    let rangeStart = min;
    let rangeEnd = max;
    if (rangeExpr !== '*') {
      const dashParts = rangeExpr.split('-');
      if (dashParts.length === 1) {
        const single = parseTokenValue(
          dashParts[0]!,
          min,
          max,
          options?.aliases,
          options?.mapSevenToZero,
        );
        rangeStart = single;
        rangeEnd = stepExpr !== undefined ? max : single;
      } else if (dashParts.length === 2) {
        rangeStart = parseTokenValue(
          dashParts[0]!,
          min,
          max,
          options?.aliases,
          options?.mapSevenToZero,
        );
        const rawEnd = dashParts[1]!;
        const isSundayEnd = options?.mapSevenToZero && rawEnd.trim() === '7';
        rangeEnd = isSundayEnd
          ? 7
          : parseTokenValue(
              rawEnd,
              min,
              max,
              options?.aliases,
              options?.mapSevenToZero,
            );
        if (rangeEnd < rangeStart) {
          throw new Error(`Cron range end < start in "${trimmed}"`);
        }
      } else {
        throw new Error(`Invalid cron range "${trimmed}"`);
      }
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(options?.mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${rawField}" matched no values`);
  }
  return { values, isWildcard };
}

export function parseCronExpression(raw: string): ParsedCronExpression {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Cron expression cannot be empty');
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Cron expression must have 5 fields (minute hour day month weekday), got ${parts.length}: "${raw}"`,
    );
  }

  const minute = parseField(parts[0]!, 0, 59);
  const hour = parseField(parts[1]!, 0, 23);
  const dom = parseField(parts[2]!, 1, 31);
  const month = parseField(parts[3]!, 1, 12, { aliases: MONTH_ALIASES });
  const dow = parseField(parts[4]!, 0, 6, {
    aliases: DOW_ALIASES,
    mapSevenToZero: true,
  });

  return {
    normalized: expanded,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

export function defaultLocalTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && resolved.trim()) return resolved.trim();
  } catch {
    // Fallback to UTC if Intl fails.
  }
  return 'UTC';
}

export function validateTimezone(tz: string | undefined): string {
  const candidate = tz?.trim() || defaultLocalTimezone();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    throw new Error(`Invalid IANA timezone: "${candidate}"`);
  }
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
    });
    if (formatterCache.size > 32) formatterCache.clear();
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function zonedPartsAt(epochMs: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(epochMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'weekday':
        weekday = WEEKDAY_MAP[part.value] ?? 0;
        break;
      case 'hour': {
        const h = Number(part.value);
        hour = h === 24 ? 0 : h;
        break;
      }
      case 'minute':
        minute = Number(part.value);
        break;
      default:
        break;
    }
  }
  return { year, month, day, weekday, hour, minute };
}

function matchesDay(parsed: ParsedCronExpression, dom: number, dow: number): boolean {
  const domMatch = parsed.daysOfMonth.has(dom);
  const dowMatch = parsed.daysOfWeek.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

const MINUTE_MS = 60_000;
const MAX_SEARCH_YEARS_MS = 4 * 366 * 24 * 60 * MINUTE_MS;

/**
 * Computes the next trigger timestamp strictly after `afterDate` for a 5-field Cron expression.
 * Returns null if no occurrence exists within 4 years (e.g. `0 0 31 2 *` Feb 31).
 */
export function nextCronOccurrence(
  cronExpr: string,
  afterDate: Date = new Date(),
  rawTimezone?: string,
): Date | null {
  const parsed = parseCronExpression(cronExpr);
  const timeZone = validateTimezone(rawTimezone);

  // Start at the next whole minute boundary strictly after `afterDate`.
  let candidateMs = (Math.floor(afterDate.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  const limitMs = candidateMs + MAX_SEARCH_YEARS_MS;

  while (candidateMs <= limitMs) {
    const z = zonedPartsAt(candidateMs, timeZone);

    if (!parsed.months.has(z.month)) {
      // Jump safely forward by 24 hours when in the wrong month (or 1 hour on the last day to avoid overshooting DST boundaries).
      candidateMs += z.day < 27 ? 24 * 60 * MINUTE_MS : 60 * MINUTE_MS;
      continue;
    }

    if (!matchesDay(parsed, z.day, z.weekday)) {
      // Jump to the next hour (safe across DST 23/25-hour days).
      const minsLeftInHour = 60 - z.minute;
      candidateMs += minsLeftInHour * MINUTE_MS;
      continue;
    }

    if (!parsed.hours.has(z.hour)) {
      const minsLeftInHour = 60 - z.minute;
      candidateMs += minsLeftInHour * MINUTE_MS;
      continue;
    }

    if (!parsed.minutes.has(z.minute)) {
      candidateMs += MINUTE_MS;
      continue;
    }

    return new Date(candidateMs);
  }

  return null;
}
