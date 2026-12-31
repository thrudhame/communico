import type { App } from '#engine/app.ts';
import type { Tenant } from '#engine/tenant/index.ts';
import type { ConflictSelector } from '#engine/tenant/conflicts.ts';
import { config, loadedConfig } from '#engine/config.ts';
import { bindReplacementArchive } from '#engine/backup/home-archive.ts';
import { distinctLanLink } from '#engine/tls/lan-policy.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  certificatePin,
  readProtectedFile,
  writeProtectedFile,
} from '#engine/facade/identity.ts';
import { Pairings, pairingStatus } from '#engine/facade/pairing.ts';
import { reportedPeers } from '#engine/facade/peer-protocol.ts';
import {
  integer,
  LINK_CAPABILITIES,
  RESTORE_SEAL_CAPABILITY,
} from '#engine/facade/protocol.ts';
import { replicationProgress } from '#engine/facade/progress.ts';
import {
  AdminError,
  type Body,
  flag,
  type Operation,
  text,
} from './protocol.ts';

type Dependencies = {
  role: 'home' | 'facade';
  pairings(): Promise<Pairings>;
  initialize?(): Promise<unknown>;
  status?(): Promise<unknown>;
  progress?(scopes?: readonly string[]): Promise<unknown>;
  changed?(): Promise<void>;
  tenant?(): Promise<Tenant | null>;
};

function conflictSelector(body: Body): ConflictSelector {
  const localpart = text(body, 'localpart');
  switch (body.kind) {
    case 'account-data':
      return {
        kind: body.kind,
        localpart,
        roomId: text(body, 'roomId'),
        type: text(body, 'type'),
      };
    case 'profile':
    case 'push-rules':
      return { kind: body.kind, localpart };
    default:
      throw new AdminError(
        'BAD_REQUEST',
        'expected account-data, profile or push-rules',
      );
  }
}

function requireDistinctLanLink(url: string) {
  const { lanhttps, server } = config();
  if (lanhttps.bind && !distinctLanLink(url, server.name)) {
    throw new AdminError(
      'BAD_REQUEST',
      'LAN HTTPS requires a distinct facade link hostname',
    );
  }
}

export function facadeOperations(
  deps: Dependencies,
): Record<string, Operation> {
  const operations: Record<string, Operation> = {
    '/v1/facade/status': async () => {
      const state = deps.status
        ? await deps.status()
        : await (await deps.pairings()).status();
      const owner = await deps.tenant?.();
      const count = owner?.roamingDuplicateTransactions;
      if (!count) return state;
      if (Array.isArray(state)) {
        return await Promise.all(state.map(async (pairing) => ({
          ...pairing,
          roamingDuplicateTransactions: await count(pairing.id),
        })));
      }
      if (
        state && typeof state === 'object' && 'pairings' in state &&
        Array.isArray(state.pairings)
      ) {
        const pairings = await Promise.all(
          state.pairings.map(async (pairing) => ({
            ...pairing,
            roamingDuplicateTransactions: await count(pairing.id),
          })),
        );
        return { ...state, pairings };
      }
      return state;
    },
  };
  if (deps.progress) {
    operations['/v1/facade/replication'] = async (body) => {
      if (
        body.scopes !== undefined && (!Array.isArray(body.scopes) ||
          body.scopes.some((scope) => typeof scope !== 'string' || !scope))
      ) {
        throw new AdminError(
          'BAD_REQUEST',
          'scopes must be an array of nonempty strings',
        );
      }
      return await deps.progress!(body.scopes as string[] | undefined);
    };
  }
  const tenant = async () => {
    const owner = await deps.tenant?.();
    if (!owner) {
      throw new AdminError(
        'UNAVAILABLE',
        'tenant recovery data unavailable',
        503,
      );
    }
    return owner;
  };
  operations['/v1/facade/conflicts'] = async (body) => {
    const selector = conflictSelector(body);
    return await (await tenant()).tx((tx) => tx.conflicts.inspect(selector));
  };
  operations['/v1/facade/conflicts/export'] = async (body) => {
    const selector = conflictSelector(body);
    const operationId = text(body, 'operationId');
    const exportfile = text(body, 'exportfile');
    const saved = await (await tenant()).tx((tx) =>
      tx.conflicts.export(selector, operationId)
    );
    try {
      // File I/O happens AFTER the read transaction, never in a retryable body.
      await writeProtectedFile(exportfile, JSON.stringify(saved));
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new AdminError(
          'BAD_REQUEST',
          'conflict export file already exists',
        );
      }
      throw error;
    }
    return { operationId, exportfile };
  };
  if (deps.role === 'home') {
    operations['/v1/facade/pair'] = async (body) => {
      const bundlefile = text(body, 'bundlefile');
      const url = text(body, 'url');
      requireDistinctLanLink(url);
      const pairings = await deps.pairings();
      const bundle = await pairings.create({
        node: text(body, 'node'),
        url,
        facadePin: text(body, 'facadePin'),
        expires: integer(body.expires, 1),
        required: [...LINK_CAPABILITIES],
      });
      try {
        await writeProtectedFile(bundlefile, canonicalJson(bundle));
      } catch (error) {
        // A local export failure never leaves an unknown live enrollment.
        await pairings.revoke(bundle.id);
        if (error instanceof Deno.errors.AlreadyExists) {
          throw new AdminError(
            'BAD_REQUEST',
            'pairing bundle file already exists',
          );
        }
        throw error;
      }
      return {
        id: bundle.id,
        node: bundle.node,
        expires: bundle.expires,
        bundlefile,
      };
    };
    operations['/v1/facade/revoke'] = async (body) => {
      const revoked = await (await deps.pairings()).revoke(text(body, 'id'));
      return { id: revoked.body.pairing, revision: revoked.body.revision };
    };
  } else {
    operations['/v1/facade/initialize'] = async () => {
      if (!deps.initialize) {
        throw new AdminError('BAD_REQUEST', 'node initialization unavailable');
      }
      return await deps.initialize();
    };
    operations['/v1/facade/accept'] = async (body) => {
      let bundle: unknown;
      try {
        bundle = JSON.parse(await readProtectedFile(text(body, 'bundlefile')));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new AdminError('BAD_REQUEST', 'invalid pairing bundle JSON');
        }
        throw error;
      }
      await (await deps.pairings()).accept(bundle);
      await deps.changed?.();
      return { accepted: true };
    };
  }
  return operations;
}

