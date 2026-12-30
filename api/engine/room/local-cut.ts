import { canonicalJson } from '#engine/canonical.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { EventRow, RoomRead, RoomTx, Status } from './index.ts';
import { evaluateLocalEvent } from './ingest.ts';
import type { EventStateRef, StateMap } from './state.ts';
import {
  type ActiveStickyEvent,
  STICKY_MAX_SYNC_EVENTS,
  stickyExpiresAt,
} from './sticky.ts';

type LocalEvent = {
  id: string;
  pdu: Pdu;
  stay: number;
  createId: string;
  ordinal: number;
};

/** A committed read overlay. Group and change positions are private to this
 * room cut; none are written into either the archive or the recovery log. */
export async function foldLocalRoom(
  room: RoomRead,
  entries: readonly LocalEvent[],
) {
  const events = new Map<string, EventRow>();
  const pdus = new Map<string, Pdu>();
  const refs = new Map<
    string,
    { before: EventStateRef; after: EventStateRef }
  >();
  const positions = new Map<string, { segment: number; offset: number }>();
  const tail = new Map<number, { offset: number; event: string }[]>();
  const publications: {
    event: string;
    pos: number;
    stay: number;
    group: number;
    ordinal: number;
  }[] = [];
  const changes = new Map<string, number>();
  const groups = new Map<number, StateMap>();
  const frontiers = new Map<number, string[]>();
  const localSticky: ActiveStickyEvent[] = [];

  function bind(base: RoomTx): RoomTx {
    async function groupMap(group: number) {
      return groups.has(group)
        ? new Map(groups.get(group)!)
        : await base.state.groupMap(group);
    }
    async function groupKey(group: number, type: string, key: string) {
      return groups.has(group)
        ? groups.get(group)!.get(type + '\0' + key) ?? null
        : await base.state.groupKey(group, type, key);
    }
    function status(id: string): Status {
      return {
        standing: 'accepted',
        grounding: 'grounded',
        origin: null,
        received_ts: events.get(id)!.origin_ts,
      };
    }
    function at(stay: number, pos: number) {
      return publications.findLast((row) =>
        row.stay === stay && row.pos <= pos
      );
    }
    return {
      ...base,
      events: {
        ...base.events,
        get: async function get(id) {
          return events.get(id) ?? await base.events.get(id);
        },
        stored: async function stored(id) {
          return events.get(id)?.pdu ?? await base.events.stored(id);
        },
        prevsOf: async function prevsOf(id) {
          return pdus.get(id)?.prev_events ?? await base.events.prevsOf(id);
        },
        authsOf: async function authsOf(id) {
          return pdus.get(id)?.auth_events ?? await base.events.authsOf(id);
        },
        getStatus: async function getStatus(id) {
          return events.has(id) ? status(id) : await base.events.getStatus(id);
        },
        async list(ids) {
          const rows = await base.events.list(
            ids.filter((id) => !events.has(id)),
          );
          for (const id of ids) {
            if (events.has(id)) rows.set(id, events.get(id)!);
          }
          return rows;
        },
        async statuses(ids) {
          const rows = await base.events.statuses(
            ids.filter((id) => !events.has(id)),
          );
          for (const id of ids) if (events.has(id)) rows.set(id, status(id));
          return rows;
        },
        async hasAnnotation(target, type, sender, key) {
          for (const pdu of pdus.values()) {
            if (pdu.type !== type || pdu.sender !== sender) continue;
            const rel = pdu.content['m.relates_to'] as {
              rel_type?: unknown;
              event_id?: unknown;
              key?: unknown;
            } | null;
            if (
              rel?.rel_type === 'm.annotation' && rel.event_id === target &&
              rel.key === key
            ) return true;
          }
          return await base.events.hasAnnotation(target, type, sender, key);
        },
      },
      state: {
        ...base.state,
        groupMap,
        groupKey,
        async groupKeys(keys) {
          const held = await base.state.groupKeys(
            keys.filter(([group]) => !groups.has(group)),
          );
          let index = 0;
          return keys.map(([group, type, key]) =>
            groups.has(group)
              ? groups.get(group)!.get(type + '\0' + key) ?? null
              : held[index++]
          );
        },
        async eventStateRefs(ids) {
          const held = await base.state.eventStateRefs(
            ids.filter((id) => !refs.has(id)),
          );
          for (const id of ids) if (refs.has(id)) held.set(id, refs.get(id)!);
          return held;
        },
        async eventStateBefore(id) {
          return refs.get(id)?.before ?? await base.state.eventStateBefore(id);
        },
        async eventStateAfter(id) {
          return refs.get(id)?.after ?? await base.state.eventStateAfter(id);
        },
        async eventReadState(id) {
          return refs.get(id) ?? await base.state.eventReadState(id);
        },
        async publishedAt(stay, pos) {
          return at(stay, pos)?.group ??
            await base.state.publishedAt(stay, pos);
        },
        async publishedAtMany(points) {
          const archived = await base.state.publishedAtMany(points);
          return points.map(([stay, pos], i) =>
            at(stay, pos)?.group ?? archived[i]
          );
        },
        async publishedGroupsAfter(id, cut) {
          const own = publications.find((row) => row.event === id);
          return own === undefined
            ? await base.state.publishedGroupsAfter(id, cut)
            : publications.filter((row) =>
              row.pos >= own.pos &&
              (cut === undefined || row.pos <= cut.changePos)
            ).map((row) => row.group);
        },
        async publishedGroupsAfterMany(ids) {
          const held = await base.state.publishedGroupsAfterMany(
            ids.filter((id) => !events.has(id)),
          );
          for (const id of ids) {
            if (events.has(id)) {
              held.set(id, await this.publishedGroupsAfter(id));
            }
          }
          return held;
        },
        async current(stay) {
          return at(stay, Infinity)?.group ?? await base.state.current(stay);
        },
      },
      extremities: {
        ...base.extremities,
        async frontier(stay) {
          return [
            ...(frontiers.get(stay) ?? await base.extremities.frontier(stay)),
          ];
        },
        async parents(stay) {
          const frontier = frontiers.get(stay);
          if (frontier === undefined) {
            return await base.extremities.parents(stay);
          }
          const rows = await Promise.all(frontier.map((id) => thisEvent(id)));
          return rows.sort((a, b) =>
            b.depth - a.depth || (a.id < b.id ? -1 : 1)
          ).slice(0, 10).map((row) => row.id).sort();
          async function thisEvent(id: string) {
            const row = events.get(id) ?? await base.events.get(id);
            if (row === null) throw new Error('local frontier event missing');
            return row;
          }
        },
      },
      changes: {
        ...base.changes,
        async posOf(id) {
          return changes.get(id) ?? await base.changes.posOf(id);
        },
      },
      segments: {
        ...base.segments,
        async positionOf(id) {
          return positions.get(id) ?? await base.segments.positionOf(id);
        },
        walkStart: function walkStart() {
          return base.segments.walkStart(tail);
        },
        step: function step(cursor, dir) {
          return base.segments.step(cursor, dir, tail);
        },
        page: function page(cursor, dir, size) {
          return base.segments.page(cursor, dir, size, tail);
        },
      },
      sticky: {
        ...base.sticky,
        head: async function head() {
          return localSticky.at(-1)?.seq ?? await base.sticky.head();
        },
        async list(input) {
          const limit = Math.max(
            0,
            Math.min(
              Math.trunc(input.limit ?? STICKY_MAX_SYNC_EVENTS),
              STICKY_MAX_SYNC_EVENTS,
            ),
          );
          if (limit === 0) return [];
          const afterSeq = input.afterSeq ?? 0;
          const archived = await base.sticky.list({
            now: input.now,
            afterSeq,
            limit,
          });
          if (archived.length >= limit || localSticky.length === 0) {
            return archived;
          }
          const added = localSticky.filter((row) =>
            row.expiresAt > input.now && row.seq > afterSeq
          );
          return [...archived, ...added].slice(0, limit);
        },
      },
    };
  }

  await room.tx(async function fold(base) {
    const basePos = await base.changes.head();
    let nextStickySeq = await base.sticky.head();
    const offsets = new Map<number, number>();
    const tx = bind(base);
    for (const { id, pdu, stay, createId, ordinal } of entries) {
      const admission = await evaluateLocalEvent(tx, room.id, pdu, {
        serverName: pdu.origin!,
      });
      if (
        admission.eventId !== id || admission.stay !== stay ||
        admission.createId !== createId || admission.standing !== 'accepted' ||
        pdu.state_key !== undefined
      ) {
        throw new Error('retained local event differs from room admission');
      }
      const frontier = await admission.frontier(tx);
      const group = -(groups.size + 1);
      groups.set(group, admission.before);
      const ref = { group, provenance: 'dag' as const };
      refs.set(id, { before: ref, after: ref });
      events.set(id, {
        id,
        pdu: canonicalJson(pdu),
        type: pdu.type,
        state_key: null,
        sender: pdu.sender,
        depth: pdu.depth,
        origin_ts: pdu.origin_server_ts,
      });
      pdus.set(id, pdu);
      const publication = await admission.resolvePublication(tx, frontier);
      const published = publication.group ?? -(groups.size + 1);
      if (publication.map !== undefined) groups.set(published, publication.map);
      const pos = basePos + ordinal;
      frontiers.set(stay, frontier);
      changes.set(id, pos);
      publications.push({ event: id, pos, stay, group: published, ordinal });
      const offset = (offsets.get(stay) ??
        (await base.segments.positionsPage(
          stay,
          Number.MAX_SAFE_INTEGER,
          'b',
          1,
        ))[0]?.offset ?? -1) + 1;
      offsets.set(stay, offset);
      positions.set(id, { segment: stay, offset });
      if (!tail.has(stay)) tail.set(stay, []);
      tail.get(stay)!.push({ offset, event: id });
      const expiresAt = stickyExpiresAt(pdu, pdu.origin_server_ts);
      if (expiresAt !== null) {
        localSticky.push({ seq: ++nextStickySeq, eventId: id, expiresAt });
      }
    }
  });
  return {
    publications,
    room: {
      ...room,
      tx<T>(fn: (tx: RoomTx) => Promise<T>) {
        return room.tx((tx) => fn(bind(tx)));
      },
    },
  };
}
