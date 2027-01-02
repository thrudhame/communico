import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from '@std/assert';
import {
  authenticateTransaction,
  replayResult,
  stageAdmission,
} from '#engine/commons/admission.ts';
import { CommonsError } from '#engine/commons/errors.ts';
import {
  createSignedJob,
  jobRequest,
  transactionTarget,
  validateSignedJob,
} from '#engine/commons/job.ts';
import { signFederationRequest } from '#engine/federation/request-signature.ts';
import { verifyRequestEvidence } from '#engine/federation/request-evidence-verify.ts';
import {
  type CommonsFixture,
  commonsFixture,
  commonsRequest,
} from './fixtures/commons.ts';

const PREFIX = '/_matrix/federation/v1/send/';

async function signedTarget(
  fixture: CommonsFixture,
  uri: string,
  body: string,
) {
  const bytes = new TextEncoder().encode(body);
  return {
    method: 'PUT',
    uri,
    body: bytes,
    authorization: await signFederationRequest(fixture.signer, {
      method: 'PUT',
      uri,
      destination: fixture.context.destination,
      body: bytes,
    }),
  };
}

Deno.test('Commons freezes original body before a paused signer and the receiver verifies those exact bytes', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, { pdus: [] });
  const envelope = {
    destination: original.job.destination,
    txnId: original.txnId,
    body: original.job.body,
  };
  let resume!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => resume = resolve);
  const signing = new Promise<void>((resolve) => entered = resolve);
  const pending = createSignedJob({
    ...fixture.signer,
    async sign(canonical) {
      entered();
      await paused;
      return await fixture.signer.sign(canonical);
    },
  }, envelope);
  await signing;
  envelope.body = JSON.stringify({
    ...JSON.parse(envelope.body),
    edus: [{
      edu_type: 'm.direct_to_device',
      content: { message_id: 'later' },
    }],
  });
  resume();
  const job = await pending;
  const authenticated = await authenticateTransaction(
    fixture.context,
    original.txnId,
    jobRequest(job),
  );
  assertEquals(job.body, original.job.body);
  const retained = await verifyRequestEvidence(
    authenticated.evidence,
    'b.test',
  );
  assertEquals(
    retained.request.body,
    new TextEncoder().encode(original.job.body),
  );
  assertEquals((await stageAdmission(authenticated)).edus, []);
});

Deno.test('Commons never rereads destination or transaction ID after paused signing', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, { pdus: [] });
  const envelope = {
    destination: original.job.destination,
    txnId: original.txnId,
    body: original.job.body,
  };
  let resume!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => resume = resolve);
  const signing = new Promise<void>((resolve) => entered = resolve);
  const pending = createSignedJob({
    ...fixture.signer,
    async sign(canonical) {
      entered();
      await paused;
      return await fixture.signer.sign(canonical);
    },
  }, envelope);
  await signing;
  envelope.destination = 'changed.test';
  envelope.txnId = 'changed';
  envelope.body = JSON.stringify({ ...JSON.parse(envelope.body), edus: [] });
  resume();
  const job = await pending;
  assertEquals(job.destination, original.job.destination);
  assertEquals(job.txnId, original.txnId);
  assertEquals(job.uri, original.job.uri);
  await authenticateTransaction(
    fixture.context,
    original.txnId,
    jobRequest(job),
  );
});

Deno.test('Commons accepts exact signed lowercase escapes and original query without outbound re-encoding', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, {
    pdus: [],
    txnId: 'lower/case',
  });
  const uri = PREFIX + 'lower%2fcase?via=%2f&value=%3f';
  const request = await signedTarget(fixture, uri, original.job.body);
  const authenticated = await authenticateTransaction(
    fixture.context,
    original.txnId,
    request,
  );
  assertEquals(authenticated.evidence.request.uri, uri);
  assertEquals(
    (await verifyRequestEvidence(authenticated.evidence, 'b.test')).request.uri,
    uri,
  );
  for (
    const changed of [
      uri.replace('lower%2fcase', 'lower%2Fcase'),
      uri + '&unsigned=true',
      uri.replace('via=%2f', 'via=%2F'),
    ]
  ) {
    const error = await assertRejects(() =>
      authenticateTransaction(
        fixture.context,
        original.txnId,
        { ...request, uri: changed },
      ), CommonsError);
    assertEquals(error.status, 401);
  }
});

Deno.test('Commons replay identity retains the exact authenticated target spelling and query', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, {
    pdus: [],
    txnId: 'lower/case',
  });
  const uri = PREFIX + 'lower%2fcase?via=%2f';
  const first = await authenticateTransaction(
    fixture.context,
    original.txnId,
    await signedTarget(fixture, uri, original.job.body),
  );
  const staged = await stageAdmission(first);
  for (
    const changed of [
      uri.replace('lower%2fcase', 'lower%2Fcase'),
      uri.replace('via=%2f', 'via=%2F'),
      uri + '&signed=true',
    ]
  ) {
    const next = await authenticateTransaction(
      fixture.context,
      original.txnId,
      await signedTarget(fixture, changed, original.job.body),
    );
    assertNotEquals(first.identity.replayHash, next.identity.replayHash);
    const error = assertThrows(() =>
      replayResult(next, {
        identity: staged.identity,
        result: staged.result,
      }), CommonsError);
    assertEquals(error.status, 400);
  }
});