/** Lazy: standalone home never needs facade TLS material merely to start. */
export function homeFacadeOperations(app: App): Record<string, Operation> {
  const pairings = async function homePairings() {
    return new Pairings(
      app.server,
      app.tenant.signer(),
      app.tenant.publicB64,
      certificatePin(await Deno.readTextFile(config().facade.linkcert)),
    );
  };
  const operations = facadeOperations({
    role: 'home',
    tenant: () => Promise.resolve(app.tenant),
    status: async () =>
      (await pairingStatus(app.server)).map((pair) => ({
        ...pair,
        ...reportedPeers(app.server, pair.id),
      })),
    progress: (scopes) =>
      replicationProgress(app.store, app.tenant.serverName, 'home', scopes),
    pairings,
  });
  operations['/v1/facade/replace'] = async function replace(body) {
    return await replaceFacade(app, pairings, body);
  };
  return operations;
}

async function replaceFacade(
  app: App,
  openPairings: () => Promise<Pairings>,
  body: Body,
) {
  if (!flag(body, 'fenced')) {
    throw new AdminError(
      'BAD_REQUEST',
      'confirm the lost installation is fenced',
    );
  }
  const settings = loadedConfig();
  const retired = text(body, 'retired');
  const node = text(body, 'node');
  const url = text(body, 'url');
  const facadePin = text(body, 'facadePin');
  const expires = integer(body.expires, 1);
  const archive = text(body, 'archive');
  const bundlefile = text(body, 'bundlefile');
  const pairings = await openPairings();
  const prior = await pairings.connection(retired);
  if (
    settings.config.facade.phase !== 'f2' ||
    !settings.config.facade.nodes.includes(node) ||
    prior?.grant?.body.transcript.body.context.node !== node
  ) {
    throw new AdminError(
      'BAD_REQUEST',
      'replace the enrolled facade in its configured F2 node slot',
    );
  }
  requireDistinctLanLink(url);
  await pairings.revokeForRestore(retired);
  const bundle = await pairings.create({
    node,
    url,
    facadePin,
    expires,
    required: [...LINK_CAPABILITIES, RESTORE_SEAL_CAPABILITY],
  });
  try {
    const binding = await bindReplacementArchive(
      archive,
      settings,
      app.store,
      pairings,
      retired,
      bundle.id,
    );
    await writeProtectedFile(bundlefile, canonicalJson(bundle));
    return {
      id: bundle.id,
      node: bundle.node,
      expires: bundle.expires,
      bundlefile,
      digest: binding.digest,
      ...(binding.cleanupWarning && {
        cleanupWarning: {
          path: binding.cleanupWarning.path,
          error: String(binding.cleanupWarning.error),
        },
      }),
    };
  } catch (error) {
    await pairings.revoke(bundle.id);
    throw error;
  }
}
