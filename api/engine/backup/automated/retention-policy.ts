import {
  validateTimeZone,
  zonedParts,
} from '#engine/backup/automated/schedule.ts';

export type RetentionPolicy = {
  recent: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
  timeZone: string;
  budgetBytes?: number | null;
};

export type VerificationLevel =
  | 'uploaded'
  | 'storage_checked'
  | 'restore_tested';

export type PolicyPoint = {
  id: string;
  sequence: number;
  cutMs: number;
  pinned: boolean;
  held: boolean;
  level: VerificationLevel;
  uniqueBytes: number;
  totalBytes: number;
};

export type ProtectionReason =
  | 'latest_published'
  | 'latest_storage_checked'
  | 'latest_restore_tested'
  | 'pinned'
  | 'active_hold';

export type BucketReason =
  | 'recent'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly';

export type RetentionDecision = {
  point: PolicyPoint;
  keep: boolean;
  protectedBy: ProtectionReason[];
  keptByBuckets: BucketReason[];
  action: 'keep' | 'expire' | 'thin_budget';
};

export type RetentionPlan = {
  decisions: RetentionDecision[];
  keepIds: string[];
  retireIds: string[];
  protectedIds: string[];
  projectedBytes: number;
  budgetExceeded: boolean;
  shortfallBytes: number;
};

const dayMs = 24 * 60 * 60 * 1000;
const weekMs = 7 * dayMs;

function compareChronological(a: PolicyPoint, b: PolicyPoint): number {
  if (a.cutMs !== b.cutMs) return a.cutMs - b.cutMs;
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function utcDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

function isoThursday(year: number, month: number, day: number): Date {
  const date = utcDate(year, month, day);
  const isoWeekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - isoWeekday);
  return date;
}

function padded(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

export function validateRetentionPolicy(policy: RetentionPolicy): void {
  for (
    const bucket of [
      'recent',
      'hourly',
      'daily',
      'weekly',
      'monthly',
    ] as const
  ) {
    const count = policy[bucket];
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`${bucket} must be a non-negative integer`);
    }
  }
  validateTimeZone(policy.timeZone);
  if (
    policy.budgetBytes != null &&
    (!Number.isFinite(policy.budgetBytes) || policy.budgetBytes < 0)
  ) {
    throw new RangeError('budgetBytes must be non-negative');
  }
}

export function bucketKey(
  cutMs: number,
  bucket: Exclude<BucketReason, 'recent'>,
  timeZone: string,
): string {
  const parts = zonedParts(cutMs, timeZone);
  const year = padded(parts.year, 4);
  const month = padded(parts.month, 2);
  const day = padded(parts.day, 2);
  if (bucket === 'hourly') {
    return `${year}-${month}-${day}T${padded(parts.hour, 2)}`;
  }
  if (bucket === 'daily') return `${year}-${month}-${day}`;
  if (bucket === 'monthly') return `${year}-${month}`;
  const thursday = isoThursday(parts.year, parts.month, parts.day);
  const isoYear = thursday.getUTCFullYear();
  const firstThursday = isoThursday(isoYear, 1, 4);
  const week = Math.floor(
    (thursday.getTime() - firstThursday.getTime()) / weekMs,
  ) + 1;
  return `${padded(isoYear, 4)}-W${padded(week, 2)}`;
}

export function protectedReasonsForPoints(
  points: readonly PolicyPoint[],
): Map<string, ProtectionReason[]> {
  const ordered = [...points].sort((a, b) => compareChronological(b, a));
  const protectedReasons = new Map<string, ProtectionReason[]>();
  for (const point of points) protectedReasons.set(point.id, []);
  const addReason = (point: PolicyPoint, reason: ProtectionReason) => {
    protectedReasons.get(point.id)?.push(reason);
  };
  if (ordered[0]) addReason(ordered[0], 'latest_published');
  const storageChecked = ordered.find((point) =>
    point.level === 'storage_checked' || point.level === 'restore_tested'
  );
  if (storageChecked) addReason(storageChecked, 'latest_storage_checked');
  const restoreTested = ordered.find((point) =>
    point.level === 'restore_tested'
  );
  if (restoreTested) addReason(restoreTested, 'latest_restore_tested');
  for (const point of ordered) {
    if (point.pinned) addReason(point, 'pinned');
    if (point.held) addReason(point, 'active_hold');
  }
  return protectedReasons;
}

