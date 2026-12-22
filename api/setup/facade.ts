import { readAdminBody } from '#root/api/admin-http/input.ts';
import { AdminHttpError } from '#engine/admin/errors.ts';
import { canonicalJson } from '#engine/canonical.ts';
import { type Config, envNameOf, reloadBootConfig } from '#engine/config.ts';
import {
  initializeNode,
  loadNode,
  nodeId,
  readProtectedFile,
  writeProtectedFile,
} from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import { bindRole } from '#engine/facade/role.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { dirname, join, resolve } from '@std/path';
import { ensureLinkCertificate } from './cert.ts';
import {
  setupDomain,
  setupHttpsUrl,
  setupInputError,
  setupText,
} from './input.ts';
import {
  decodeHomeEnrollmentCode,
  encodeFacadePairingCode,
  type FacadePairingCode,
} from './pairing-code.ts';
import { validateInitialConfig, writeInitialConfig } from './config-init.ts';
import type { InitialSetup } from './state.ts';

type Details = {
  serverName: string;
  node: string;
  url: string;
  host: string;
  linkPort: number;
  acme: FacadePairingCode['acme'];
};

async function readFacadeDetails(
  request: Request,
  maxBytes: number,
): Promise<Details> {
  const body = await readAdminBody(request, [
    'serverName',
    'nodeId',
    'url',
    'linkPort',
    'acme',
  ], maxBytes);
  const serverName = setupDomain(body.serverName);
  const node = nodeId(body.nodeId);
  const url = setupHttpsUrl(body.url, 'Public facade URL');
  if (url.pathname !== '/') {
    throw setupInputError('Public facade URL must not include a path');
  }
  const { linkPort, acme } = body;
  if (
    typeof linkPort !== 'number' || !Number.isInteger(linkPort) ||
    linkPort < 1 || linkPort > 65535
  ) throw setupInputError('Link port must be between 1 and 65535');
  if (acme !== 'production' && acme !== 'staging' && acme !== 'off') {
    throw setupInputError('Choose production, staging or off for managed TLS');
  }
  return {
    serverName,
    node,
    url: url.origin,
    host: url.hostname,
    linkPort,
    acme,
  };
}

type PreparedFacade = {
  details: Details;
  root: string;
  storeDir: string;
  tls: Awaited<ReturnType<typeof ensureLinkCertificate>>;
};

async function prepareFacade(
  config: Config,
  details: Details,
): Promise<PreparedFacade> {
  const dir = dirname(resolve(config.store.dir));
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const root = await Deno.makeTempDir({ dir, prefix: '.facade-setup-' });
  const storeDir = join(root, 'store');
  try {
    const role = {
      role: 'facade' as const,
      server: details.serverName,
      node: details.node,
    };
    const store = await openStore({ ...config.store, dir: storeDir }, {
      schemas: { server: serverSchema },
      beforeStartup: (store) => bindRole(store, role),
    });
    try {
      await initializeNode(await store.server(), role.server, role.node);
    } finally {
      await store.close();
    }
    const tls = await ensureLinkCertificate(
      join(storeDir, 'facade-tls'),
      details.node,
      details.host,
    );
    return { details, root, storeDir, tls };
  } catch (error) {
    await Deno.remove(root, { recursive: true });
    throw error;
  }
}

