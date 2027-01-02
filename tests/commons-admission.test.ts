import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from '@std/assert';
import {
  authenticateTransaction,
  replayResult,
  stageAdmission,
  type StoredAdmission,
} from '#engine/commons/admission.ts';
import { CommonsError } from '#engine/commons/errors.ts';
import { createSignedJob, jobRequest } from '#engine/commons/job.ts';
import { verifyRequestEvidence } from '#engine/federation/request-evidence-verify.ts';
import { evidenceBytes } from '#engine/federation/evidence-base64.ts';
import { eventIdFor } from '#engine/eventid.ts';
import { signFederationRequest } from '#engine/federation/request-signature.ts';
import type { Pdu } from '#engine/pdu.ts';
import { b64encodeStd, signJson } from '#engine/signing-primitives.js';
import {
  COMMONS_NOW,
  COMMONS_ROOM,
  commonsDocument,
  commonsFixture,
  commonsRequest,
  commonsSigner,
} from './fixtures/commons.ts';
import { makeRemoteServer, remoteEvent, wireOf } from './fixtures/remote.ts';

async function failureStatus(
  run: () => Promise<unknown>,
  status: number,
): Promise<void> {
  const error = await assertRejects(run, CommonsError);
  assertEquals(error.status, status);
}

Deno.test('Commons admits a real signed event and durable encrypted device work as staged, not applied', async () => {
  const fixture = await commonsFixture();
  const edus = [
    {
      edu_type: 'm.direct_to_device',
      content: {
        sender: '@alice:a.test',
        type: 'm.room.encrypted',
        message_id: 'olm-key-1',
        messages: { '@bob:b.test': { DEVICE: { ciphertext: 'opaque-olm' } } },
      },
    },
    {
      edu_type: 'm.device_list_update',
      content: {
        user_id: '@alice:a.test',
        device_id: 'A',
        stream_id: 1,
        prev_id: [],
      },
    },
    {
      edu_type: 'm.signing_key_update',
      content: { user_id: '@alice:a.test', master_key: { keys: {} } },
    },
    {
      edu_type: 'm.receipt',
      content: {
        [COMMONS_ROOM]: {
          'm.read': {
            '@alice:a.test': { event_ids: ['$x'], data: { ts: COMMONS_NOW } },
          },
        },
      },
    },
    { edu_type: 'm.typing', content: { room_id: COMMONS_ROOM, typing: true } },
    { edu_type: 'm.presence', content: { push: [] } },
  ];
  const input = await commonsRequest(fixture, { edus });
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  const staged = await stageAdmission(auth);
  assertEquals(staged.kind, 'commons-staged-admission');
  assertEquals(staged.version, 1);
  assertEquals(staged.revision, 7);
  assertEquals(staged.events[0].scopeRevision, 3);
  assertEquals(staged.verifiedEventIds, [fixture.pdu.event_id]);
  assertEquals(staged.result, {
    status: 200,
    body: { pdus: { [fixture.pdu.event_id!]: {} } },
  });
  assertEquals(
    staged.edus,
    edus.slice(0, 4).map((edu, index) => ({ index, ...edu })),
  );
  assertEquals(staged.events[0].verified!.pdu.event_id, fixture.pdu.event_id);
  assertEquals(staged.events[0].verified!.hashRedacted, false);
  assertEquals(staged.events[0].verified!.oversized, false);
  assertEquals(
    new TextDecoder().decode(evidenceBytes(staged.evidence.request.body)),
    input.job.body,
  );
  const retained = await verifyRequestEvidence(staged.evidence, 'b.test');
  assertEquals(retained.request, input.request);
  assertEquals(staged.evidence.acquisition!.doc, fixture.doc);
  assertEquals(staged.evidence.admitted, COMMONS_NOW);
  assertEquals(
    'rooms' in staged,
    false,
    'this is not an F1 applied-room record',
  );
});

Deno.test('Commons rejects request tampering, wrong routing, origin mismatch and invalid authorization', async () => {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        body: new TextEncoder().encode(
          input.job.body.replace('opaque', 'changed'),
        ),
      }),
    401,
  );
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        uri: input.request.uri + '?unsigned=true',
      }),
    401,
  );
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        method: 'POST',
      }),
    400,
  );
  await failureStatus(
    () => authenticateTransaction(fixture.context, 'different', input.request),
    400,
  );
  await failureStatus(
    () =>
      authenticateTransaction(
        { ...fixture.context, destination: 'c.test' },
        input.txnId,
        input.request,
      ),
    401,
  );
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        authorization: null,
      }),
    401,
  );
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        authorization: input.job.authorization.replace(
          'origin="a.test"',
          'origin="c.test"',
        ),
      }),
    401,
  );
  // Sign the mismatched envelope directly: the factory itself already refuses it.
  const body = new TextEncoder().encode(
    input.job.body.replace('"origin":"a.test"', '"origin":"c.test"'),
  );
  const authorization = await signFederationRequest(fixture.signer, {
    method: 'PUT',
    destination: 'b.test',
    uri: input.job.uri,
    body,
  });
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        body,
        authorization,
      }),
    403,
  );
  const emptyAuthorization = await signFederationRequest(fixture.signer, {
    method: 'PUT',
    destination: 'b.test',
    uri: input.job.uri,
    body: null,
  });
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        body: new Uint8Array(),
        authorization: emptyAuthorization,
      }),
    400,
  );
});

