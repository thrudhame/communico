import type { AdmissionContext } from '#engine/commons/admission.ts';
import { createSignedJob, jobRequest } from '#engine/commons/job.ts';
import type { Signer } from '#engine/room/signer.ts';
import type { Pdu } from '#engine/pdu.ts';
import type { KeyDocShape } from '#engine/federation/key-document.ts';
import {
  b64encodeStd,
  exportPublicKeyRaw,
  signJson,
} from '#engine/signing-primitives.js';
import {
  makeRemoteServer,
  remoteEvent,
  type RemoteServer,
  wireOf,
} from './remote.ts';

export const COMMONS_ROOM = '!commons:a.test';
export const COMMONS_NOW = 1_800_000_000_000;

export function commonsSigner(remote: RemoteServer): Signer {
  return {
    serverName: remote.name,
    keyId: remote.keyId,
    async sign(canonical) {
      const signature = await crypto.subtle.sign(
        'Ed25519',
        remote.kp.privateKey,
        new TextEncoder().encode(canonical),
      );
      return b64encodeStd(new Uint8Array(signature));
    },
  };
}

export async function commonsDocument(
  remote: RemoteServer,
): Promise<KeyDocShape> {
  const doc: KeyDocShape = {
    server_name: remote.name,
    verify_keys: {
      [remote.keyId]: {
        key: b64encodeStd(await exportPublicKeyRaw(remote.kp.publicKey)),
      },
    },
    valid_until_ts: COMMONS_NOW + 86400_000,
    signatures: {},
  };
  await signJson(doc, remote.name, remote.keyId, remote.kp.privateKey);
  return doc;
}

export async function commonsFixture() {
  const remote = await makeRemoteServer('a.test');
  const doc = await commonsDocument(remote);
  const context: AdmissionContext = {
    destination: 'b.test',
    revision: 7,
    now: COMMONS_NOW,
    maxBytes: 2 * 1024 * 1024,
    peers: [{
      server: remote.name,
      doc,
      fetched: COMMONS_NOW - 1000,
      until: COMMONS_NOW + 86400_000,
    }],
    rooms: [{
      roomId: COMMONS_ROOM,
      roomVersion: '11',
      allowedOrigins: [remote.name],
      revision: 3,
      from: COMMONS_NOW - 1000,
      until: COMMONS_NOW + 86400_000,
    }],
  };
  const pdu = await remoteEvent(COMMONS_ROOM, remote, '11', {
    type: 'm.room.encrypted',
    sender: '@alice:a.test',
    origin_server_ts: COMMONS_NOW - 2000,
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
    prev_events: ['$parent'],
    auth_events: ['$create', '$member'],
  });
  return { remote, doc, signer: commonsSigner(remote), context, pdu };
}
export type CommonsFixture = Awaited<ReturnType<typeof commonsFixture>>;

export async function commonsRequest(
  fixture: CommonsFixture,
  options: {
    pdus?: Pdu[];
    edus?: unknown[];
    txnId?: string;
    timestamp?: number;
    origin?: string;
  } = {},
) {
  const txnId = options.txnId ?? 'commons txn/%?';
  const job = await createSignedJob(fixture.signer, {
    destination: fixture.context.destination,
    txnId,
    body: JSON.stringify({
      origin: options.origin ?? fixture.remote.name,
      origin_server_ts: options.timestamp ?? COMMONS_NOW - 1000,
      pdus: (options.pdus ?? [fixture.pdu]).map(wireOf),
      edus: options.edus ?? [],
    }),
  });
  return { txnId, job, request: jobRequest(job) };
}
