import { assertEquals, assertThrows } from '@std/assert';
import {
  bucketKey,
  planRetention,
  type PolicyPoint,
  previewRetentionExpiry,
  protectedReasonsForPoints,
  type RetentionPolicy,
  validateRetentionPolicy,
} from '#engine/backup/automated/retention-policy.ts';

const timeZone = 'America/Los_Angeles';

function point(
  id: string,
  cutMs: number,
  overrides: Partial<PolicyPoint> = {},
): PolicyPoint {
  return {
    id,
    sequence: 0,
    cutMs,
    pinned: false,
    held: false,
    level: 'uploaded',
    uniqueBytes: 10,
    totalBytes: 20,
    ...overrides,
  };
}

function policy(
  overrides: Partial<RetentionPolicy> = {},
): RetentionPolicy {
  return {
    recent: 0,
    hourly: 0,
    daily: 0,
    weekly: 0,
    monthly: 0,
    timeZone,
    ...overrides,
  };
}

Deno.test('backup retention: bucket keys use local ISO week math', () => {
  const lateUtc = Date.UTC(2026, 0, 1, 7, 30);
  assertEquals(
    bucketKey(lateUtc, 'hourly', timeZone),
    '2025-12-31T23',
  );
  assertEquals(bucketKey(lateUtc, 'daily', timeZone), '2025-12-31');
  assertEquals(bucketKey(lateUtc, 'weekly', timeZone), '2026-W01');
  assertEquals(bucketKey(lateUtc, 'monthly', timeZone), '2025-12');
  assertEquals(
    bucketKey(Date.UTC(2021, 0, 1, 20, 0), 'weekly', timeZone),
    '2020-W53',
  );
  assertEquals(
    bucketKey(Date.UTC(2026, 0, 4, 20, 0), 'weekly', timeZone),
    '2026-W01',
  );
  assertEquals(
    bucketKey(Date.UTC(2026, 0, 5, 20, 0), 'weekly', timeZone),
    '2026-W02',
  );
  assertEquals(
    bucketKey(Date.UTC(2026, 11, 28, 20, 0), 'weekly', timeZone),
    '2026-W53',
  );
  assertEquals(
    bucketKey(Date.UTC(2027, 0, 1, 20, 0), 'weekly', timeZone),
    '2026-W53',
  );
  assertEquals(
    bucketKey(Date.UTC(2027, 0, 4, 20, 0), 'weekly', timeZone),
    '2027-W01',
  );
});

Deno.test('backup retention: bucket union picks newest points', () => {
  const points = [
    point('a', Date.parse('2026-01-16T01:30:00Z'), { sequence: 6 }),
    point('f', Date.parse('2026-01-16T01:00:00Z'), { sequence: 5 }),
    point('b', Date.parse('2026-01-16T00:30:00Z'), { sequence: 4 }),
    point('c', Date.parse('2026-01-08T20:00:00Z'), { sequence: 3 }),
    point('d', Date.parse('2025-12-31T20:00:00Z'), { sequence: 2 }),
    point('e', Date.parse('2025-12-30T20:00:00Z'), { sequence: 1 }),
  ];
  const plan = planRetention(
    points,
    policy({
      recent: 1,
      hourly: 2,
      daily: 1,
      weekly: 2,
      monthly: 2,
    }),
  );
  assertEquals(plan.decisions.map((decision) => decision.point.id), [
    'a',
    'f',
    'b',
    'c',
    'd',
    'e',
  ]);
  const buckets = new Map(
    plan.decisions.map((decision) =>
      [
        decision.point.id,
        decision.keptByBuckets,
      ] as const
    ),
  );
  assertEquals(buckets.get('a'), [
    'recent',
    'hourly',
    'daily',
    'weekly',
    'monthly',
  ]);
  assertEquals(buckets.get('f'), []);
  assertEquals(buckets.get('b'), ['hourly']);
  assertEquals(buckets.get('c'), ['weekly']);
  assertEquals(buckets.get('d'), ['monthly']);
  assertEquals(buckets.get('e'), []);
  assertEquals(plan.keepIds, ['a', 'b', 'c', 'd']);
  assertEquals(plan.retireIds, ['f', 'e']);
  assertEquals(plan.protectedIds, ['a']);
  assertEquals(plan.projectedBytes, 40);
  assertEquals(plan.budgetExceeded, false);
  assertEquals(plan.shortfallBytes, 0);
});

