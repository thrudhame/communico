import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from '@std/assert';
import { canonicalJson } from '#engine/canonical-json.ts';
import { eventKeyResolver } from '#engine/federation/event-key-resolver.ts';
import {
  evidenceBase64,
  evidenceBytes,
} from '#engine/federation/evidence-base64.ts';
import { validatedKeyDocument } from '#engine/federation/key-document.ts';
import {
  requestCanonical,
  signFederationRequest,
} from '#engine/federation/request-signature.ts';
import { parseXMatrixHeaders } from '#engine/federation/xmatrix.ts';
import { verifyRequestEvidence } from '#engine/federation/request-evidence-verify.ts';
import {
  createSignedJob,
  jobRequest,
  sha256,
  signedJobDigest,
  transactionTarget,
  validateSignedJob,
} from '#engine/commons/job.ts';
import { matrixResult } from '#engine/commons/result.ts';
import { snapshotVerifyKey } from '#engine/commons/keys.ts';
import { authenticateTransaction } from '#engine/commons/admission.ts';
import { CommonsError } from '#engine/commons/errors.ts';
import { verify } from '#engine/room/verify.ts';
import {
  b32encode,
  b64encodeStd,
  exportPublicKeyRaw,
  signJson,
} from '#engine/signing-primitives.js';
import {
  COMMONS_NOW,
  COMMONS_ROOM,
  commonsDocument,
  commonsFixture,
  commonsRequest,
  commonsSigner,
} from './fixtures/commons.ts';
import { makeRemoteServer } from './fixtures/remote.ts';

Deno.test('Commons portable canonical encoder preserves sorting and number refusal', () => {
  assertEquals(
    canonicalJson({ z: 1, a: { b: 2, a: [3, null] } }),
    '{"a":{"a":[3,null],"b":2},"z":1}',
  );
  for (const number of [1.2, NaN, Infinity, -0, 2 ** 53, -(2 ** 53)]) {
    assertThrows(() => canonicalJson({ number }));
  }
});

Deno.test('Commons shared signer preserves direct canonical bytes, empty-body semantics and cancellation', async () => {
  const fixture = await commonsFixture();
  const sent: string[] = [];
  const signer = {
    ...fixture.signer,
    sign(canonical: string) {
      sent.push(canonical);
      return fixture.signer.sign(canonical);
    },
  };
  const body = new TextEncoder().encode('{ "b":2, "a":1 }');
  const uri = '/_matrix/federation/v1/send/x%2Fy?exact=%2f';
  const authorization = await signFederationRequest(signer, {
    method: 'PUT',
    destination: 'b.test',
    uri,
    body,
  });
  assertEquals(sent, [canonicalJson({
    method: 'PUT',
    uri,
    origin: 'a.test',
    destination: 'b.test',
    content: { b: 2, a: 1 },
  })]);
  const [header] = parseXMatrixHeaders([authorization]);
  assertEquals(header.destination, 'b.test');
  assertEquals(
    requestCanonical(
      'b.test',
      { method: 'PUT', uri, body, authorization },
      'a.test',
    ),
    sent[0],
  );
  const signature = Uint8Array.from(
    atob(header.signature),
    (char) => char.charCodeAt(0),
  );
  assert(
    await crypto.subtle.verify(
      'Ed25519',
      fixture.remote.kp.publicKey,
      signature,
      new TextEncoder().encode(sent[0]),
    ),
  );
  await signFederationRequest(signer, {
    method: 'GET',
    uri: '/key?x=1',
    destination: 'b.test',
    body: null,
  });
  assertEquals(JSON.parse(sent[1]).content, undefined);
  await assertRejects(() =>
    signFederationRequest(signer, {
      method: 'PUT',
      uri,
      destination: 'b.test',
      body: new Uint8Array(),
    }), SyntaxError);
  const controller = new AbortController();
  const reason = new Error('cancelled signing');
  let finish!: (value: string) => void;
  const waiting = signFederationRequest(
    {
      ...signer,
      sign() {
        return new Promise((resolve) => finish = resolve);
      },
    },
    { method: 'PUT', uri, destination: 'b.test', body },
    controller.signal,
  );
  controller.abort(reason);
  assertStrictEquals(await assertRejects(() => waiting), reason);
  finish('late');
});

