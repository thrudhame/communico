import { AdminHttpError } from '#engine/admin/errors.ts';
import type { App } from '#engine/app.ts';
import { canonicalJson } from '#engine/canonical.ts';
import {
  bootConfigInput,
  config,
  overlayPath,
  readConfigOverlay,
} from '#engine/config.ts';
import { configState } from '#engine/config-reload.ts';
import { overlayChanges, patchOverlayConfig } from '#engine/config-write.ts';
import {
  certificatePin,
  nodeId,
  wizardPairingPath,
  writeProtectedFile,
} from '#engine/facade/identity.ts';
import { Pairings } from '#engine/facade/pairing.ts';
import { LINK_CAPABILITIES } from '#engine/facade/protocol.ts';
import { loadLinkTls } from '#engine/facade/transport.ts';
import { distinctLanLink } from '#engine/tls/lan-policy.ts';
import { join, resolve } from '@std/path';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { ensureLinkCertificate } from './cert.ts';
import { validateInitialConfig } from './config-init.ts';
import { setupText } from './input.ts';
import {
  decodeFacadePairingCode,
  encodeHomeEnrollmentCode,
} from './pairing-code.ts';

export function homePairingOperation(app: App) {
  let pairing = false;
  return async function pairFacade(
    body: Record<string, unknown>,
    actorUserId: string,
  ) {
    const request = decodeFacadePairingCode(
      setupText(body.facadeCode, 'Facade Pairing Code'),
    );
    if (pairing) {
      throw new AdminHttpError(
        409,
        'pairing_busy',
        'Another pairing is in progress',
      );
    }
    pairing = true;
    try {
      return await createHomePairing(app, request, actorUserId);
    } finally {
      pairing = false;
    }
  };
}

async function createHomePairing(
  app: App,
  { node: rawNode, url, facadeCertPem, facadePin, acme }: ReturnType<
    typeof decodeFacadePairingCode
  >,
  actorUserId: string,
) {
  const node = nodeId(rawNode);
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const peerCert = new X509Certificate(facadeCertPem);
  if (
    !(isIP(hostname)
      ? peerCert.checkIP(hostname)
      : peerCert.checkHost(hostname))
  ) {
    throw new AdminHttpError(
      400,
      'invalid_pairing_code',
      'Facade link certificate does not match its URL',
    );
  }
  const { savedConfig, revision } = configState();
  const settings = savedConfig.facade;
  const nodes = [...new Set([...settings.nodes, node])];
  if ((acme !== 'off' || settings.acme !== 'off') && nodes.length > 1) {
    throw new AdminHttpError(
      400,
      'managed_tls_single_facade',
      'Managed ACME TLS currently requires a single facade',
    );
  }
  if (settings.acme !== 'off' && settings.acme !== acme) {
    throw new AdminHttpError(
      409,
      'managed_tls_mode',
      'Use the same managed TLS mode as Home',
    );
  }
  if (
    savedConfig.lanhttps.bind && !distinctLanLink(url, app.tenant.serverName)
  ) {
    throw new AdminHttpError(
      400,
      'invalid_pairing_code',
      'LAN HTTPS requires a distinct facade link hostname',
    );
  }

  const storeDir = config().store.dir;
  const tlsDir = join(resolve(storeDir), 'facade-tls');
  const peerPath = join(tlsDir, `peer-${node}.crt`);
  const useConfiguredKey = Boolean(settings.linkcert && settings.linkkey);
  if (Boolean(settings.linkcert) !== Boolean(settings.linkkey)) {
    throw new AdminHttpError(
      409,
      'link_tls_incomplete',
      'Configure both Home link certificate and key, or clear both',
    );
  }
  const generated = useConfiguredKey
    ? undefined
    : await ensureLinkCertificate(tlsDir, app.tenant.serverName);
  const homeCertPem = new X509Certificate(
    generated?.cert ?? (await loadLinkTls(settings)).cert,
  ).toString();
  const changes: Record<string, unknown> = {
    'facade.nodes': nodes,
    'facade.linkcacerts': [...new Set([...settings.linkcacerts, peerPath])],
    ...(generated && {
      'facade.linkcert': generated.certPath,
      'facade.linkkey': generated.keyPath,
    }),
    ...(acme !== 'off' && acme !== settings.acme && { 'facade.acme': acme }),
  };
  const { targetPath, defaultsPath, required } = bootConfigInput();
  const env = Deno.env.toObject();
  const { overlay } = readConfigOverlay(overlayPath(targetPath, required));
  // Check static constraints and environment locks before creating a pairing.
  validateInitialConfig(
    targetPath,
    defaultsPath,
    overlayChanges(
      overlay,
      { ...changes, 'facade.pairfile': settings.pairfile },
      env,
    ),
    env,
  );

  const pairings = new Pairings(
    app.server,
    app.tenant.signer(),
    app.tenant.publicB64,
    certificatePin(homeCertPem),
  );
  const bundle = await pairings.create({
    node,
    url,
    facadePin,
    expires: Date.now() + 24 * 60 * 60 * 1000,
    required: [...LINK_CAPABILITIES],
  });
  const pairfile = wizardPairingPath(storeDir, bundle.id);
  let copiedBundle = false;
  let copiedCert = false;
  try {
    await Deno.mkdir(tlsDir, { recursive: true, mode: 0o700 });
    copiedCert = await savePeerCert(peerPath, facadeCertPem);
    await writeProtectedFile(pairfile, canonicalJson(bundle));
    copiedBundle = true;
    const result = patchOverlayConfig({
      expectedRevision: revision,
      changes: { ...changes, 'facade.pairfile': pairfile },
      actorUserId,
    });
    return {
      ok: true,
      id: bundle.id,
      node,
      homeCode: encodeHomeEnrollmentCode({ bundle, homeCertPem }),
      restartRequired: result.pendingRestart.some((key) =>
        key.startsWith('facade.')
      ),
    };
  } catch (error) {
    // An inline reload can fail after publication. Keep the saved enrollment
    // intact so the same disk image can still start and be inspected.
    if (error instanceof AdminHttpError && error.details?.committed === true) {
      throw error;
    }
    await pairings.revoke(bundle.id);
    if (copiedBundle) await Deno.remove(pairfile);
    if (copiedCert) await Deno.remove(peerPath);
    throw error;
  }
}

async function savePeerCert(path: string, cert: string): Promise<boolean> {
  try {
    await Deno.writeTextFile(path, cert, { createNew: true, mode: 0o644 });
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    if (await Deno.readTextFile(path) === cert) return false;
    throw new AdminHttpError(
      409,
      'link_certificate_exists',
      'A different certificate is already saved for this node ID',
    );
  }
}
