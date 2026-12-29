export type SchedulePreset =
  | '15m'
  | '30m'
  | '1h'
  | '6h'
  | 'daily'
  | 'weekly';

export type CalendarRule =
  | { kind: 'daily'; hour: number; minute: number }
  | {
    kind: 'weekly';
    weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    hour: number;
    minute: number;
  };

export type ScheduleRule =
  | { kind: 'interval'; intervalMinutes: number }
  | CalendarRule;

export type DestinationSchedule = {
  rule: ScheduleRule;
  timeZone: string;
  enabled: boolean;
};

export type BackoffPolicy = {
  baseMs: number;
  maxMs: number;
  maxAttempts: number;
};

export const MAX_INTERVAL_MINUTES = 525_600;

const dayMs = 24 * 60 * 60 * 1000;
const minuteMs = 60 * 1000;
const weekdays: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function utcDateMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date.getTime();
}

export function validateTimeZone(timeZone: string): string {
  new Intl.DateTimeFormat('en-US', { timeZone });
  return timeZone;
}

export function validateSchedule(schedule: DestinationSchedule): void {
  validateTimeZone(schedule.timeZone);
  const rule = schedule.rule;
  if (rule.kind === 'interval') {
    if (
      !Number.isInteger(rule.intervalMinutes) || rule.intervalMinutes < 1 ||
      rule.intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
      throw new RangeError(
        'intervalMinutes must be a positive integer no greater than 525600',
      );
    }
    return;
  }
  if (
    !Number.isInteger(rule.hour) || rule.hour < 0 || rule.hour > 23 ||
    !Number.isInteger(rule.minute) || rule.minute < 0 || rule.minute > 59
  ) {
    throw new RangeError('calendar wall time is invalid');
  }
  if (
    rule.kind === 'weekly' &&
    (!Number.isInteger(rule.weekday) || rule.weekday < 0 || rule.weekday > 6)
  ) {
    throw new RangeError('weekday must be between 0 and 6');
  }
}

export function scheduleRuleFromPreset(
  preset: SchedulePreset,
  wallTime: {
    weekday?: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    hour?: number;
    minute?: number;
  } = {},
): ScheduleRule {
  const hour = wallTime.hour ?? 3;
  const minute = wallTime.minute ?? 0;
  switch (preset) {
    case '15m':
      return { kind: 'interval', intervalMinutes: 15 };
    case '30m':
      return { kind: 'interval', intervalMinutes: 30 };
    case '1h':
      return { kind: 'interval', intervalMinutes: 60 };
    case '6h':
      return { kind: 'interval', intervalMinutes: 360 };
    case 'daily':
      return { kind: 'daily', hour, minute };
    case 'weekly':
      return {
        kind: 'weekly',
        weekday: wallTime.weekday ?? 0,
        hour,
        minute,
      };
  }
}

export function zonedParts(
  epochMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: weekdays[values.weekday],
    hour: Number(values.hour) % 24,
    minute: Number(values.minute),
  };
}

function matchesWallClock(
  parts: ReturnType<typeof zonedParts>,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  return parts.year === year && parts.month === month && parts.day === day &&
    parts.hour === hour && parts.minute === minute;
}

function timeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const parts = zonedParts(epochMs, timeZone);
  const wallClockAsUtc = utcDateMs(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
  );
  return wallClockAsUtc - epochMs;
}

export function resolveWallClockMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  if (
    !Number.isInteger(year) || !Number.isInteger(month) || month < 1 ||
    month > 12 || !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59
  ) {
    return null;
  }
  validateTimeZone(timeZone);
  const wallClockAsUtc = utcDateMs(year, month, day, hour, minute);
  const offsets = new Set<number>();
  for (const sampleDays of [-2, -1, 0, 1, 2]) {
    offsets.add(
      timeZoneOffsetMs(wallClockAsUtc + sampleDays * dayMs, timeZone),
    );
  }
  const candidates: number[] = [];
  for (const offset of offsets) {
    const candidate = wallClockAsUtc - offset;
    if (
      matchesWallClock(
        zonedParts(candidate, timeZone),
        year,
        month,
        day,
        hour,
        minute,
      )
    ) {
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a - b);
  return candidates[0] ?? null;
}

