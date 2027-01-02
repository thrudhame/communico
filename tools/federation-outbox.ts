import { adminRequest, cliArgs, runCli } from '#root/tools/admin-client.ts';
import type { reviewOutbox } from '#engine/federation/operator.ts';
type Review = Awaited<ReturnType<typeof reviewOutbox>>;

function usage(): never {
  console.error(
    'usage: deno task federation-outbox -- list [<destination>] | retry <destination> | prune <destination> | resume <destination> <txnId> <digest> <attempt>',
  );
  Deno.exit(2);
}

function relative(ms: number | null, now: number, expiry = false): string {
  if (ms === null) return '-';
  const s = Math.floor(Math.abs(now - ms) / 1000);
  const magnitude = s < 60
    ? `${s}s`
    : s < 3600
    ? `${Math.floor(s / 60)}m`
    : s < 86400
    ? `${Math.floor(s / 3600)}h`
    : `${Math.floor(s / 86400)}d`;
  if (expiry) {
    return ms > now ? `expires in ${magnitude}` : `expired ${magnitude} ago`;
  }
  return ms > now ? `in ${magnitude}` : `${magnitude} ago`;
}

export function command(args: string[]): Promise<void> {
  return runCli(async () => {
    const [cmd, arg] = args;
    if (cmd === 'list') {
      const { rows, statuses, commons } = await adminRequest<Review>(
        'federation-outbox/list',
        { destination: arg },
      );
      const byDest = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = byDest.get(row.destination) ?? [];
        list.push(row);
        byDest.set(row.destination, list);
      }
      const statusOf = new Map(statuses.map((s) => [s.destination, s]));
      const commonsOf = new Map((commons ?? []).map((s) => [s.destination, s]));
      const dests = [
        ...new Set([...byDest.keys(), ...statusOf.keys(), ...commonsOf.keys()]),
      ].sort();
      const now = Date.now();
      if (!dests.length) console.log('outbox empty');
      for (const d of dests) {
        const s = statusOf.get(d), queued = byDest.get(d) ?? [];
        const inflight = queued.find((r) => r.inflightTxn !== null);
        console.log(
          `${d}: ${queued.length} queued` +
            (inflight ? `, in-flight ${inflight.inflightTxn}` : '') +
            (s
              ? `, failures ${s.failures} (${s.failuresTotal} lifetime / ${s.attemptsTotal} attempts)` +
                (s.unreachableSinceMs !== null
                  ? `, unreachable since ${relative(s.unreachableSinceMs, now)}`
                  : '') +
                (s.nextAttemptMs > now
                  ? `, next attempt ${relative(s.nextAttemptMs, now)}`
                  : '') +
                (s.lastError ? `, last error: ${s.lastError}` : '')
              : ''),
        );
        for (const r of queued) {
          console.log(
            `  #${r.id} ${r.kind} ${
              r.eventId ?? JSON.stringify(r.intent)
            } added ${relative(r.addedMs, now)}, ${
              relative(r.expiresMs, now, true)
            }${r.inflightTxn ? ` [${r.inflightTxn}]` : ''}`,
          );
        }
        for (const job of commonsOf.get(d)?.jobs ?? []) {
          if (job.refusal) {
            console.log(
              `  Commons refused ${job.txnId} digest=${
                job.digest ?? '-'
              } attempt=${job.attempt ?? '-'} resume=${
                job.resume ?? 'unavailable'
              }`,
            );
          }
        }
      }
    } else if (cmd === 'retry' && arg !== undefined) {
      await adminRequest('federation-outbox/retry', { destination: arg });
      console.log(`retry queued for ${arg}`);
    } else if (cmd === 'resume') {
      const fields = resumeArguments(args);
      await adminRequest('federation-outbox/resume', fields);
      console.log(
        `resume queued for ${fields.destination} ${fields.txnId} attempt ${fields.attempt}`,
      );
    } else if (cmd === 'prune' && arg !== undefined) {
      const n = await adminRequest<number>('federation-outbox/prune', {
        destination: arg,
      });
      console.log(`pruned ${n} row(s) for ${arg}`);
    } else usage();
  });
}

export function resumeArguments(args: string[]) {
  const [cmd, destination, txnId, digest, token] = args;
  const attempt = Number(token);
  if (
    cmd !== 'resume' || args.length !== 5 || !destination || !txnId ||
    !/^[a-f0-9]{64}$/.test(digest) || !/^[1-9][0-9]*$/.test(token) ||
    !Number.isSafeInteger(attempt)
  ) throw new Error('invalid Commons resume coordinates');
  return { destination, txnId, digest, attempt };
}

if (import.meta.main) await command(cliArgs());