Deno.test('backup retention: independent protection reasons', () => {
  const points = [
    point('plain', Date.parse('2026-01-01T20:00:00Z')),
    point('held', Date.parse('2026-01-02T20:00:00Z'), { held: true }),
    point('pinned', Date.parse('2026-01-03T20:00:00Z'), { pinned: true }),
    point('drilled', Date.parse('2026-01-04T20:00:00Z'), {
      level: 'restore_tested',
    }),
    point('checked', Date.parse('2026-01-05T20:00:00Z'), {
      level: 'storage_checked',
    }),
    point('latest', Date.parse('2026-01-06T20:00:00Z')),
  ];
  const reasons = protectedReasonsForPoints(points);
  assertEquals(reasons.get('latest'), ['latest_published']);
  assertEquals(reasons.get('checked'), ['latest_storage_checked']);
  assertEquals(reasons.get('drilled'), ['latest_restore_tested']);
  assertEquals(reasons.get('pinned'), ['pinned']);
  assertEquals(reasons.get('held'), ['active_hold']);
  assertEquals(reasons.get('plain'), []);
  const plan = planRetention(points, policy());
  assertEquals(plan.keepIds, [
    'latest',
    'checked',
    'drilled',
    'pinned',
    'held',
  ]);
  assertEquals(plan.retireIds, ['plain']);
  assertEquals(plan.protectedIds, plan.keepIds);
  assertEquals(plan.projectedBytes, 50);
});

Deno.test('backup retention: protection ties use sequence then id', () => {
  const cutMs = Date.parse('2026-01-01T00:00:00Z');
  const bySequence = protectedReasonsForPoints([
    point('a', cutMs, { sequence: 1 }),
    point('b', cutMs, { sequence: 2 }),
  ]);
  assertEquals(bySequence.get('a'), []);
  assertEquals(bySequence.get('b'), ['latest_published']);
  const byId = protectedReasonsForPoints([
    point('a', cutMs),
    point('z', cutMs),
  ]);
  assertEquals(byId.get('a'), []);
  assertEquals(byId.get('z'), ['latest_published']);
});

Deno.test('backup retention: expiry preview reports unique bytes', () => {
  const points = [
    point('old', Date.parse('2026-01-01T00:00:00Z'), { uniqueBytes: 7 }),
    point('new', Date.parse('2026-01-02T00:00:00Z')),
  ];
  assertEquals(previewRetentionExpiry(points, policy(), 100), {
    retiring: [{
      id: 'old',
      action: 'expire',
      reclaimableUniqueBytes: 7,
    }],
    keepingCount: 1,
    budgetExceeded: false,
    shortfallBytes: 0,
  });
});

Deno.test('backup retention: expiry precedes budget thinning', () => {
  const points = [
    point('e', Date.parse('2026-01-01T00:00:00Z'), {
      sequence: 1,
      uniqueBytes: 40,
    }),
    point('d', Date.parse('2026-01-02T00:00:00Z'), {
      sequence: 2,
      uniqueBytes: 10,
    }),
    point('c', Date.parse('2026-01-03T00:00:00Z'), {
      sequence: 3,
      uniqueBytes: 20,
    }),
    point('b', Date.parse('2026-01-04T00:00:00Z'), {
      sequence: 4,
      uniqueBytes: 30,
    }),
    point('a', Date.parse('2026-01-05T00:00:00Z'), {
      sequence: 5,
      uniqueBytes: 60,
    }),
  ];
  const withBudget = policy({ recent: 4, budgetBytes: 100 });
  const plan = planRetention(points, withBudget, 160);
  assertEquals(plan.keepIds, ['a', 'b']);
  assertEquals(plan.retireIds, ['c', 'd', 'e']);
  assertEquals(
    plan.decisions.map((decision) => [decision.point.id, decision.action]),
    [
      ['a', 'keep'],
      ['b', 'keep'],
      ['c', 'thin_budget'],
      ['d', 'thin_budget'],
      ['e', 'expire'],
    ],
  );
  assertEquals(plan.projectedBytes, 90);
  assertEquals(plan.budgetExceeded, false);
  assertEquals(plan.shortfallBytes, 0);
  assertEquals(previewRetentionExpiry(points, withBudget, 160), {
    retiring: [
      { id: 'c', action: 'thin_budget', reclaimableUniqueBytes: 20 },
      { id: 'd', action: 'thin_budget', reclaimableUniqueBytes: 10 },
      { id: 'e', action: 'expire', reclaimableUniqueBytes: 40 },
    ],
    keepingCount: 2,
    budgetExceeded: false,
    shortfallBytes: 0,
  });
  const overBudget = planRetention(points, withBudget, 1000);
  assertEquals(overBudget.keepIds, ['a']);
  assertEquals(overBudget.projectedBytes, 900);
  assertEquals(overBudget.budgetExceeded, true);
  assertEquals(overBudget.shortfallBytes, 800);
});

