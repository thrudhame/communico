import { assertEquals, assertThrows } from '@std/assert';
import {
  coalesceMissedSlots,
  type DestinationSchedule,
  isRetryableBackupError,
  nextRetryDelayMs,
  nextScheduledRun,
  resolveWallClockMs,
  scheduleRuleFromPreset,
  validateSchedule,
  validateTimeZone,
  zonedParts,
} from '#engine/backup/automated/schedule.ts';

const timeZone = 'America/Los_Angeles';
const minuteMs = 60 * 1000;

function intervalSchedule(intervalMinutes = 15): DestinationSchedule {
  return {
    rule: { kind: 'interval', intervalMinutes },
    timeZone: 'UTC',
    enabled: true,
  };
}

function dailySchedule(hour: number, minute: number): DestinationSchedule {
  return {
    rule: { kind: 'daily', hour, minute },
    timeZone,
    enabled: true,
  };
}

Deno.test('backup schedule: every preset maps to its required rule', () => {
  const cases = [
    ['15m', { kind: 'interval', intervalMinutes: 15 }],
    ['30m', { kind: 'interval', intervalMinutes: 30 }],
    ['1h', { kind: 'interval', intervalMinutes: 60 }],
    ['6h', { kind: 'interval', intervalMinutes: 360 }],
    ['daily', { kind: 'daily', hour: 3, minute: 0 }],
    ['weekly', { kind: 'weekly', weekday: 0, hour: 3, minute: 0 }],
  ] as const;
  for (const [preset, expected] of cases) {
    assertEquals(scheduleRuleFromPreset(preset), expected);
  }
  assertEquals(
    scheduleRuleFromPreset('daily', { hour: 4, minute: 45 }),
    { kind: 'daily', hour: 4, minute: 45 },
  );
  assertEquals(
    scheduleRuleFromPreset('weekly', {
      weekday: 1,
      hour: 5,
      minute: 15,
    }),
    { kind: 'weekly', weekday: 1, hour: 5, minute: 15 },
  );
});

Deno.test('backup schedule: validation rejects invalid zones and rules', () => {
  assertEquals(validateTimeZone(timeZone), timeZone);
  assertThrows(() => validateTimeZone('Not/AZone'), RangeError);
  assertThrows(
    () => validateSchedule(intervalSchedule(0)),
    RangeError,
    'positive integer',
  );
  assertThrows(
    () => validateSchedule(intervalSchedule(1.5)),
    RangeError,
    'positive integer',
  );
  assertThrows(
    () => validateSchedule(intervalSchedule(Number.MAX_SAFE_INTEGER)),
    RangeError,
    '525600',
  );
  assertThrows(
    () => validateSchedule(dailySchedule(24, 0)),
    RangeError,
    'wall time',
  );
  assertThrows(
    () => validateSchedule(dailySchedule(3, 60)),
    RangeError,
    'wall time',
  );
  const invalidWeekday = {
    rule: { kind: 'weekly', weekday: 7, hour: 3, minute: 0 },
    timeZone,
    enabled: true,
  } as unknown as DestinationSchedule;
  assertThrows(
    () => validateSchedule(invalidWeekday),
    RangeError,
    'weekday',
  );
});

Deno.test('backup schedule: custom intervals align strictly later', () => {
  const base = Date.UTC(2026, 0, 1, 0, 0);
  assertEquals(
    nextScheduledRun(intervalSchedule(7), base),
    base + 7 * minuteMs,
  );
  assertEquals(
    nextScheduledRun(intervalSchedule(7), base + minuteMs),
    base + 7 * minuteMs,
  );
  assertEquals(
    nextScheduledRun(intervalSchedule(7), base + 7 * minuteMs),
    base + 14 * minuteMs,
  );
  assertEquals(
    nextScheduledRun({ ...intervalSchedule(), enabled: false }, base),
    null,
  );
});

Deno.test('backup schedule: calendar rules use named-zone wall time', () => {
  const afterMidnight = Date.UTC(2026, 0, 15, 8, 0);
  const firstRun = Date.UTC(2026, 0, 15, 11, 0);
  assertEquals(nextScheduledRun(dailySchedule(3, 0), afterMidnight), firstRun);
  assertEquals(
    nextScheduledRun(dailySchedule(3, 0), firstRun),
    Date.UTC(2026, 0, 16, 11, 0),
  );
  const weekly: DestinationSchedule = {
    rule: { kind: 'weekly', weekday: 1, hour: 3, minute: 0 },
    timeZone,
    enabled: true,
  };
  assertEquals(
    nextScheduledRun(weekly, Date.UTC(2026, 0, 5, 11, 0)),
    Date.UTC(2026, 0, 12, 11, 0),
  );
  assertEquals(zonedParts(Date.UTC(2026, 0, 4, 20, 0), timeZone), {
    year: 2026,
    month: 1,
    day: 4,
    weekday: 0,
    hour: 12,
    minute: 0,
  });
});

