import { assert, assertEquals } from '@std/assert';
import {
  capabilities,
  corsPreflightMethod,
} from '#engine/facade/capabilities.ts';

const client = 'https://facade.test/_matrix/client/v3/';
const origin = 'https://client.test';

function preflight(path: string, method: string): Request {
  return new Request(client + path, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': method },
  });
}

Deno.test('CORS preflight method requires OPTIONS, Origin and a nonempty requested method', function parsePreflightMethod() {
  const normalized = preflight('login', ' \tpOsT\t ');
  assertEquals(corsPreflightMethod(normalized), 'POST');
  assertEquals(corsPreflightMethod(preflight('login', ' \t ')), null);
  assertEquals(
    corsPreflightMethod(
      new Request(normalized, { method: 'POST' }),
    ),
    null,
  );
  assertEquals(
    corsPreflightMethod(
      new Request(client + 'login', {
        method: 'OPTIONS',
        headers: { 'access-control-request-method': 'POST' },
      }),
    ),
    null,
  );
  assertEquals(
    corsPreflightMethod(
      new Request(client + 'login', {
        method: 'OPTIONS',
        headers: { origin },
      }),
    ),
    null,
  );
});

Deno.test('facade preflight keeps route, Home ownership and readiness admission', async function gatePreflight() {
  const facade = capabilities('facade', 'f2');
  const login = preflight('login', 'POST');
  for (
    const [request, required] of [
      [login, 'auth'],
      [preflight('rooms/room/send/m.room.encrypted/txn', 'PUT'), 'clientrooms'],
      [preflight('events', 'GET'), 'clientrooms'],
    ] as const
  ) {
    assertEquals(facade.gate(request, (scope) => scope === required), null);
  }
  const ready = () => true;
  for (
    const [response, status, errcode] of [
      [facade.gate(preflight('login', 'DELETE'), ready), 405, 'M_UNRECOGNIZED'],
      [
        facade.gate(new Request(login.url, { method: 'OPTIONS' }), ready),
        405,
        'M_UNRECOGNIZED',
      ],
      [facade.gate(preflight('unknown', 'POST'), ready), 404, 'M_UNRECOGNIZED'],
      [
        facade.gate(new Request(client + 'events'), ready),
        404,
        'M_UNRECOGNIZED',
      ],
      [
        facade.gate(preflight('room_keys/version', 'POST'), ready),
        503,
        'M_UNAVAILABLE',
      ],
      [facade.gate(login, () => false), 503, 'M_UNAVAILABLE'],
    ] as const
  ) {
    assert(response);
    assertEquals(response.status, status);
    assertEquals((await response.json()).errcode, errcode);
  }
  assertEquals(
    facade.gate(new Request(client + 'events?room_id=room'), ready),
    null,
  );
});
