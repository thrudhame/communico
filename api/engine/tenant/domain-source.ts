import type { Conn } from '#engine/store/db.ts';
import {
  type DomainHistoryProof,
  requireDomainSources,
} from '#engine/facade/domain-control.ts';
import type { RegisterOperation } from '#engine/facade/registers.ts';
import type { OwnerControl } from '#engine/facade/ownership.ts';
import { tenantAuthority } from './session-authority.ts';

export async function requireTenantDomainSource(
  conn: Conn,
  operation: RegisterOperation,
  localpart: string,
  history?: DomainHistoryProof,
) {
  const authority = await tenantAuthority(conn);
  if (!authority) throw new Error('domain source unavailable');
  let grant: OwnerControl | undefined;
  if (
    !history && operation.source === authority.edgeNode &&
    operation.incarnation !== authority.edgeIncarnation
  ) {
    // A home tenant does not keep the facade's auth snapshots. Its active
    // control must select both enrolled identities from tenant_authority.
    const controls = (await conn.query(
      'SELECT c.signed_json FROM facade_owner_activation a JOIN facade_owner_controls c ON c.pairing=a.pairing AND c.revision=a.revision',
    )).map((row) => JSON.parse(String(row.signed_json)).body as OwnerControl)
      .filter((control) =>
        control.nodes.some((n) =>
          n.node === 'home' && n.incarnation === authority.homeIncarnation
        ) &&
        control.nodes.some((n) =>
          n.node === authority.edgeNode &&
          n.incarnation === authority.edgeIncarnation
        )
      );
    if (controls.length === 1) grant = controls[0];
  }
  await requireDomainSources(
    conn,
    operation,
    [
      { source: 'home', incarnation: authority.homeIncarnation },
      { source: authority.edgeNode, incarnation: authority.edgeIncarnation },
    ],
    localpart,
    history,
    grant,
  );
  return authority;
}