Deno.test('Commons body evidence is lossless and strict for large binary bodies', () => {
  const bytes = Uint8Array.from(
    { length: 1024 * 1024 + 1 },
    (_, index) => index % 256,
  );
  const encoded = evidenceBase64(bytes);
  assertEquals(evidenceBytes(encoded), bytes);
  assertEquals(evidenceBase64(new Uint8Array()), '');
  for (const invalid of ['Zg', 'Zh==', 'Zg===', 'Zg==\n', 'Zg== ', '_w==']) {
    assertThrows(() => evidenceBytes(invalid));
  }
});

Deno.test('Commons digest uses ordinary SHA-256', async () => {
  assertEquals(
    await sha256('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

Deno.test('Commons key-document extraction keeps signed padding and extensions and rejects forged identity', async () => {
  const fixture = await commonsFixture();
  const doc = {
    ...fixture.doc,
    extension: { preserve: true },
  };
  doc.verify_keys[fixture.remote.keyId].key += '=';
  await signJson(
    doc,
    'a.test',
    fixture.remote.keyId,
    fixture.remote.kp.privateKey,
  );
  assertStrictEquals(await validatedKeyDocument('a.test', doc), doc);
  await assertRejects(() => validatedKeyDocument('other.test', doc));
  await assertRejects(() =>
    validatedKeyDocument('a.test', { ...doc, signatures: {} })
  );
});

Deno.test('Commons jobs retain exact sender target, body and authorization without keys or URLs', async () => {
  const fixture = await commonsFixture();
  const { job, txnId } = await commonsRequest(fixture);
  assertEquals(job.uri, '/_matrix/federation/v1/send/commons%20txn%2F%25%3F');
  assertEquals(transactionTarget(txnId), job.uri);
  assertThrows(() => transactionTarget(''), CommonsError);
  assertEquals(Object.keys(job).sort(), [
    'authorization',
    'body',
    'destination',
    'kind',
    'method',
    'origin',
    'txnId',
    'uri',
    'version',
  ]);
  const exact = { ...job, body: ' \n' + job.body + '\n' };
  const signed = await createSignedJob(fixture.signer, exact);
  assertEquals(signed.body, exact.body);
  assertEquals(
    await signedJobDigest(job),
    await signedJobDigest(structuredClone(job)),
  );
  assertNotEquals(await signedJobDigest(job), await signedJobDigest(signed));
  assertEquals(
    validateSignedJob({
      ...job,
      url: 'https://untrusted.test',
      privateKey: 'no',
    }, 'a.test'),
    job,
  );
  assertThrows(() =>
    validateSignedJob({ ...job, uri: 'https://a.test/' }, 'a.test')
  );
  assertThrows(() => validateSignedJob(job, 'other.test'));
  assertThrows(() => validateSignedJob({ ...job, body: '{}' }, 'a.test'));
  const auth = await authenticateTransaction(
    fixture.context,
    txnId,
    jobRequest(signed),
  );
  assertEquals(
    (await verifyRequestEvidence(auth.evidence, 'b.test')).request.body,
    new TextEncoder().encode(exact.body),
  );
});

Deno.test('Commons Matrix result validation never treats a private custody receipt as a remote success', () => {
  assertEquals(matrixResult(200, { pdus: { '$event': {} } }), {
    status: 200,
    body: { pdus: { '$event': {} } },
  });
  for (
    const [status, body] of [
      [202, { pdus: {} }],
      [200, { kind: 'commons-handoff', version: 1, digest: 'x' }],
      [200, {}],
      [200, { pdus: { '$event': { error: 3 } } }],
    ] as const
  ) assertThrows(() => matrixResult(status, body));
});

Deno.test('Commons event-key resolver reuses redact/strip/verify and reports missing versus invalid evidence', async () => {
  const fixture = await commonsFixture();
  const keys = eventKeyResolver(() =>
    Promise.resolve(fixture.remote.kp.publicKey)
  );
  const args = {
    server: 'a.test',
    keyId: fixture.remote.keyId,
    pdu: fixture.pdu,
    roomVersion: '11',
    minValidUntilMs: COMMONS_NOW,
  };
  assertEquals(await keys.eventSignatureStatus!(args), 'verified');
  assert(await keys.verifyEventSignature(args));
  assertEquals(
    await eventKeyResolver(() => Promise.resolve(null)).eventSignatureStatus!(
      args,
    ),
    'key-unavailable',
  );
  const invalid = structuredClone(fixture.pdu);
  invalid.signatures['a.test'][fixture.remote.keyId] = b64encodeStd(
    new Uint8Array(64),
  );
  assertEquals(
    await keys.eventSignatureStatus!({ ...args, pdu: invalid }),
    'invalid',
  );
  await verify(structuredClone(fixture.pdu), '11', keys, {
    roomId: COMMONS_ROOM,
  });
});

Deno.test('Commons trusted snapshots bound current and retired key lookup to server, ID, purpose and validity', async () => {
  const fixture = await commonsFixture();
  const snapshot = fixture.context.peers[0];
  assert(
    await snapshotVerifyKey(
      snapshot,
      fixture.remote.keyId,
      COMMONS_NOW,
      'request',
      COMMONS_NOW,
    ),
  );
  assertEquals(
    await snapshotVerifyKey(
      snapshot,
      'ed25519:missing',
      0,
      'event',
      COMMONS_NOW,
    ),
    null,
  );
  assertEquals(
    await snapshotVerifyKey(snapshot, 'rsa:x', 0, 'event', COMMONS_NOW),
    null,
  );
  assertEquals(
    await snapshotVerifyKey(
      snapshot,
      fixture.remote.keyId,
      snapshot.until + 1,
      'event',
      COMMONS_NOW,
    ),
    null,
  );
  const old = structuredClone(snapshot);
  const doc = old.doc!;
  doc.old_verify_keys = {
    'ed25519:retired': {
      key: doc.verify_keys[fixture.remote.keyId].key,
      expired_ts: COMMONS_NOW - 100,
    },
  };
  await signJson(
    doc,
    'a.test',
    fixture.remote.keyId,
    fixture.remote.kp.privateKey,
  );
  assert(
    await snapshotVerifyKey(
      old,
      'ed25519:retired',
      COMMONS_NOW - 101,
      'event',
      COMMONS_NOW,
    ),
  );
  assertEquals(
    await snapshotVerifyKey(
      old,
      'ed25519:retired',
      COMMONS_NOW,
      'event',
      COMMONS_NOW,
    ),
    null,
  );
  assertEquals(
    await snapshotVerifyKey(old, 'ed25519:retired', 0, 'request', COMMONS_NOW),
    null,
  );
  await assertRejects(
    () =>
      snapshotVerifyKey(
        { ...snapshot, server: 'other.test' },
        fixture.remote.keyId,
        0,
        'event',
        COMMONS_NOW,
      ),
    CommonsError,
  );
});

Deno.test('Commons key-is-name requests still require Home-authorized snapshots and retain intrinsic proof', async () => {
  const fixture = await commonsFixture();
  const remote = await makeRemoteServer('unused.test');
  remote.keyId = 'ed25519:0';
  remote.name = b32encode(await exportPublicKeyRaw(remote.kp.publicKey))
    .toLowerCase().replace(/=+$/, '');
  const doc = await commonsDocument(remote);
  const context = {
    ...fixture.context,
    peers: [{
      server: remote.name,
      doc,
      fetched: COMMONS_NOW,
      until: doc.valid_until_ts,
    }],
    rooms: [],
  };
  const input = await commonsRequest({
    ...fixture,
    remote,
    signer: commonsSigner(remote),
    context,
  }, { pdus: [] });
  const auth = await authenticateTransaction(
    context,
    input.txnId,
    input.request,
  );
  assertEquals(auth.evidence.acquisition, null);
  assertEquals(
    (await verifyRequestEvidence(auth.evidence, 'b.test')).evidence.origin,
    remote.name,
  );
  await assertRejects(() =>
    authenticateTransaction(
      {
        ...context,
        peers: [],
      },
      input.txnId,
      input.request,
    ), CommonsError);
});