Deno.test('backup schedule: spring-forward wall-clock gaps are skipped', () => {
  assertEquals(resolveWallClockMs(2026, 3, 8, 2, 30, timeZone), null);
  const afterMidnight = Date.UTC(2026, 2, 8, 8, 0);
  assertEquals(
    nextScheduledRun(dailySchedule(2, 30), afterMidnight),
    Date.UTC(2026, 2, 9, 9, 30),
  );
});

Deno.test('backup schedule: fall-back repeats use the first occurrence', () => {
  const firstOccurrence = Date.UTC(2026, 10, 1, 8, 30);
  assertEquals(
    resolveWallClockMs(2026, 11, 1, 1, 30, timeZone),
    firstOccurrence,
  );
  const schedule = dailySchedule(1, 30);
  assertEquals(
    nextScheduledRun(schedule, Date.UTC(2026, 9, 31, 8, 30)),
    firstOccurrence,
  );
  assertEquals(
    nextScheduledRun(schedule, firstOccurrence),
    Date.UTC(2026, 10, 2, 9, 30),
  );
});

Deno.test('backup schedule: coalescing preserves manual requests', () => {
  const schedule = intervalSchedule();
  const base = Date.UTC(2026, 0, 1, 0, 0);
  assertEquals(
    coalesceMissedSlots(schedule, base + 15 * minuteMs, base, false),
    {
      runNow: false,
      reason: 'none',
      skippedSlots: 0,
      nextDueMs: base + 15 * minuteMs,
    },
  );
  assertEquals(
    coalesceMissedSlots(schedule, base + 15 * minuteMs, base, true),
    {
      runNow: true,
      reason: 'manual',
      skippedSlots: 0,
      nextDueMs: base + 15 * minuteMs,
    },
  );
  assertEquals(coalesceMissedSlots(schedule, base, base, false), {
    runNow: true,
    reason: 'due',
    skippedSlots: 0,
    nextDueMs: base + 15 * minuteMs,
  });
  assertEquals(
    coalesceMissedSlots(schedule, base, base + 30 * minuteMs, false),
    {
      runNow: true,
      reason: 'coalesced',
      skippedSlots: 2,
      nextDueMs: base + 45 * minuteMs,
    },
  );
  assertEquals(
    coalesceMissedSlots(schedule, base, base + 16 * minuteMs, true),
    {
      runNow: true,
      reason: 'coalesced',
      skippedSlots: 1,
      nextDueMs: base + 30 * minuteMs,
    },
  );
  assertEquals(
    coalesceMissedSlots(
      { ...schedule, enabled: false },
      base,
      base + 30 * minuteMs,
      true,
    ),
    {
      runNow: true,
      reason: 'manual',
      skippedSlots: 0,
      nextDueMs: null,
    },
  );
});

Deno.test('backup schedule: only transient failures are retryable', () => {
  const transient = [
    'network',
    'timeout',
    'rate_limit',
    'storage_busy',
  ] as const;
  const permanent = [
    'auth_invalid',
    'trust_changed',
    'config_invalid',
    'quota_exceeded',
  ] as const;
  for (const kind of transient) {
    assertEquals(isRetryableBackupError(kind), true);
  }
  for (const kind of permanent) {
    assertEquals(isRetryableBackupError(kind), false);
  }
});

Deno.test('backup schedule: bounded jittered retry backoff', () => {
  const policy = { baseMs: 1000, maxMs: 5000, maxAttempts: 4 };
  assertEquals(nextRetryDelayMs(0, policy, 1), null);
  assertEquals(nextRetryDelayMs(5, policy, 1), null);
  assertEquals(nextRetryDelayMs(1, policy, 0), 500);
  assertEquals(nextRetryDelayMs(1, policy, 0.5), 750);
  assertEquals(nextRetryDelayMs(1, policy, 1), 1000);
  assertEquals(nextRetryDelayMs(2, policy, 1), 2000);
  assertEquals(nextRetryDelayMs(3, policy, 1), 4000);
  assertEquals(nextRetryDelayMs(4, policy, 0), 2500);
  assertEquals(nextRetryDelayMs(4, policy, 1), 5000);
  assertEquals(nextRetryDelayMs(1, policy, -10), 500);
  assertEquals(nextRetryDelayMs(1, policy, 10), 1000);
  assertEquals(
    nextRetryDelayMs(1, { baseMs: 101, maxMs: 1000, maxAttempts: 1 }, 0.5),
    76,
  );
});
