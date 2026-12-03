import { assertEquals, assertThrows } from '@std/assert';
import {
  ariFailurePoll,
  isMissingOrderResponse,
} from '#engine/tls/acme-policy.ts';
import { AcmeProblem } from '#engine/tls/acme-wire.ts';

Deno.test('only a definitive 404 from the saved order POST retires it', () => {
  for (
    const [error, missing] of [
      [new AcmeProblem('malformed', 404, '93', 'POST'), true],
      [new AcmeProblem('server', 404, undefined, 'POST'), true],
      [new AcmeProblem('malformed', 404, undefined, 'HEAD'), false],
      [new AcmeProblem('malformed', 404, undefined, 'GET'), false],
      [new AcmeProblem('malformed', 404), false],
      [new AcmeProblem('userActionRequired', 404, undefined, 'POST'), false],
      [new AcmeProblem('serverInternal', 503, '93', 'POST'), false],
    ] as const
  ) assertEquals(isMissingOrderResponse(error), missing);
});

Deno.test('ARI without usable 503 guidance falls back to certificate dates', () => {
  const due = 200;
  const expires = 300;
  for (const retry of [undefined, 'invalid']) {
    const error = new AcmeProblem('serverInternal', 503, retry);
    assertEquals(ariFailurePoll(error, 100, due, expires), due);
    assertEquals(ariFailurePoll(error, due, due, expires), expires);
  }
});

Deno.test('ARI preserves explicit guidance, throttles and action pauses', () => {
  for (
    const error of [
      new AcmeProblem('serverInternal', 503, '93'),
      new AcmeProblem('server', 429),
      new AcmeProblem('rateLimited', 503),
      new AcmeProblem('userActionRequired', 403),
    ]
  ) {
    assertEquals(
      assertThrows(() => ariFailurePoll(error, 100, 200, 300)),
      error,
    );
  }
  assertEquals(
    ariFailurePoll(new AcmeProblem('serverInternal', 500, '93'), 100, 200, 300),
    93_100,
  );
});