export function planRetention(
  points: readonly PolicyPoint[],
  policy: RetentionPolicy,
  currentTotalBytes?: number,
): RetentionPlan {
  validateRetentionPolicy(policy);
  if (policy.budgetBytes != null && currentTotalBytes === undefined) {
    throw new RangeError('budgetBytes requires measured currentTotalBytes');
  }
  const ordered = [...points].sort((a, b) => compareChronological(b, a));
  const protectedReasons = protectedReasonsForPoints(points);
  const bucketReasons = new Map<string, BucketReason[]>();
  for (const point of points) bucketReasons.set(point.id, []);
  const addBucket = (point: PolicyPoint, bucket: BucketReason) => {
    bucketReasons.get(point.id)?.push(bucket);
  };

  for (const point of ordered.slice(0, policy.recent)) {
    addBucket(point, 'recent');
  }
  for (const bucket of ['hourly', 'daily', 'weekly', 'monthly'] as const) {
    const selectedKeys = new Set<string>();
    for (const point of ordered) {
      if (selectedKeys.size >= policy[bucket]) break;
      const key = bucketKey(point.cutMs, bucket, policy.timeZone);
      if (selectedKeys.has(key)) continue;
      selectedKeys.add(key);
      addBucket(point, bucket);
    }
  }

  const decisions: RetentionDecision[] = ordered.map((point) => {
    const protectedBy = protectedReasons.get(point.id) ?? [];
    const keptByBuckets = bucketReasons.get(point.id) ?? [];
    const keep = protectedBy.length > 0 || keptByBuckets.length > 0;
    return {
      point,
      keep,
      protectedBy,
      keptByBuckets,
      action: keep ? 'keep' : 'expire',
    };
  });

  let projectedBytes = currentTotalBytes ??
    ordered.reduce((total, point) => total + point.uniqueBytes, 0);
  for (const decision of decisions) {
    if (!decision.keep) {
      projectedBytes = Math.max(
        0,
        projectedBytes - decision.point.uniqueBytes,
      );
    }
  }

  let budgetExceeded = false;
  let shortfallBytes = 0;
  if (typeof policy.budgetBytes === 'number') {
    const oldestFirst = [...decisions].reverse();
    for (const decision of oldestFirst) {
      if (projectedBytes <= policy.budgetBytes) break;
      if (!decision.keep || decision.protectedBy.length > 0) continue;
      decision.keep = false;
      decision.action = 'thin_budget';
      projectedBytes = Math.max(
        0,
        projectedBytes - decision.point.uniqueBytes,
      );
    }
    budgetExceeded = projectedBytes > policy.budgetBytes;
    shortfallBytes = budgetExceeded ? projectedBytes - policy.budgetBytes : 0;
  }

  return {
    decisions,
    keepIds: decisions.filter((decision) => decision.keep).map((decision) =>
      decision.point.id
    ),
    retireIds: decisions.filter((decision) => !decision.keep).map((decision) =>
      decision.point.id
    ),
    protectedIds: decisions.filter((decision) =>
      decision.protectedBy.length > 0
    ).map((decision) => decision.point.id),
    projectedBytes,
    budgetExceeded,
    shortfallBytes,
  };
}

export function previewRetentionExpiry(
  points: readonly PolicyPoint[],
  policy: RetentionPolicy,
  currentTotalBytes?: number,
): {
  retiring: {
    id: string;
    action: 'expire' | 'thin_budget';
    reclaimableUniqueBytes: number;
  }[];
  keepingCount: number;
  budgetExceeded: boolean;
  shortfallBytes: number;
} {
  const plan = planRetention(points, policy, currentTotalBytes);
  return {
    retiring: plan.decisions.filter((decision) => !decision.keep).map(
      (decision) => ({
        id: decision.point.id,
        action: decision.action === 'thin_budget' ? 'thin_budget' : 'expire',
        reclaimableUniqueBytes: decision.point.uniqueBytes,
      }),
    ),
    keepingCount: plan.keepIds.length,
    budgetExceeded: plan.budgetExceeded,
    shortfallBytes: plan.shortfallBytes,
  };
}
