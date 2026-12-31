import type { BackupDestination, BackupStatus } from '../protocol/types.ts';

function destinationHealth(
  status: BackupStatus,
  destination: BackupDestination,
  now: number,
) {
  const { id, name, runtime } = destination;
  const { anchor, catalog, notifications } = status;
  const point = catalog.find((entry) =>
    entry.destinationId === id && entry.pointId === runtime.lastProtectedPointId
  );
  const receipt = runtime.lastReceipt;
  // Publication, checking storage and recording the receipt are separate
  // updates. Never advance the checklist on a partial snapshot.
  const currentKey = anchor?.status === 'active' &&
    point?.epoch === anchor.epoch;
  const checked = currentKey && point && receipt &&
    receipt.pointId === point.pointId && receipt.sequence === point.sequence &&
    receipt.cutAt === point.cutAt &&
    runtime.lastProtectedCutAt === point.cutAt &&
    Number.isFinite(Date.parse(point.cutAt)) && point.storageCheckedAt &&
    Number.isFinite(Date.parse(point.storageCheckedAt)) &&
    runtime.lastScrubOk !== false;
  const cutAt = checked ? point.cutAt : undefined;
  const problems: string[] = [];
  if (!destination.enabled) problems.push('Disabled');
  else if (destination.paused) problems.push('Paused');
  else if (!destination.schedule.enabled) problems.push('Schedule disabled');
  if (runtime.lastError || runtime.consecutiveFailures > 0) {
    problems.push('Backup failed');
  }
  if (runtime.lastScrubOk === false) problems.push('Storage check failed');
  if (runtime.lastDrillOk === false) problems.push('Restore drill failed');
  if (anchor?.status !== 'active') problems.push('Recovery kit required');
  else if (point && !currentKey) problems.push('Older recovery key');
  else if (cutAt && now - Date.parse(cutAt) > notifications.staleAfterMs) {
    problems.push('Backup stale');
  } else if (!cutAt && !problems.length) {
    problems.push('Waiting for first verified backup');
  }
  return { id, name, cutAt, problems, sameMachine: !!destination.warning };
}

export function backupHealth(status: BackupStatus, now = Date.now()) {
  const destinations = status.destinations.map((destination) =>
    destinationHealth(status, destination, now)
  );
  const checked = destinations.filter((row) => row.cutAt).sort((a, b) =>
    Date.parse(b.cutAt!) - Date.parse(a.cutAt!)
  );
  const healthy = checked.filter((row) => !row.problems.length);
  const best = healthy[0] ?? checked[0];
  return {
    kit: status.anchor?.status ?? 'unconfigured',
    destinations,
    verified: best?.cutAt ? { name: best.name, cutAt: best.cutAt } : undefined,
    localOnly: !!best &&
      (healthy.length ? healthy : checked).every((row) => row.sameMachine),
    problems: destinations.filter((row) => row.problems.length),
  };
}

export type BackupHealth = ReturnType<typeof backupHealth>;

// Scheduler progress and age transitions do not require a browser mutation
// and can happen without an Admin event. Wake sooner for an imminent change.
export function backupRefreshDelay(
  status: BackupStatus | undefined,
  now = Date.now(),
) {
  if (!status) return 15_000;
  if (!status.destinations.length) return;
  let delay = 60_000;
  for (
    const { id, runtime, enabled, paused, schedule } of status.destinations
  ) {
    if (runtime.lastProtectedCutAt) {
      const staleIn = Date.parse(runtime.lastProtectedCutAt) +
        status.notifications.staleAfterMs + 1 - now;
      if (staleIn > 0) delay = Math.min(delay, staleIn);
    }
    const running = status.jobs.some((job) =>
      job.destinationId === id && !job.finishedAt
    );
    if (running || runtime.manualRequested) delay = Math.min(delay, 5_000);
    if (enabled && !paused && schedule.enabled) {
      const due = runtime.backoffUntil ?? runtime.nextDueAt;
      const untilDue = due ? Date.parse(due) - now : 0;
      delay = Math.min(delay, untilDue > 0 ? untilDue : 5_000);
    }
  }
  return delay;
}
