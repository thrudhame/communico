import { assertEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { setConfigForTests } from '#engine/config.ts';
import { capabilities } from '#engine/facade/capabilities.ts';
import { facadeVersions } from '#engine/facade/versions.ts';
import auditedOperations from './fixtures/versions-endpoints.json' with {
  type: 'json',
};

const all = Array.from({ length: 16 }, (_, i) => `v1.${i + 1}`);
const f2 = capabilities('facade', 'f2');
const backup = '/_matrix/client/v3/room_keys/version';
const loginToken = '/_matrix/client/v1/login/get_token';
const sync = '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync';

Deno.test('08-versions: advertise a cumulative prefix of mounted and admitted routes', async () => {
  setConfigForTests({ federation: { enabled: true } });
  const router = await pathfinder({ roots: ['api/endpoints/matrix/'] });
  const seen = new Set<string>();
  const mounted = (method: string, path: string) => {
    seen.add(`${method} ${path}`);
    return router.lookup(method, path).kind === 'match';
  };
  assertEquals((await facadeVersions(f2, mounted)).versions, all);
  const missingAudit = auditedOperations.filter((row) =>
    row.family === 'client-server' && row.status === 'Routed' &&
    !seen.has(`${row.method} ${row.path.replace(/\{[^}]+\}/g, 'x')}`)
  );
  assertEquals(missingAudit, [], 'every audited client route must be checked');
  const request = new Request('https://matrix.invalid' + loginToken, {
    method: 'POST',
  });
  const absent = capabilities('facade', 'f1').gate(request, () => true)!;
  assertEquals(absent.status, 404);
  assertEquals((await absent.json()).errcode, 'M_UNRECOGNIZED');
  assertEquals(capabilities('home').gate(request, () => true), null);
  assertEquals(router.lookup(request.method, loginToken).kind, 'match');
  assertEquals(await facadeVersions(capabilities('facade', 'f1'), mounted), {
    versions: [],
    unstable_features: {},
  });
  for (
    const [method, path, count] of [
      ['GET', '/_matrix/media/v3/download/x/x/x', 0],
      ['POST', backup, 0],
      ['GET', '/_matrix/client/v1/rooms/x/hierarchy', 1],
      ['GET', '/_matrix/client/v1/rooms/x/relations/x', 2],
      ['GET', '/_matrix/client/v1/rooms/x/threads', 3],
      ['GET', '/_matrix/client/v1/rooms/x/timestamp_to_event', 5],
      ['POST', loginToken, 6],
      ['PUT', '/_matrix/media/v3/upload/x/x', 6],
      ['GET', '/.well-known/matrix/support', 9],
      ['GET', '/_matrix/federation/v1/media/thumbnail/x', 10],
      ['GET', '/_matrix/client/v1/media/download/x/x/x', 10],
      ['POST', '/_matrix/client/v3/rooms/x/report', 12],
      ['POST', '/_matrix/client/v3/users/x/report', 13],
      ['GET', '/_matrix/client/v1/room_summary/x', 14],
      ['DELETE', '/_matrix/client/v3/profile/x/x', 15],
    ] as const
  ) {
    const missing = (verb: string, name: string) =>
      verb === method && name === path;
    const withoutAdapter = (verb: string, name: string) =>
      !missing(verb, name) && mounted(verb, name);
    assertEquals(
      (await facadeVersions(f2, withoutAdapter)).versions,
      all.slice(0, count),
      `unmounted ${method} ${path}`,
    );
    const withoutAdmission = {
      ...f2,
      gate: (request: Request, ready: Parameters<typeof f2.gate>[1]) =>
        missing(request.method, new URL(request.url).pathname)
          ? Response.json({ errcode: 'M_UNRECOGNIZED' }, { status: 404 })
          : f2.gate(request, ready),
    };
    assertEquals(
      (await facadeVersions(withoutAdmission, mounted)).versions,
      all.slice(0, count),
      `not admitted ${method} ${path}`,
    );
  }
});

Deno.test('08-versions: only the agreed H response for a home-owned operation counts', async () => {
  setConfigForTests({ federation: { enabled: true } });
  const mounted = () => true;
  const exact = {
    errcode: 'M_UNAVAILABLE',
    error: 'operation requires home ingress',
  };
  for (const path of [backup, loginToken]) {
    const request = new Request('https://matrix.invalid' + path, {
      method: 'POST',
    });
    const refusal = f2.gate(request, () => true)!;
    assertEquals(refusal.status, 503);
    assertEquals(await refusal.json(), exact);
  }
  for (
    const [path, status, body] of [
      [backup, 403, exact],
      [backup, 503, { ...exact, error: 'replica scope unavailable' }],
      [backup, 503, { ...exact, errcode: 'M_UNKNOWN' }],
      [backup, 503, { ...exact, extra: true }],
      ['/_matrix/media/v3/upload', 503, exact],
    ] as const
  ) {
    const changed = {
      ...f2,
      gate: (req: Request, ready: Parameters<typeof f2.gate>[1]) =>
        req.method === 'POST' && new URL(req.url).pathname === path
          ? Response.json(body, { status })
          : f2.gate(req, ready),
    };
    assertEquals((await facadeVersions(changed, mounted)).versions, []);
  }
});

Deno.test('08-versions: unstable flags require local routes and effective settings', async () => {
  const router = await pathfinder({ roots: ['api/endpoints/matrix/'] });
  const mounted = (method: string, path: string) =>
    router.lookup(method, path).kind === 'match';
  setConfigForTests({
    federation: { enabled: false },
    encryption: { allowunencryptedcreation: true },
    delayedevents: { maxdelayms: 0 },
    matrixrtc: { livekitserviceurl: '' },
  });
  const always = {
    'org.matrix.simplified_msc3575': true,
    'uk.tcpip.msc4133.stable': true,
  };
  assertEquals(await facadeVersions(f2, mounted), {
    versions: all.slice(0, 10),
    unstable_features: always,
  });

  setConfigForTests({
    federation: { enabled: true },
    encryption: { allowunencryptedcreation: false },
    delayedevents: { maxdelayms: 30_000, maxperuser: 10 },
    matrixrtc: { livekitserviceurl: 'https://rtc.example.test/' },
  });
  const optional = {
    ...always,
    'org.matrix.msc4140': true,
    'org.matrix.msc4143': true,
    'io.element.e2ee_forced.public': true,
    'io.element.e2ee_forced.private': true,
    'io.element.e2ee_forced.trusted_private': true,
  };
  assertEquals((await facadeVersions(f2, mounted)).unstable_features, optional);
  const hNotLocal = {
    ...f2,
    gate: (req: Request, ready: Parameters<typeof f2.gate>[1]) =>
      new URL(req.url).pathname === sync
        ? f2.gate(
          new Request('https://matrix.invalid' + backup, { method: 'POST' }),
          ready,
        )
        : f2.gate(req, ready),
  };
  const { ['org.matrix.simplified_msc3575']: _sliding, ...withoutSliding } =
    optional;
  assertEquals(
    (await facadeVersions(hNotLocal, mounted)).unstable_features,
    withoutSliding,
  );
  setConfigForTests({ facade: { replicatecredentials: false } });
  assertEquals((await facadeVersions(f2, mounted)).versions, []);
});