Deno.test('Commons inbound request target decodes exactly one segment once', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, { pdus: [] });
  const txnId = 'literal%2fpart';
  const uri = PREFIX + 'literal%252fpart?unchanged=yes';
  const request = await signedTarget(fixture, uri, original.job.body);
  const authenticated = await authenticateTransaction(
    fixture.context,
    txnId,
    request,
  );
  assertEquals(authenticated.identity.txnId, txnId);
  const error = await assertRejects(() =>
    authenticateTransaction(
      fixture.context,
      'literal/part',
      request,
    ), CommonsError);
  assertEquals(error.status, 400);
});

Deno.test('Commons rejects malformed, extra-segment, fragment and URL-unstable inbound targets', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, { pdus: [] });
  for (
    const [txnId, uri] of [
      ['', PREFIX],
      ['valid', PREFIX],
      ['a/b', PREFIX + 'a/b'],
      ['valid', PREFIX + 'valid/'],
      ['valid', PREFIX + 'valid/extra'],
      ['valid', PREFIX + 'valid#fragment'],
      ['valid', PREFIX + 'valid?query#fragment'],
      ['valid', PREFIX + 'valid\\extra'],
      ['valid', PREFIX + 'valid space'],
      ['%', PREFIX + '%'],
      ['bad', PREFIX + '%ZZ'],
      ['bad', PREFIX + '%C0%AF'],
      ['bad', PREFIX + '%E0%A4'],
      ['.', PREFIX + '.'],
      ['..', PREFIX + '..'],
      ['.', PREFIX + '%2e'],
      ['..', PREFIX + '.%2E'],
      ['..', PREFIX + '%2e.'],
      ['..', PREFIX + '%2E%2e'],
      ['valid', '/_matrix/federation/v1/send-extra/valid'],
    ]
  ) {
    const request = await signedTarget(fixture, uri, original.job.body);
    const error = await assertRejects(() =>
      authenticateTransaction(
        fixture.context,
        txnId,
        request,
      ), CommonsError);
    assertEquals(error.status, 400, uri);
  }
});

Deno.test('Commons rejects empty, dot and invalid Unicode outgoing IDs before invoking the signer', async () => {
  const fixture = await commonsFixture();
  const original = await commonsRequest(fixture, { pdus: [] });
  for (const txnId of ['', '.', '..', '\uD800', '\uDC00']) {
    let signed = 0;
    const error = await assertRejects(
      () =>
        createSignedJob({
          ...fixture.signer,
          sign(canonical) {
            signed++;
            return fixture.signer.sign(canonical);
          },
        }, { destination: 'b.test', txnId, body: original.job.body }),
      CommonsError,
    );
    assertEquals(error.status, 400);
    assertEquals(signed, 0);
    const targetError = assertThrows(
      () => transactionTarget(txnId),
      CommonsError,
    );
    assertEquals(targetError.status, 400);
  }
});

Deno.test('Commons private job acceptance rejects dot IDs and invalid target encoding as typed bad requests', async () => {
  const fixture = await commonsFixture();
  const { job } = await commonsRequest(fixture, { pdus: [] });
  for (const txnId of ['', '.', '..', '\uD800']) {
    const error = assertThrows(() =>
      validateSignedJob({
        ...job,
        txnId,
        uri: PREFIX + txnId,
      }, 'a.test'), CommonsError);
    assertEquals(error.status, 400);
  }
  for (
    const uri of [
      PREFIX + '%',
      PREFIX + '%GG',
      PREFIX + '%C0%AF',
      PREFIX + 'good?query=true',
      PREFIX + 'good#fragment',
      PREFIX + 'good/extra',
    ]
  ) {
    const error = assertThrows(() =>
      validateSignedJob({
        ...job,
        txnId: 'good',
        uri,
      }, 'a.test'), CommonsError);
    assertEquals(error.status, 400);
  }
});

Deno.test('Commons generated targets remain byte-identical through URL transport serialization', async () => {
  const fixture = await commonsFixture();
  for (const txnId of ['plain', 'x/y', 'literal%2e', 'x?y#z', '../', 'é']) {
    const { job } = await commonsRequest(fixture, { pdus: [], txnId });
    assertEquals(job.uri, PREFIX + encodeURIComponent(txnId));
    const url = new URL(job.uri, 'https://b.test');
    assertEquals(url.pathname + url.search, job.uri);
    assertEquals(validateSignedJob(job, 'a.test').uri, job.uri);
    await authenticateTransaction(fixture.context, txnId, jobRequest(job));
  }
});
