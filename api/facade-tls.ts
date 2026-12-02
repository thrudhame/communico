import { config } from '#engine/config.ts';
import type { openFacadeRuntime } from '#engine/facade/runtime.ts';
import { FacadeAcme } from '#engine/tls/acme.ts';
import type { TlsProfile } from '#engine/tls/wire.ts';
import { pairingStatus } from '#engine/facade/pairing.ts';
import { LinkError } from '#engine/facade/protocol.ts';
import type { TlsObservation } from './admin/facade-tls.ts';
import { ManagedHttps } from './managed-https.ts';

export type FacadeTlsFixture = {
  https: Deno.NetAddr;
  challenge: Deno.NetAddr;
  apiRoots: string[];
  issuedRoots: string[];
  directory: string;
};

function wait(signal: AbortSignal, ms = 250) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function managedFacadeBinds(
  primary: Pick<Deno.NetAddr, 'hostname' | 'port'>,
  federation: { enabled: boolean; port: number },
) {
  return federation.enabled && primary.port !== federation.port
    ? [primary, { hostname: primary.hostname, port: federation.port }]
    : [primary];
}

export async function startFacadeTls(
  runtime: Awaited<ReturnType<typeof openFacadeRuntime>>,
  profile: TlsProfile,
  matrix: () => Deno.ServeHandler<Deno.NetAddr> | undefined,
  fixture?: FacadeTlsFixture,
) {
  const { federation, server, store } = config();
  const controller = new AbortController();
  const { signal } = controller;
  const report = (cause: 'bind' | 'drain' | 'material') => {
    // A transient custody error must not hide an outstanding listener bind
    // failure. Only successfully applying a serving cut clears that failure.
    if (
      cause === priorProblem ||
      (cause === 'material' && priorProblem === 'bind')
    ) return;
    priorProblem = cause;
    console.warn(`facade managed HTTPS: ${cause}`);
  };
  let priorProblem: 'bind' | 'drain' | 'material' | undefined;
  const https = new ManagedHttps(
    managedFacadeBinds(
      fixture?.https ?? { hostname: '::', port: 443 },
      federation,
    ),
    (request, info) => matrix()!(request, info),
    server.shutdowngraceseconds,
    report,
    ({ unavailableMs, rebindMs }) =>
      console.info(
        `facade managed HTTPS: certificate changed; retryable_503_ms=${
          unavailableMs.toFixed(2)
        } rebind_ms=${rebindMs.toFixed(2)}`,
      ),
  );
  let acme: FacadeAcme | undefined;
  try {
    acme = await FacadeAcme.open({
      db: runtime.server,
      storeDir: store.dir,
      profile,
      authority: runtime.currentTls,
      testing: fixture && { ...fixture, bind: fixture.challenge },
    });
  } catch {
    // A challenge bind/configuration fault cannot take away the independent
    // link or a still-valid durable serving cut. No other HTTP fallback.
    console.warn('facade ACME: challenge listener unavailable');
  }
  let paused = false;
  acme?.start((status) => {
    if (status.state === 'paused' && !paused) {
      console.warn('facade ACME: issuance paused');
    }
    paused = status.state === 'paused';
  });
  const running = (async () => {
    while (!signal.aborted) {
      try {
        const authority = await runtime.currentTls();
        if (authority) {
          const { custody, grant, pairings } = authority;
          await pairings.tlsTransfer(grant, async (lease) => {
            let applied = 0;
            while (!lease.aborted) {
              let retry = false;
              try {
                if (matrix()) {
                  const cut = await custody.serving(grant, applied, lease);
                  if (priorProblem === 'material') priorProblem = undefined;
                  if (cut) {
                    if (await https.replace(cut, lease)) {
                      applied = cut.issue;
                      priorProblem = undefined;
                    } else retry = true;
                  }
                }
              } catch {
                if (!lease.aborted) report('material');
              }
              await wait(lease, retry ? 5000 : 250);
            }
          }, signal);
        }
      } catch {
        if (!signal.aborted) report('material');
      }
      await wait(signal);
    }
  })();
  let closing: Promise<void> | undefined;
  return {
    resume: acme?.resume.bind(acme),
    async status(): Promise<TlsObservation> {
      const bindings = await pairingStatus(runtime.server);
      const selected = bindings.find((row) => row.state === 'paired') ??
        bindings[0];
      const result: TlsObservation = {
        node: selected?.node ?? config().facade.nodeid,
        pairing: selected && { id: selected.id, state: selected.state },
        linkReady: !!selected && selected.state === 'paired',
        listener: https.status(),
        error: priorProblem ?? (acme ? undefined : 'challengeBind'),
      };
      try {
        const authority = await runtime.currentTls();
        if (
          !authority ||
          authority.grant.body.transcript.body.context.id !== selected?.id
        ) {
          if (result.pairing?.state === 'paired') {
            result.pairing = undefined;
            result.linkReady = false;
          }
          return result;
        }
        const { custody, grant, pairings } = authority;
        result.inventory = await custody.inventory(grant);
        result.schedule = await acme?.operatorStatus(
          grant,
          pairings,
          result.inventory.leaf,
        );
      } catch (error) {
        if (
          error instanceof LinkError && error.code === 'TLS_AUTHORITY_CHANGED'
        ) {
          // Do not report material from an authority retired during the read.
          result.pairing = undefined;
          result.linkReady = false;
          result.inventory = undefined;
        } else {
          result.error = 'bindingOrStorage';
        }
      }
      return result;
    },
    close: () =>
      closing ??= (async () => {
        const drain = https.close().finally(() => controller.abort());
        await Promise.all([acme?.close(), running, drain]);
      })(),
  };
}
