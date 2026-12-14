import { assertEquals } from '@std/assert';
import { inboxReleaseReader } from '#engine/facade/roaming.ts';
import {
  inboxReuseKey,
  retainInboxPage,
} from '#engine/tenant/roaming-inbox.ts';
import type { LinkRecord } from '#engine/facade/protocol.ts';

Deno.test('inbox release reader requires the exact device and invocation at the applied cut', async () => {
  let received = 5, applied = 4;
  const record = (
    sequence: number,
    id: string,
    device: string,
    epoch: number,
  ) =>
    ({
      sequence,
      payload: { body: { fact: { kind: 'release', id, device, epoch } } },
    }) as LinkRecord;
  const records = [
    record(4, 'id', 'device', 1),
    record(5, 'id', 'other', 2),
    record(6, 'other', 'device', 3),
    record(7, 'id', 'device', 4),
  ];
  const read = inboxReleaseReader(
    {
      heads: (_peer, _direction, stream) =>
        Promise.resolve({
          ...stream,
          received: { sequence: received, hash: '' },
          applied: { sequence: applied, hash: '' },
        }),
      page: (_peer, _direction, _stream, after) =>
        Promise.resolve({
          records: records.filter((r) =>
            r.sequence > after && r.sequence <= received
          ),
          head: { sequence: received, hash: '' },
        }),
    },
    'peer',
    { source: 'peer', incarnation: 'incarnation', stream: 'inbox' },
    4,
    'id',
    'device',
  );
  assertEquals(await read(), { epoch: null, received: false, applied: 4 });
  received = 7;
  applied = 6;
  assertEquals(await read(), { epoch: null, received: true, applied: 6 });
  applied = 7;
  assertEquals(await read(), { epoch: 4, received: true, applied: 7 });
});

Deno.test('connected inbox page retains the unseen suffix and deduplicates replayed targets', () => {
  assertEquals(retainInboxPage(['missing', 'replay'], ['replay', 'new']), [
    'missing',
    'replay',
    'new',
  ]);
});

Deno.test('only the same complete token basis, ownership epoch and page reuse a receipt', () => {
  const basis = { kind: 'sliding' as const, connection: 'one', token: 'basis' };
  const original = inboxReuseKey(basis, 2, ['a', 'b'], ['a']);
  assertEquals(inboxReuseKey({ ...basis }, 2, ['a', 'b'], ['a']), original);
  for (
    const distinct of [
      inboxReuseKey({ ...basis, connection: 'two' }, 2, ['a', 'b'], ['a']),
      inboxReuseKey({ ...basis, token: 'other' }, 2, ['a', 'b'], ['a']),
      inboxReuseKey(basis, null, ['a', 'b'], ['a']),
      inboxReuseKey(basis, 2, ['b', 'a'], ['a']),
      inboxReuseKey(basis, 2, ['a', 'b'], ['a', 'b']),
    ]
  ) assertEquals(distinct === original, false);
});