Deno.test('Commons public documents cannot replace the Home-published trust anchor', async () => {
  const fixture = await commonsFixture();
  const rogue = await makeRemoteServer('a.test');
  const rogueDoc = await commonsDocument(rogue);
  const txnId = 'rogue';
  const job = await createSignedJob(commonsSigner(rogue), {
    destination: 'b.test',
    txnId,
    body: JSON.stringify({
      origin: 'a.test',
      origin_server_ts: COMMONS_NOW,
      pdus: [],
      edus: [],
      server_keys: rogueDoc,
    }),
  });
  await failureStatus(
    () => authenticateTransaction(fixture.context, txnId, jobRequest(job)),
    401,
  );
  await failureStatus(
    () =>
      authenticateTransaction(
        { ...fixture.context, peers: [] },
        txnId,
        jobRequest(job),
      ),
    401,
  );
});

Deno.test('Commons missing, expired, future or overextended trusted key snapshots are retryable', async () => {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  const peer = fixture.context.peers[0];
  for (
    const replacement of [
      { ...peer, doc: null },
      { ...peer, until: COMMONS_NOW - 1 },
      { ...peer, fetched: COMMONS_NOW + 1 },
      { ...peer, fetched: COMMONS_NOW - 8 * 86400_000 },
      { ...peer, until: fixture.doc.valid_until_ts + 1 },
      { ...peer, doc: { ...fixture.doc, signatures: {} } },
    ]
  ) {
    await failureStatus(() =>
      authenticateTransaction(
        {
          ...fixture.context,
          peers: [replacement],
        },
        input.txnId,
        input.request,
      ), 503);
  }
  const unknownKey = input.job.authorization.replace(
    fixture.remote.keyId,
    'ed25519:missing',
  );
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        authorization: unknownKey,
      }),
    503,
  );
  // Candidates are independent: unavailable optional evidence cannot suppress a
  // later valid signature, for either the request or the required event signer.
  const auth = await authenticateTransaction(fixture.context, input.txnId, {
    ...input.request,
    authorization: unknownKey + ', ' + input.job.authorization,
  });
  assertEquals(auth.identity.origin, 'a.test');
});

Deno.test('Commons fresh admission requires explicit current room scope and known version', async () => {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  const scope = fixture.context.rooms[0];
  for (
    const rooms of [
      [],
      [{ ...scope, until: COMMONS_NOW - 1 }],
      [{ ...scope, from: COMMONS_NOW + 1 }],
      [{ ...scope, roomVersion: 'unknown' }],
      [{ ...scope, revision: -1 }],
    ]
  ) {
    const auth = await authenticateTransaction(
      { ...fixture.context, rooms },
      input.txnId,
      input.request,
    );
    await failureStatus(() => stageAdmission(auth), 503);
  }
  const auth = await authenticateTransaction(
    {
      ...fixture.context,
      rooms: [{ ...scope, allowedOrigins: [] }],
    },
    input.txnId,
    input.request,
  );
  const staged = await stageAdmission(auth);
  assert(staged.result.body.pdus[fixture.pdu.event_id!].error);
  assertEquals(staged.verifiedEventIds, []);
});

Deno.test('Commons per-event verification handles mixed valid, invalid-signature and malformed known-ID PDUs', async () => {
  const fixture = await commonsFixture();
  const second = await remoteEvent(COMMONS_ROOM, fixture.remote, '11', {
    type: 'm.room.encrypted',
    sender: '@alice:a.test',
    origin_server_ts: COMMONS_NOW - 1000,
    content: { ciphertext: 'second' },
    prev_events: ['$parent'],
  });
  second.signatures['a.test'][fixture.remote.keyId] = b64encodeStd(
    new Uint8Array(64),
  );
  const malformed = structuredClone(fixture.pdu);
  malformed.depth = -1;
  delete malformed.event_id;
  const malformedId = await eventIdFor(
    malformed as unknown as Record<string, unknown>,
    '11',
  );
  const input = await commonsRequest(fixture, {
    pdus: [fixture.pdu, second, malformed],
  });
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  const staged = await stageAdmission(auth);
  assertEquals(staged.result.body.pdus[fixture.pdu.event_id!], {});
  assert(staged.result.body.pdus[second.event_id!].error);
  assert(staged.result.body.pdus[malformedId].error);
  assertEquals(staged.verifiedEventIds, [fixture.pdu.event_id]);
  assertEquals(staged.events.map((event) => event.verified !== null), [
    true,
    false,
    false,
  ]);
});

