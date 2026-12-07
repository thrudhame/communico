import type { CapturedFile, CapturedStore } from '#engine/store/inspect.ts';
import { keyFor } from '#engine/store/layout.ts';
import {
  auditFailure,
  counterCeiling,
  counters,
  nonnegative,
  scan,
} from '#engine/backup/checks.ts';
import type { Manifest } from '#engine/backup/manifest.ts';
import { receiptMembership } from '#engine/server/receipt-frontier.ts';
import { registerJson } from '#engine/facade/registers.ts';
import { storedRoomLease } from '#engine/store/generation.ts';
import {
  roomProjectionSources,
  roomSource,
  tenantProjectionSources,
  tenantSource,
} from '#engine/store/projection-sources.ts';

const roomWatermarks = Object.values(roomProjectionSources).map(({ prefix }) =>
  prefix
);

export async function auditServer(
  snapshot: CapturedStore,
  server: CapturedFile,
  databases: Manifest['databases'],
) {
  return await snapshot.read(server, async (db) => {
    const heads = await counters(db);
    // presence.remote_received_ms is original receipt evidence, not a restore
    // timestamp. NULL is a local row; zero is an unobserved historical row.
    for await (const row of scan(db, 'presence', 'remote_received_ms')) {
      if (row.remote_received_ms !== null) {
        nonnegative(row.remote_received_ms, 'remote presence receipt');
      }
    }
    for await (const row of scan(db, 'presence_observations', '*')) {
      nonnegative(row.generation, 'presence observation generation');
      nonnegative(row.last_active_ms, 'presence observation activity');
      nonnegative(row.last_sync_ms, 'presence observation sync');
      if (
        !['online', 'offline', 'unavailable'].includes(String(row.presence))
      ) auditFailure('presence observation state');
    }
    for await (const row of scan(db, 'room_upgrades', '*')) {
      const plan = JSON.parse(String(row.plan_json));
      if (
        !Number.isInteger(row.phase) || Number(row.phase) < 0 ||
        Number(row.phase) > 4 ||
        typeof plan.request?.version !== 'string' ||
        !Array.isArray(plan.request?.creators) ||
        (plan.prepared !== null && (
          plan.prepared.roomId !== row.replacement_room ||
          plan.prepared.options?.creator !== row.user_id ||
          plan.prepared.createPdu?.content?.predecessor?.room_id !==
            row.old_room_id
        ))
      ) auditFailure('room upgrade intent identity differs');
    }
    // Native and fallback projections retain the original semantic identity.
    // A null pointer is a pre-semantic local evaluation, never an imported one.
    for await (
      const row of scan(db, 'push_evaluations', '*', 'operation_id IS NOT NULL')
    ) {
      const [fact] = await db.query(
        "SELECT payload_json FROM domain_operations WHERE operation_id=? AND kind='notification'",
        [String(row.operation_id)],
      );
      const value = fact ? JSON.parse(String(fact.payload_json)) : null;
      if (
        !value || value.tenant !== row.tenant || value.user !== row.user ||
        value.event !== row.event || value.room !== row.room ||
        value.ruleRevision !== Number(row.rule_revision) ||
        value.ignoreRevision !== Number(row.ignore_revision)
      ) {
        auditFailure('notification source identity differs');
      }
    }
    // reports.report_id and its original semantic facts are durable identity,
    // not reconstructed page numbers. Unenrolled legacy rows may remain null.
    for await (const row of scan(db, 'reports', '*', 'report_id IS NOT NULL')) {
      const reporter = String(row.reporter);
      const name = reporter.slice(1, reporter.indexOf(':'));
      for (
        const kind of [
          'report',
          ...(row.resolved_ms === null ? [] : ['report-resolution']),
        ]
      ) {
        const facts = await db.query(
          'SELECT source,payload_json FROM domain_operations WHERE kind=? AND semantic_key=?',
          [kind, JSON.stringify([kind, name, String(row.report_id)])],
        );
        const value = kind === 'report'
          ? {
            reportId: row.report_id,
            kind: row.kind,
            reporter: row.reporter,
            roomId: row.room_id,
            eventId: row.event_id,
            userId: row.user_id,
            reason: row.reason,
            score: row.score,
            receivedMs: row.received_ms,
          }
          : {
            reportId: row.report_id,
            resolvedMs: row.resolved_ms,
            resolution: row.resolution,
          };
        if (
          facts.length !== 1 ||
          (kind === 'report-resolution' && facts[0].source !== 'home') ||
          registerJson(String(facts[0].payload_json)) !==
            registerJson(JSON.stringify(value))
        ) auditFailure('report identity or source fact differs');
      }
    }
    for (
      const [counter, table, column] of [
        ['events', 'feed', 'seq'],
        ['events', 'event_index', 'seq'],
        ['events', 'memberships', 'seq'],
        ['events', 'prejoin_memberships', 'seq'],
        ['devices', 'device_changes', 'seq'],
        ['devices', 'device_notices', 'seq'],
        ['notifications', 'notifications', 'seq'],
        ['notifications', 'notification_changes', 'seq'],
        ['presence', 'presence', 'seq'],
        ['receipts', 'receipts', 'seq'],
        ['reliable-edus', 'edu_outbox', 'enqueue_pos'],
      ]
    ) await counterCeiling(db, heads, counter, table, column);
    const registered = new Set<string>();
    const sourceHeads = new Map<string, number>();
    for (const file of databases) {
      if (file.kind === 'rooms') {
        for (const prefix of roomWatermarks) {
          sourceHeads.set(prefix + file.id, file.heads.changes);
        }
      } else if (file.kind === 'tenants') {
        for (
          const suffix of Object.keys(
            tenantProjectionSources,
          ) as (keyof typeof tenantProjectionSources)[]
        ) {
          const name = tenantProjectionSources[suffix];
          sourceHeads.set(
            tenantSource(suffix, file.id!),
            file.heads['source:' + name] ?? 0,
          );
        }
      }
    }
    for (const row of await db.query('SELECT room_id,file_key FROM rooms')) {
      const id = String(row.room_id);
      if (
        !databases.some((f) => f.kind === 'rooms' && f.id === id) ||
        row.file_key !== await keyFor(id)
      ) auditFailure('registered room missing or misrouted');
      registered.add(id);
    }
    for (
      const row of await db.query('SELECT source,position FROM watermarks')
    ) {
      const source = String(row.source),
        position = nonnegative(row.position, 'invalid watermark');
      const head = sourceHeads.get(source);
      heads['watermark:' + source] = position;
      if (head === undefined) {
        // Completed room unlink precedes removal of these orphan watermarks.
        if (
          roomWatermarks.some((prefix) =>
            source.startsWith(prefix) &&
            !registered.has(source.slice(prefix.length))
          )
        ) continue;
        auditFailure('watermark has no captured source');
      }
      if (position > head) auditFailure('watermark ahead of captured source');
    }
    const rooms = new Map(
      snapshot.files.filter((f) => f.kind === 'rooms').map((f) => [f.id, f]),
    );
    for (
      const [table, column] of [
        ['event_index', 'room'],
        ['feed', 'room'],
        ['outbox', 'room'],
        ['memberships', 'room'],
        ['redactions', 'room'],
        ['relations', 'room'],
        ['search', 'room'],
        ['receipt_dag_nodes', 'room'],
        ['receipt_dag_edges', 'room'],
        ['receipt_membership_events', 'room'],
      ]
    ) {
      for (
        const row of await db.query(
          `SELECT DISTINCT ${column} AS room FROM ${table}`,
        )
      ) {
        if (!rooms.has(String(row.room))) {
          auditFailure('projection room has no captured source');
        }
      }
    }
    for (const room of rooms.values()) {
      await snapshot.read(room, async (source) => {
        const [state] = await source.query(
          'SELECT completed_through FROM completion_state',
        );
        const [mark] = await db.query(
          'SELECT position FROM watermarks WHERE source=?',
          [roomSource('room', storedRoomLease(room.id!))],
        );
        if (Number(state.completed_through) > Number(mark?.position ?? 0)) {
          auditFailure('completion progress past publication');
        }
        for await (
          const row of scan(db, 'receipt_dag_nodes', 'event', 'room=?', [
            room.id,
          ])
        ) {
          if (
            !(await source.query('SELECT 1 FROM events WHERE id=?', [
              row.event,
            ])).length
          ) auditFailure('receipt graph event reference');
        }
        for await (
          const row of scan(db, 'receipt_dag_edges', 'event,parent', 'room=?', [
            room.id,
          ])
        ) {
          if (
            !(await source.query(
              'SELECT 1 FROM prev_edges WHERE event=? AND prev=?',
              [row.event, row.parent],
            )).length ||
            !(await db.query(
              'SELECT 1 FROM receipt_dag_nodes WHERE room=? AND event=?',
              [room.id, row.event],
            )).length
          ) auditFailure('receipt graph edge reference');
        }
        for await (
          const row of scan(
            db,
            'receipt_membership_events',
            'event,user,membership',
            'room=?',
            [room.id],
          )
        ) {
          const [held] = await source.query(
            'SELECT pdu FROM events WHERE id=?',
            [row.event],
          );
          const membership = held
            ? receiptMembership(JSON.parse(String(held.pdu)))
            : null;
          if (
            !membership || membership.user !== row.user ||
            membership.membership !== row.membership ||
            !(await db.query(
              'SELECT 1 FROM receipt_dag_nodes WHERE room=? AND event=?',
              [room.id, row.event],
            )).length
          ) auditFailure('receipt graph membership reference');
        }
        // Server projections may lag room truth, but may never name absent
        // source events/change positions.
        for (const table of ['event_index', 'feed', 'outbox']) {
          for await (
            const row of scan(db, table, 'event,pos', 'room=?', [room.id])
          ) {
            const held = await source.query(
              'SELECT event FROM changes WHERE pos=?',
              [row.pos],
            );
            if (held.length !== 1 || held[0].event !== row.event) {
              auditFailure('projection source reference: ' + table);
            }
          }
        }
        for (
          const table of ['memberships', 'redactions', 'relations', 'search']
        ) {
          for await (
            const row of scan(db, table, 'event', 'room=?', [room.id])
          ) {
            if (
              !(await source.query('SELECT id FROM events WHERE id=?', [
                row.event,
              ])).length
            ) auditFailure('projection event reference: ' + table);
          }
        }
        for await (
          const row of scan(db, 'feed', 'event,stay', 'room=?', [room.id])
        ) {
          if (
            !(await source.query(
              'SELECT event FROM positions WHERE event=? AND segment=?',
              [row.event, row.stay],
            )).length
          ) auditFailure('feed position reference');
        }
      });
    }
    let historicalUnheldReceipts = 0;
    for (const tenant of snapshot.files.filter((f) => f.kind === 'tenants')) {
      await snapshot.read(tenant, async (source) => {
        for (
          const table of ['transaction_completions', 'client_completion_cuts']
        ) {
          for await (const target of scan(source, table, '*')) {
            if (table === 'transaction_completions' && target.retired === 1) {
              continue;
            }
            const room = rooms.get(String(target.room_id));
            if (room === undefined) {
              // New exact receipts require the lifecycle's durable witness;
              // legacy historical receipts below retain their old exception.
              auditFailure('orphan pending completion');
            }
            await snapshot.read(room, async (held) => {
              const [identity] = await held.query(
                'SELECT generation FROM completion_state',
              );
              if (identity.generation !== target.room_generation) {
                auditFailure('completion room generation');
              }
              const matching = await held.query(
                table === 'transaction_completions'
                  ? 'SELECT event FROM completion_receipts WHERE event=? AND through=?'
                  : 'SELECT event FROM completion_receipts WHERE through=? LIMIT 1',
                table === 'transaction_completions'
                  ? [target.event_id, target.through]
                  : [target.through],
              );
              if (matching.length === 0) {
                auditFailure('completion target has no exact room receipt');
              }
            });
          }
        }
        for await (
          const intent of scan(
            source,
            'to_device_intents',
            'source_id,destination',
            'projected=1',
          )
        ) {
          const queued = await db.query(
            'SELECT source FROM edu_outbox WHERE source=? AND destination=?',
            [
              'tenant:' + tenant.id + ':to-device:' + intent.source_id,
              intent.destination,
            ],
          );
          if (!queued.length) {
            auditFailure('projected reliable intent has no server obligation');
          }
        }
        for (
          const { room_id } of await source.query(
            'SELECT DISTINCT room_id FROM transactions WHERE completed=1',
          )
        ) {
          const room = rooms.get(String(room_id));
          if (room === undefined) {
            const [{ n }] = await source.query(
              'SELECT COUNT(*) AS n FROM transactions WHERE completed=1 AND room_id=?',
              [room_id],
            );
            historicalUnheldReceipts += Number(n);
          } else {await snapshot.read(room, async (r) => {
              for await (
                const receipt of scan(
                  source,
                  'transactions',
                  'localpart,device_id,generation,endpoint,txn_id,event_id',
                  'completed=1 AND room_id=?',
                  [room_id],
                )
              ) {
                const retired = await source.query(
                  'SELECT 1 FROM transaction_completions WHERE localpart=? AND device_id=? AND generation=? AND endpoint=? AND txn_id=? AND retired=1',
                  [
                    receipt.localpart,
                    receipt.device_id,
                    receipt.generation,
                    receipt.endpoint,
                    receipt.txn_id,
                  ],
                );
                if (retired.length) continue;
                if (
                  !(await r.query('SELECT id FROM events WHERE id=?', [
                    receipt.event_id,
                  ])).length
                ) auditFailure('completed receipt has no held event');
              }
            });}
        }
        for await (
          const receipt of scan(
            source,
            'transactions',
            'room_id,event_id,pending_pdu,completed',
            'completed!=1',
          )
        ) {
          if (receipt.completed !== 0 || receipt.pending_pdu === null) {
            auditFailure('invalid prepared receipt');
          }
          const pdu = JSON.parse(String(receipt.pending_pdu));
          if (
            pdu.event_id !== receipt.event_id ||
            pdu.room_id !== receipt.room_id
          ) auditFailure('prepared receipt PDU mismatch');
        }
      });
    }
    return { heads, historicalUnheldReceipts };
  });
}