Deno.test('backup retention: budget shortfall keeps protected points', () => {
  const points = [
    point('plain', Date.parse('2026-01-01T00:00:00Z'), { uniqueBytes: 10 }),
    point('held', Date.parse('2026-01-02T00:00:00Z'), {
      held: true,
      uniqueBytes: 20,
    }),
    point('pinned', Date.parse('2026-01-03T00:00:00Z'), {
      pinned: true,
      uniqueBytes: 40,
    }),
    point('drilled', Date.parse('2026-01-04T00:00:00Z'), {
      level: 'restore_tested',
      uniqueBytes: 60,
    }),
    point('checked', Date.parse('2026-01-05T00:00:00Z'), {
      level: 'storage_checked',
      uniqueBytes: 80,
    }),
    point('latest', Date.parse('2026-01-06T00:00:00Z'), {
      uniqueBytes: 100,
    }),
  ];
  const plan = planRetention(points, policy({ budgetBytes: 10 }), 310);
  assertEquals(plan.keepIds, [
    'latest',
    'checked',
    'drilled',
    'pinned',
    'held',
  ]);
  assertEquals(plan.retireIds, ['plain']);
  assertEquals(plan.projectedBytes, 300);
  assertEquals(plan.budgetExceeded, true);
  assertEquals(plan.shortfallBytes, 290);
  assertEquals(
    plan.decisions.filter((decision) => decision.protectedBy.length > 0)
      .every((decision) => decision.keep && decision.action === 'keep'),
    true,
  );
});

Deno.test('backup retention: budget requires measured shared bytes', () => {
  const points = [
    point('old', Date.parse('2026-01-01T00:00:00Z'), {
      uniqueBytes: 10,
      totalBytes: 100,
    }),
    point('new', Date.parse('2026-01-02T00:00:00Z'), {
      uniqueBytes: 10,
      totalBytes: 100,
    }),
  ];
  const withBudget = policy({ budgetBytes: 100 });
  const errorMessage = 'budgetBytes requires measured currentTotalBytes';
  assertThrows(
    () => planRetention(points, withBudget),
    RangeError,
    errorMessage,
  );
  assertThrows(
    () => previewRetentionExpiry(points, withBudget),
    RangeError,
    errorMessage,
  );

  const plan = planRetention(points, withBudget, 180);
  assertEquals(plan.projectedBytes, 170);
  assertEquals(plan.budgetExceeded, true);
  assertEquals(plan.shortfallBytes, 70);
});

Deno.test('backup retention: policy validation rejects invalid values', () => {
  assertThrows(
    () => validateRetentionPolicy(policy({ recent: -1 })),
    RangeError,
    'recent',
  );
  assertThrows(
    () => validateRetentionPolicy(policy({ hourly: 1.5 })),
    RangeError,
    'hourly',
  );
  assertThrows(
    () => validateRetentionPolicy(policy({ timeZone: 'Not/AZone' })),
    RangeError,
  );
  assertThrows(
    () => validateRetentionPolicy(policy({ budgetBytes: -1 })),
    RangeError,
    'budgetBytes',
  );
  assertThrows(
    () => validateRetentionPolicy(policy({ budgetBytes: Infinity })),
    RangeError,
    'budgetBytes',
  );
  validateRetentionPolicy(policy({ budgetBytes: null }));
  validateRetentionPolicy(policy({ budgetBytes: 1.5 }));
  assertEquals(planRetention([], policy({ budgetBytes: 0 }), 0), {
    decisions: [],
    keepIds: [],
    retireIds: [],
    protectedIds: [],
    projectedBytes: 0,
    budgetExceeded: false,
    shortfallBytes: 0,
  });
});
