// File-local semantic-write fence, shared by the server and tenant owners.
import type { Conn } from '#engine/store/db.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  importPublicKeyFromRaw,
  matrixBase64,
} from '#engine/signing-primitives.js';
import type { RegisterOperation, RegisterSource } from './registers.ts';
import type { OwnerControl } from './ownership.ts';
import { LinkError } from './protocol.ts';

/** Absence is not conflicting authority. All selection owners use this rule
 * before committing semantic effects or their application/export cursors. */
export function requireSelectionReady(selected: boolean, message: string) {
  if (!selected) throw new LinkError('LINK_UNAVAILABLE', message, 503);
}

type AccountExportScope = {
  peer: string;
  pairing: string;
  server: string;
  localpart: string;
};

/** Read on the server connection after checking the exact grant. */
export async function accountExportSelected(
  conn: Conn,
  selection: AccountExportScope,
): Promise<boolean> {
  const [row] = await conn.query(
    'SELECT 1 FROM facade_exports WHERE peer=? AND incarnation=? AND scope=?',
    [
      selection.peer,
      selection.pairing,
      'auth:@' + selection.localpart + ':' + selection.server,
    ],
  );
  return !!row;
}

/** Home's selected export is a dependency just like the destination's applied
 * auth snapshot. Call on the server connection, after checking the grant. */
export async function requireAccountExport(
  conn: Conn,
  selection: AccountExportScope,
) {
  requireSelectionReady(
    await accountExportSelected(conn, selection),
    'account not selected: awaiting home auth export',
  );
}

export type DomainBinding = {
  server: string;
  pairing: string;
  grantRevision: number;
  ownerRevision: number;
  localpart: string;
  source: string;
  incarnation: string;
};

/** Home's signed retention attestation, authenticated by the enrolled link
 * adapter. The envelope is current authority; the enclosed dot is not rewritten
 * into current authorship. Only this exact operation receives that authority. */
export type DomainHistory = DomainBinding & {
  kind: 'domain-history';
  operation: RegisterOperation;
};

/** An exact import permit is bound to the current control at native commit.
 * Ordinary history needs the authenticated home's signature; a replacement
 * can only replay a fact home verified in its own bound archive. */
export class DomainHistoryProof {
  private constructor(
    private readonly encoded: string,
    private readonly carrier?: DomainBinding,
  ) {}

  static async verify(view: DomainHistory, signature: string, homeKey: string) {
    const encoded = canonicalJson(view);
    if (
      view.source !== 'home' || !await crypto.subtle.verify(
        'Ed25519',
        await importPublicKeyFromRaw(matrixBase64(homeKey, 32)),
        matrixBase64(signature, 64),
        new TextEncoder().encode(encoded),
      )
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'invalid historical domain signature',
      );
    }
    return new DomainHistoryProof(encoded);
  }

  static async verifyArchive(
    view: DomainHistory,
    carrier: DomainBinding,
    readOriginal: () => Promise<RegisterOperation | null>,
  ) {
    const original = await readOriginal();
    if (
      !original || canonicalJson(original) !== canonicalJson(view.operation)
    ) {
      return null;
    }
    return new DomainHistoryProof(canonicalJson(view), { ...carrier });
  }

  async require(conn: Conn, operation: RegisterOperation, localpart: string) {
    const view: DomainHistory = JSON.parse(this.encoded);
    if (
      view.localpart !== localpart ||
      canonicalJson(view.operation) !== canonicalJson(operation)
    ) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'historical domain fact differs',
      );
    }
    await requireDomainControl(conn, this.carrier ?? view);
  }
}

/** Ordinary authorship must be current; home can attest an exact retained fact.
 * Context is dependency, never authorship authority: register owners retain a
 * missing predecessor as pending until its authentic same-stream fact arrives.
 * Rejecting historical context here would deadlock before bootstrap supplies it. */
export async function requireDomainSources(
  conn: Conn,
  operation: RegisterOperation,
  current: RegisterSource[],
  localpart: string,
  history?: DomainHistoryProof,
) {
  const allowed = (dot: RegisterSource) =>
    current.some((source) =>
      source.source === dot.source && source.incarnation === dot.incarnation
    );
  if (history) {
    if (!(history instanceof DomainHistoryProof)) {
      throw new LinkError(
        'LINK_IDENTITY_MISMATCH',
        'historical domain fact differs',
      );
    }
    await history.require(conn, operation, localpart);
    return;
  }
  if (!allowed(operation) || !Array.isArray(operation.context)) {
    throw new Error('domain source unavailable');
  }
}

/** Auth and semantic streams drain independently. Absence is a dependency,
 * never implicit selection; a retained conflicting selection is not a retry.
 * Call in the owning tenant transaction before reading or installing facts. */
export async function requireAccountSelection(
  conn: Conn,
  view: Pick<DomainBinding, 'localpart' | 'pairing' | 'grantRevision'>,
) {
  const [row] = await conn.query(
    'SELECT pairing,grant_revision FROM account_auth_snapshots WHERE localpart=?',
    [view.localpart],
  );
  requireSelectionReady(!!row, 'account not selected: awaiting auth snapshot');
  if (
    row.pairing !== view.pairing ||
    Number(row.grant_revision) !== view.grantRevision
  ) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'account not selected by enrolled authority',
      403,
    );
  }
}

/** Check in the SAME file transaction as the semantic mutation. */
export async function requireDomainControl(
  conn: Conn,
  view: DomainBinding,
  revision: 'at-least' | 'exact' = 'at-least',
) {
  const [row] = await conn.query(
    'SELECT a.revision,c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision WHERE a.pairing=?',
    [view.pairing],
  );
  if (!row || Number(row.revision) < view.ownerRevision) {
    throw new LinkError(
      'LINK_UNAVAILABLE',
      'domain operation awaits ownership control',
      503,
    );
  }
  requireSelectionReady(
    revision !== 'exact' || Number(row.revision) === view.ownerRevision,
    'domain export control changed',
  );
  const control: OwnerControl = JSON.parse(String(row.signed_json)).body;
  if (
    control.server !== view.server ||
    control.grantRevision !== view.grantRevision ||
    !control.nodes.some((node) =>
      node.node === view.source && node.incarnation === view.incarnation
    )
  ) {
    throw new LinkError(
      'LINK_IDENTITY_MISMATCH',
      'domain operation differs from active control',
      403,
    );
  }
}