export function setupFacade(
  config: Config,
  setup: InitialSetup,
  env: Record<string, string>,
) {
  let prepared: PreparedFacade | undefined;
  async function dispose() {
    if (!prepared) return;
    await Deno.remove(prepared.root, { recursive: true });
    prepared = undefined;
  }

  async function prepare(request: Request): Promise<Response> {
    const details = await readFacadeDetails(
      request,
      config.server.maxrequestbytes,
    );
    if (
      !prepared || JSON.stringify(details) !== JSON.stringify(prepared.details)
    ) {
      const next = await prepareFacade(config, details);
      await dispose();
      prepared = next;
    }
    const facadePin = prepared.tls.pin;
    return Response.json({
      ok: true,
      nodeId: details.node,
      facadePin,
      facadeCode: encodeFacadePairingCode({
        node: details.node,
        url: details.url,
        facadePin,
        facadeCertPem: prepared.tls.cert,
        acme: details.acme,
      }),
    });
  }

  async function complete(
    request: Request,
    setupPort: number,
  ): Promise<Response> {
    if (!prepared) {
      throw new AdminHttpError(
        409,
        'facade_not_prepared',
        'Prepare this facade first',
      );
    }
    const { homeCode } = await readAdminBody(
      request,
      ['homeCode'],
      config.server.maxrequestbytes,
    );
    const { bundle, homeCertPem } = decodeHomeEnrollmentCode(
      setupText(homeCode, 'Home Enrollment Code'),
    );
    const { details, storeDir } = prepared;
    if (bundle.url !== details.url) {
      throw new AdminHttpError(
        400,
        'invalid_pairing_code',
        'Home code is for a different facade URL',
      );
    }
    const targetDir = resolve(config.store.dir);
    const tlsDir = join(targetDir, 'facade-tls');
    const link = {
      nodeid: details.node,
      url: details.url,
      linkport: details.linkPort,
      acme: details.acme,
      linkcert: join(tlsDir, 'link.crt'),
      linkkey: join(tlsDir, 'link.key'),
      linkcacerts: [
        ...new Set([...config.facade.linkcacerts, join(tlsDir, 'home.crt')]),
      ],
      pairfile: join(tlsDir, 'pairing.json'),
    };
    const name = details.serverName;
    const overlay = {
      server: { role: 'facade', name },
      facade: {
        ...link,
        ...(!Object.hasOwn(env, envNameOf(['facade', 'phase'])) && {
          phase: 'f2',
        }),
        ...(!Object.hasOwn(
          env,
          envNameOf(['facade', 'replicatecredentials']),
        ) &&
          { replicatecredentials: true }),
        ...(!Object.hasOwn(env, envNameOf(['facade', 'allowstaleauth'])) && {
          allowstaleauth: true,
        }),
      },
      federation: { enabled: false },
    };
    const effective =
      validateInitialConfig(setup.targetPath, setup.defaultsPath, overlay, env)
        .config;
    for (const key of Object.keys(link) as (keyof typeof link)[]) {
      if (JSON.stringify(effective.facade[key]) !== JSON.stringify(link[key])) {
        throw setupInputError(`Environment settings override facade.${key}`);
      }
    }
    if (
      effective.server.port === link.linkport ||
      (link.acme !== 'off' && (link.linkport === 80 || link.linkport === 443))
    ) {
      throw setupInputError(
        'The facade link port must be separate from the Matrix and managed TLS listeners',
      );
    }
    try {
      Deno.listen({ hostname: '0.0.0.0', port: link.linkport }).close();
    } catch (error) {
      if (
        !(error instanceof Deno.errors.AddrInUse && link.linkport === setupPort)
      ) {
        throw setupInputError('Cannot listen on that facade link port');
      }
    }

    const oldDir = await emptyTarget(targetDir);
    await acceptPreparedEnrollment(config, prepared, bundle, homeCertPem);
    try {
      await Deno.rename(storeDir, targetDir);
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new AdminHttpError(
          409,
          'store_initialized',
          'The configured facade store is already in use',
        );
      }
      throw error;
    }
    try {
      writeInitialConfig(setup.targetPath, setup.defaultsPath, overlay, env);
    } catch (error) {
      await Deno.rename(targetDir, storeDir);
      if (oldDir) await Deno.mkdir(targetDir, { mode: oldDir.mode! & 0o777 });
      throw error;
    }
    reloadBootConfig();
    return Response.json({
      ok: true,
      role: 'facade',
      message: 'Facade is live. Setup port is closing.',
    });
  }

  return { prepare, complete, dispose };
}

async function emptyTarget(path: string): Promise<Deno.FileInfo | null> {
  try {
    const info = await Deno.lstat(path);
    if (info.isDirectory) {
      const iterator = Deno.readDirSync(path);
      if (iterator.next().done) return info;
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  throw new AdminHttpError(
    409,
    'store_initialized',
    'The configured facade store is already in use',
  );
}

async function acceptPreparedEnrollment(
  config: Config,
  prepared: PreparedFacade,
  bundle: Record<string, unknown>,
  homeCertPem: string,
) {
  const { storeDir, details, tls } = prepared;
  const paths = join(storeDir, 'facade-tls');
  const pairfile = join(paths, 'pairing.json');
  const serialized = canonicalJson(bundle);
  const store = await openStore({ ...config.store, dir: storeDir }, {
    schemas: { server: serverSchema },
  });
  try {
    const db = await store.server();
    const node = await loadNode(db, details.serverName, details.node);
    try {
      await new Pairings(db, node.signer(), node.publicKey, tls.pin, node)
        .accept(bundle);
    } catch (error) {
      if (!(error instanceof LinkError) || error.status >= 500) throw error;
      throw new AdminHttpError(400, 'invalid_pairing_code', error.message);
    }
    await Deno.writeTextFile(join(paths, 'home.crt'), homeCertPem, {
      mode: 0o644,
    });
    try {
      await writeProtectedFile(pairfile, serialized);
    } catch (error) {
      if (
        !(error instanceof Deno.errors.AlreadyExists) ||
        await readProtectedFile(pairfile) !== serialized
      ) throw error;
    }
  } finally {
    await store.close();
  }
}
