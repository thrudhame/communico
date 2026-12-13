// api/engine/room/signer.ts — the injected event signer: the tenant file
// and its key arrive in stage 4, so callers inject the signing identity.
// Tests use a fixed key via #engine/signing-primitives.js.
export interface Signer {
  // Prepared authority is retained by the room transaction's commit owner.
  readonly admit?: import('#engine/store/commit.ts').CommitCheck;
  readonly serverName: string;
  // The full key id — used verbatim as the signatures map key
  // ('ed25519:…').
  readonly keyId: string;
  // Sign the canonical bytes of the (redacted) event; returns the base64
  // signature.
  sign(canonical: string): Promise<string>;
  recordRoomAdmission?(pdu: import('#engine/pdu.ts').Pdu): Promise<void>;
  // A guarded request signer captures its byte-only event permit before a room
  // transaction. Prepared permits and standalone signers have no preparation.
  prepare?(): Promise<Signer>;
}

export async function prepareSigner(signer: Signer): Promise<Signer> {
  return signer.prepare ? await signer.prepare() : signer;
}

export function withRoomAdmission(
  signer: Signer,
  recordRoomAdmission: Signer['recordRoomAdmission'],
): Signer {
  if (!recordRoomAdmission) return signer;
  return {
    ...signer,
    recordRoomAdmission,
    prepare: signer.prepare &&
      (async () =>
        withRoomAdmission(await prepareSigner(signer), recordRoomAdmission)),
  };
}