Deno.test('Commons preserves original signed evidence while normal receipt verification redacts content and removes unsigned', async () => {
  const fixture = await commonsFixture();
  const pdu = structuredClone(fixture.pdu);
  pdu.content.ciphertext = 'modified without a new signed hash';
  pdu.unsigned = { must_not_publish: true };
  const txnId = 'redaction';
  const job = await createSignedJob(fixture.signer, {
    destination: 'b.test',
    txnId,
    body: JSON.stringify({
      origin: 'a.test',
      origin_server_ts: COMMONS_NOW,
      pdus: [{ ...wireOf(pdu), unsigned: pdu.unsigned }],
      edus: [],
    }),
  });
  const auth = await authenticateTransaction(
    fixture.context,
    txnId,
    jobRequest(job),
  );
  const staged = await stageAdmission(auth);
  assertEquals(staged.events[0].eventId, fixture.pdu.event_id);
  assertEquals(staged.events[0].verified!.hashRedacted, true);
  assertEquals(staged.events[0].verified!.pdu.content, {});
  assertEquals(staged.events[0].verified!.pdu.unsigned, undefined);
  const original = JSON.parse(
    new TextDecoder().decode(evidenceBytes(staged.evidence.request.body)),
  );
  assertEquals(original.pdus[0].content, pdu.content);
  assertEquals(original.pdus[0].unsigned, pdu.unsigned);
});

Deno.test('Commons unavailable event keys retry the transaction instead of issuing an optimistic success', async () => {
  const fixture = await commonsFixture();
  const forwarder = await makeRemoteServer('forwarded.test');
  const pdu = await remoteEvent(COMMONS_ROOM, forwarder, '11', {
    type: 'm.room.encrypted',
    sender: '@other:forwarded.test',
    origin_server_ts: COMMONS_NOW,
    prev_events: ['$parent'],
  });
  const input = await commonsRequest(fixture, { pdus: [fixture.pdu, pdu] });
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  await failureStatus(() => stageAdmission(auth), 503);
  const doc = await commonsDocument(forwarder);
  const refreshed = await authenticateTransaction(
    {
      ...fixture.context,
      peers: [...fixture.context.peers, {
        server: forwarder.name,
        fetched: COMMONS_NOW,
        until: doc.valid_until_ts,
        doc,
      }],
    },
    input.txnId,
    input.request,
  );
  assertEquals((await stageAdmission(refreshed)).verifiedEventIds.length, 2);
});

Deno.test('Commons matching freshly signed timestamp retry returns the saved result without room reprocessing', async () => {
  const fixture = await commonsFixture();
  const first = await commonsRequest(fixture);
  const authenticated = await authenticateTransaction(
    fixture.context,
    first.txnId,
    first.request,
  );
  assertEquals(replayResult(authenticated, null), null);
  const staged = await stageAdmission(authenticated);
  const held: StoredAdmission = {
    identity: staged.identity,
    result: staged.result,
  };
  const retry = await commonsRequest(fixture, { timestamp: COMMONS_NOW + 10 });
  const retried = await authenticateTransaction(
    {
      ...fixture.context,
      rooms: [],
    },
    retry.txnId,
    retry.request,
  );
  assertNotEquals(authenticated.inputHash, retried.inputHash);
  assertEquals(authenticated.identity.replayHash, retried.identity.replayHash);
  assertEquals(replayResult(retried, held), staged.result);
  // The saved original signature and acquisition cut are not replaced.
  assertNotEquals(
    retried.evidence.request.authorization,
    staged.evidence.request.authorization,
  );
  assertEquals(staged.evidence.request.authorization, first.job.authorization);
  await failureStatus(() => stageAdmission(retried), 503);
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, retry.txnId, {
        ...retry.request,
        authorization: 'invalid',
      }),
    401,
  );
});