export function nextScheduledRun(
  schedule: DestinationSchedule,
  afterMs: number,
): number | null {
  if (!schedule.enabled) return null;
  validateSchedule(schedule);
  const rule = schedule.rule;
  if (rule.kind === 'interval') {
    const stepMs = rule.intervalMinutes * minuteMs;
    return (Math.floor(afterMs / stepMs) + 1) * stepMs;
  }
  const start = zonedParts(afterMs, schedule.timeZone);
  for (let dayOffset = 0; dayOffset < 370; dayOffset++) {
    const date = new Date(
      utcDateMs(start.year, start.month, start.day + dayOffset),
    );
    if (
      rule.kind === 'weekly' &&
      (start.weekday + dayOffset) % 7 !== rule.weekday
    ) {
      continue;
    }
    const candidate = resolveWallClockMs(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      rule.hour,
      rule.minute,
      schedule.timeZone,
    );
    if (candidate !== null && candidate > afterMs) return candidate;
  }
  return null;
}

export function coalesceMissedSlots(
  schedule: DestinationSchedule,
  nextDueMs: number,
  nowMs: number,
  pendingManual: boolean,
): {
  runNow: boolean;
  reason: 'manual' | 'due' | 'coalesced' | 'none';
  skippedSlots: number;
  nextDueMs: number | null;
} {
  if (!schedule.enabled) {
    return {
      runNow: pendingManual,
      reason: pendingManual ? 'manual' : 'none',
      skippedSlots: 0,
      nextDueMs: null,
    };
  }
  validateSchedule(schedule);
  if (nowMs < nextDueMs) {
    return {
      runNow: pendingManual,
      reason: pendingManual ? 'manual' : 'none',
      skippedSlots: 0,
      nextDueMs,
    };
  }
  if (schedule.rule.kind === 'interval') {
    const stepMs = schedule.rule.intervalMinutes * minuteMs;
    const skippedSlots = Math.floor((nowMs - nextDueMs) / stepMs);
    const upcoming = nextScheduledRun(schedule, nowMs);
    return {
      runNow: true,
      reason: skippedSlots > 0 ? 'coalesced' : 'due',
      skippedSlots,
      nextDueMs: upcoming,
    };
  }
  let skippedSlots = 0;
  let upcoming = nextScheduledRun(schedule, nextDueMs);
  while (upcoming !== null && upcoming <= nowMs) {
    skippedSlots++;
    upcoming = nextScheduledRun(schedule, upcoming);
  }
  return {
    runNow: true,
    reason: skippedSlots > 0 ? 'coalesced' : 'due',
    skippedSlots,
    nextDueMs: upcoming,
  };
}

export function isRetryableBackupError(
  kind:
    | 'network'
    | 'timeout'
    | 'rate_limit'
    | 'storage_busy'
    | 'auth_invalid'
    | 'trust_changed'
    | 'config_invalid'
    | 'quota_exceeded',
): boolean {
  return kind === 'network' || kind === 'timeout' || kind === 'rate_limit' ||
    kind === 'storage_busy';
}

export function nextRetryDelayMs(
  attempt: number,
  policy: BackoffPolicy,
  randomUnit = Math.random(),
): number | null {
  if (attempt < 1 || attempt > policy.maxAttempts) return null;
  const boundedMs = Math.min(
    policy.maxMs,
    policy.baseMs * 2 ** (attempt - 1),
  );
  const clampedRandom = Math.min(1, Math.max(0, randomUnit));
  return Math.round(boundedMs * (0.5 + 0.5 * clampedRandom));
}