Deno.test('Commons conflicting transaction reuse cannot return the saved verdict', async () => {
  const fixture = await commonsFixture();
  const first = await commonsRequest(fixture);
  const staged = await stageAdmission(
    await authenticateTransaction(fixture.context, first.txnId, first.request),
  );
  const changed = await commonsRequest(fixture, {
    edus: [{
      edu_type: 'm.direct_to_device',
      content: { message_id: 'changed' },
    }],
  });
  const auth = await authenticateTransaction(
    fixture.context,
    changed.txnId,
    changed.request,
  );
  const error = assertThrows(() =>
    replayResult(auth, {
      identity: staged.identity,
      result: staged.result,
    }), CommonsError);
  assertEquals(error.status, 400);
});

Deno.test('Commons enforces byte, PDU and EDU bounds before producing a staged obligation', async () => {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  await failureStatus(() =>
    authenticateTransaction(
      {
        ...fixture.context,
        maxBytes: input.request.body.length - 1,
      },
      input.txnId,
      input.request,
    ), 413);
  // The job factory shares the same transaction envelope item limits.
  await assertRejects(() =>
    commonsRequest(fixture, {
      pdus: Array.from({ length: 51 }, () => fixture.pdu),
    }), CommonsError);
  await assertRejects(() =>
    commonsRequest(fixture, {
      edus: Array.from(
        { length: 101 },
        () => ({ edu_type: 'm.test', content: {} }),
      ),
    }), CommonsError);
  // Public ingress must enforce the limits independently of the Home factory.
  const body = new TextEncoder().encode(JSON.stringify({
    origin: 'a.test',
    origin_server_ts: COMMONS_NOW,
    pdus: Array.from({ length: 51 }, () => wireOf(fixture.pdu)),
    edus: [],
  }));
  const authorization = await signFederationRequest(fixture.signer, {
    method: 'PUT',
    uri: input.job.uri,
    destination: 'b.test',
    body,
  });
  await failureStatus(
    () =>
      authenticateTransaction(fixture.context, input.txnId, {
        ...input.request,
        body,
        authorization,
      }),
    400,
  );
});

Deno.test('Commons room-version receipt supports v12 derived create-room identity', async () => {
  const fixture = await commonsFixture();
  const pdu = await remoteEvent('', fixture.remote, '12', {
    type: 'm.room.create',
    sender: '@alice:a.test',
    state_key: '',
    omitRoomId: true,
    origin_server_ts: COMMONS_NOW,
    content: { room_version: '12' },
    prev_events: [],
    auth_events: [],
  });
  const roomId = '!' + pdu.event_id!.slice(1);
  const input = await commonsRequest(fixture, { pdus: [pdu] });
  const auth = await authenticateTransaction(
    {
      ...fixture.context,
      rooms: [{ ...fixture.context.rooms[0], roomId, roomVersion: '12' }],
    },
    input.txnId,
    input.request,
  );
  const staged = await stageAdmission(auth);
  assertEquals(staged.events[0].roomId, roomId);
  assertEquals(staged.verifiedEventIds, [pdu.event_id]);
});

Deno.test('Commons snapshot source changes cannot alter an already authenticated admission', async () => {
  const fixture = await commonsFixture();
  const input = await commonsRequest(fixture);
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  auth.evidence.request.body = '';
  auth.identity.origin = 'changed.test';
  fixture.doc.signatures = {};
  fixture.context.rooms[0].until = 0;
  input.request.body.fill(0);
  const staged = await stageAdmission(auth);
  assertEquals(staged.verifiedEventIds, [fixture.pdu.event_id]);
  assertEquals(staged.identity.origin, 'a.test');
  await verifyRequestEvidence(staged.evidence, 'b.test');
  staged.evidence.request.body = '';
  assertEquals(
    (await stageAdmission(auth)).evidence.request.body,
    auth.evidence.request.body,
  );
});

Deno.test('Commons event verification accepts an available valid signature after an unavailable optional key', async () => {
  const fixture = await commonsFixture();
  const pdu: Pdu = structuredClone(fixture.pdu);
  pdu.signatures['a.test'] = {
    'ed25519:unknown': b64encodeStd(new Uint8Array(64)),
    ...pdu.signatures['a.test'],
  };
  const input = await commonsRequest(fixture, { pdus: [pdu] });
  const auth = await authenticateTransaction(
    fixture.context,
    input.txnId,
    input.request,
  );
  assertEquals((await stageAdmission(auth)).verifiedEventIds, [
    fixture.pdu.event_id,
  ]);
});

Deno.test('Commons rejects an expired signed document even when a Home publication extends its local horizon', async () => {
  const fixture = await commonsFixture();
  fixture.doc.valid_until_ts = COMMONS_NOW - 1;
  await signJson(
    fixture.doc,
    'a.test',
    fixture.remote.keyId,
    fixture.remote.kp.privateKey,
  );
  const input = await commonsRequest(fixture);
  await failureStatus(
    () => authenticateTransaction(fixture.context, input.txnId, input.request),
    503,
  );
});
