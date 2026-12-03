// Scripted loopback wire peer for ACME protocol faults, not a public CA.
import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { createHash, X509Certificate } from 'node:crypto';
import { DiagnosticCommand } from '#tests/helpers/child-diagnostics.ts';
import { facadeTls } from './facade-tls.ts';

const decode = (str: string) => Buffer.from(str, 'base64url');
export const sha = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
const acme = 'urn:ietf:params:acme:error:';
export const token = 'A_0123456789abcdefghijk';
export const challengePath = '/.well-known/acme-challenge/' + token;
type Jwk = JsonWebKey & { x: string; y: string };

export async function scriptedAcme(options: {
  name: string;
  initialKey: string;
  candidateKey?: string;
  ari?: boolean;
  detailedAki?: boolean;
  shortIntermediate?: boolean;
  windows?: () => { start: string; end: string };
  probe?: (authorization: string) => Promise<void>;
}) {
  const tls = await facadeTls();
  const cmd = async (...args: string[]) => {
    const result = await new DiagnosticCommand('openssl', {
      args,
      cwd: tls.dir,
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    return result.stdout;
  };
  const read = (path: string) => Deno.readTextFile(`${tls.dir}/${path}`);
  const write = (path: string, data: string) =>
    Deno.writeTextFile(`${tls.dir}/${path}`, data);
  try {
    // Distinct trust for the ACME API transport and for issued certs.
    await cmd(
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      'issued.key',
      '-out',
      'issued.crt',
      '-days',
      '5',
      '-subj',
      '/CN=scripted-issued-root',
      '-addext',
      'subjectKeyIdentifier=hash',
    );
    await write(
      'issued.ext',
      `subjectAltName=DNS:${options.name}\n` +
        `authorityKeyIdentifier=keyid:always${
          options.detailedAki ? ',issuer:always' : ''
        }\nextendedKeyUsage=serverAuth\n`,
    );
    if (options.shortIntermediate) {
      await cmd(
        'req',
        '-new',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        'inter.key',
        '-out',
        'inter.csr',
        '-subj',
        '/CN=short-intermediate',
      );
      await write(
        'inter.ext',
        'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n',
      );
      await cmd(
        'x509',
        '-req',
        '-in',
        'inter.csr',
        '-CA',
        'issued.crt',
        '-CAkey',
        'issued.key',
        '-set_serial',
        '7',
        '-out',
        'inter.crt',
        '-days',
        '1',
        '-extfile',
        'inter.ext',
      );
    }
    const issuedRoot = await read('issued.crt');
    const accounts = new Map<string, Jwk>();
    const orders: { account: string; chain?: string; replaces?: string }[] = [];
    const invalid = new Map<number, { code: string; fromAuth: boolean }>();
    const removed = new Set<number>();
    const nonces = new Set<string>();
    const polls = { authorization: 0, order: 0, ari: 0, download: 0 };
    const faults: {
      badNonce?: boolean;
      rate?: { type: string; status: number; retry?: string };
      poll?: string;
      nonceMissing?: boolean;
      orderPoll?: { id: number; status: 404 | 503; retry: string };
      ariUnavailable?: boolean;
      download?: string;
      badChain?: 'malformed' | 'untrusted';
      loseOrder?: boolean;
      loseOrderRetry?: string;
      omitOrders?: boolean;
      invalidOrder?: string;
      invalidAuthorization?: string;
      failInvalidAuthorization?: string;
      omitListNonce?: boolean;
      onNonceHead?(): void;
      onOrderList?(): void;
    } = {};
    let attempts = 0;
    let nonceHeads = 0;
    let validations = 0;
    let recovered = 0;
    let ariId: string | undefined;
    let authorized = false;
    let triggered = false;
    let failed: unknown;
    const url = (path: string): string => origin + path;
    const certificate = async (csr: string, serial: number) => {
      await Deno.writeFile(`${tls.dir}/leaf.csr`, decode(csr));
      const inspect = new TextDecoder().decode(
        await cmd(
          'req',
          '-in',
          'leaf.csr',
          '-inform',
          'DER',
          '-verify',
          '-noout',
          '-text',
        ),
      );
      assertEquals(inspect.match(/DNS:[^\n]+/g), [`DNS:${options.name}`]);
      const ca = faults.badChain === 'untrusted'
        ? 'ca'
        : options.shortIntermediate
        ? 'inter'
        : 'issued';
      await cmd(
        'x509',
        '-req',
        '-in',
        'leaf.csr',
        '-inform',
        'DER',
        '-CA',
        `${ca}.crt`,
        '-CAkey',
        `${ca}.key`,
        '-set_serial',
        `${128 + serial}`,
        '-out',
        'leaf.crt',
        '-days',
        '2',
        '-extfile',
        'issued.ext',
      );
      const leaf = await read('leaf.crt');
      const key = sha(new X509Certificate(leaf).publicKey.export({
        type: 'spki',
        format: 'der',
      }));
      assert(key === options.initialKey || key === options.candidateKey);
      const text = new TextDecoder().decode(
        await cmd(
          'x509',
          '-in',
          'leaf.crt',
          '-noout',
          '-ext',
          'subjectKeyIdentifier',
          '-in',
          `${ca}.crt`,
        ),
      );
      const aki = text.trim().split('\n').at(-1)!.trim().replaceAll(':', '');
      ariId = `${Buffer.from(aki, 'hex').toString('base64url')}.` +
        Buffer.from([0, 128 + serial]).toString('base64url');
      return faults.badChain === 'malformed'
        ? leaf + 'not a certificate'
        : leaf + (faults.badChain === 'untrusted'
          ? tls.facade.ca[0]
          : options.shortIntermediate
          ? await read('inter.crt')
          : '');
    };
    const handler = async (req: Request) => {
      const path = new URL(req.url).pathname;
      const nonce = crypto.randomUUID();
      nonces.add(nonce);
      const res = (body: unknown, status = 200, extra?: HeadersInit) => {
        const headers = new Headers(extra);
        headers.set('replay-nonce', nonce);
        if (body === null) return new Response(null, { status, headers });
        if (typeof body === 'string') {
          return new Response(body, { status, headers });
        }
        return Response.json(body, { status, headers });
      };
      const rejectOrder = () => {
        if (!faults.rate) throw new Error('unexpected legacy order');
        const { status, retry, type } = faults.rate;
        return res(
          { type: acme + type },
          status,
          retry === undefined ? undefined : { 'retry-after': retry },
        );
      };
      if (path === '/directory') {
        assertEquals(req.method, 'GET');
        return res({
          newNonce: url('/nonce'),
          newAccount: url('/register'),
          newOrder: url('/orders/new'),
          meta: { termsOfService: url('/terms') },
          ...(options.ari && {
            renewalInfo: url('/info'),
          }),
        });
      }
      if (path === '/nonce') {
        assertEquals(req.method, 'HEAD');
        nonceHeads++;
        faults.onNonceHead?.();
        if (faults.nonceMissing) return res(null, 404);
        return res(null);
      }
      if (path.startsWith('/info/')) {
        polls.ari++;
        assertEquals(req.method, 'GET');
        assertEquals(path, '/info/' + ariId);
        if (faults.ariUnavailable) {
          return res({ type: acme + 'serverInternal' }, 503);
        }
        assert(options.windows);
        return res({ suggestedWindow: options.windows() }, 200, {
          'retry-after': '1800',
        });
      }
      if (path === '/legacy-order') {
        // Models the unfenced pre-ACME dispatch in the RED restart consumer.
        attempts++;
        return rejectOrder();
      }
      assertEquals(req.method, 'POST');
      assertEquals(req.headers.get('content-type'), 'application/jose+json');
      const jws = await req.json();
      const header = JSON.parse(decode(jws.protected).toString());
      assertEquals(header.url, req.url);
      assertEquals(header.alg, 'ES256');
      assert(nonces.delete(header.nonce), 'fresh single-use nonce');
      let jwk: Jwk | undefined;
      if (path === '/register') {
        jwk = header.jwk;
        assertEquals(header.kid, undefined);
      } else {
        assertEquals(header.jwk, undefined);
        jwk = accounts.get(header.kid);
      }
      assert(jwk && !('d' in jwk));
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      assert(
        await crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          key,
          decode(jws.signature),
          new TextEncoder().encode(`${jws.protected}.${jws.payload}`),
        ),
      );
      if (faults.badNonce) {
        faults.badNonce = false;
        return res({ type: acme + 'badNonce' }, 400);
      }
      const payload = jws.payload
        ? JSON.parse(decode(jws.payload).toString())
        : undefined;
      if (path === '/register') {
        let location = [...accounts].find(([, k]) =>
          k.x === jwk.x && k.y === jwk.y
        )?.[0];
        if (!location && payload.onlyReturnExisting) {
          return res({ type: acme + 'accountDoesNotExist' }, 400);
        }
        if (!location) {
          assertEquals(payload.termsOfServiceAgreed, true);
          location = url(`/acct/${accounts.size + 1}`);
          accounts.set(location, jwk);
        }
        return res(
          {
            status: 'valid',
            ...(!faults.omitOrders && { orders: url('/account-order-index') }),
          },
          200,
          { location },
        );
      }
      const order = (id: number) => ({
        status: invalid.has(id)
          ? 'invalid'
          : orders[id].chain
          ? 'valid'
          : authorized
          ? 'ready'
          : 'pending',
        ...(invalid.get(id)?.fromAuth === false &&
          { error: { type: acme + invalid.get(id)!.code } }),
        identifiers: [{ type: 'dns', value: options.name }],
        authorizations: [
          url(invalid.get(id)?.fromAuth ? `/invalid-authz/${id}` : '/authz'),
        ],
        finalize: url(`/finalize/${id}`),
        ...(orders[id].chain && { certificate: url(`/download/${id}`) }),
      });
      const orderUrl = (id: number) => url(`/resource/${id}`);
      if (path === '/orders/new') {
        attempts++;
        if (faults.rate) return rejectOrder();
        assertEquals(payload.identifiers, [{
          type: 'dns',
          value: options.name,
        }]);
        if (payload.replaces !== undefined) {
          assertEquals(payload.replaces, ariId);
        }
        const id =
          orders.push({ account: header.kid, replaces: payload.replaces }) - 1;
        if (faults.invalidOrder) {
          invalid.set(id, { code: faults.invalidOrder, fromAuth: false });
        }
        if (faults.invalidAuthorization) {
          invalid.set(id, {
            code: faults.invalidAuthorization,
            fromAuth: true,
          });
        }
        if (faults.loseOrderRetry) {
          const retry = faults.loseOrderRetry;
          delete faults.loseOrderRetry;
          return res({ type: acme + 'serverInternal' }, 503, {
            'retry-after': retry,
          });
        }
        if (faults.loseOrder) {
          faults.loseOrder = false;
          return res('{', 201);
        }
        return res(order(id), 201, { location: orderUrl(id) });
      }
      if (path === '/account-order-index') {
        assertEquals(payload, undefined);
        recovered++;
        faults.onOrderList?.();
        const reply = res({
          orders: orders.map((_, i) => orderUrl(i)).filter((_, i) =>
            orders[i].account === header.kid
          ),
        });
        if (faults.omitListNonce) reply.headers.delete('replay-nonce');
        return reply;
      }
      if (path.startsWith('/invalid-authz/')) {
        assertEquals(payload, undefined);
        const id = Number(path.split('/').at(-1));
        assertEquals(orders[id].account, header.kid);
        if (faults.failInvalidAuthorization) {
          const retry = faults.failInvalidAuthorization;
          delete faults.failInvalidAuthorization;
          removed.add(id);
          return res({ type: acme + 'serverInternal' }, 503, {
            'retry-after': retry,
          });
        }
        return res({
          status: 'invalid',
          identifier: { type: 'dns', value: options.name },
          challenges: [{
            type: 'http-01',
            status: 'invalid',
            error: { type: acme + invalid.get(id)!.code },
          }],
        });
      }
      if (path === '/authz') {
        assertEquals(payload, undefined);
        polls.authorization++;
        if (triggered && !authorized) {
          if (faults.poll) {
            const retry = faults.poll;
            faults.poll = undefined;
            return res(
              {
                status: 'pending',
                identifier: { type: 'dns', value: options.name },
                challenges: [{
                  type: 'http-01',
                  url: url('/prove'),
                  token,
                  status: 'processing',
                }],
              },
              200,
              { 'retry-after': retry },
            );
          }
          const { crv, kty, x, y } = jwk;
          await options.probe?.(
            `${token}.${
              createHash('sha256').update(JSON.stringify({ crv, kty, x, y }))
                .digest('base64url')
            }`,
          );
          validations++;
          authorized = true;
        }
        return res({
          status: authorized ? 'valid' : 'pending',
          identifier: { type: 'dns', value: options.name },
          challenges: [{
            type: 'http-01',
            url: url('/prove'),
            token,
            status: authorized ? 'valid' : 'pending',
          }],
        });
      }
      if (path === '/prove') {
        assertEquals(payload, {});
        const { crv, kty, x, y } = jwk;
        await options.probe?.(
          `${token}.${
            createHash('sha256').update(JSON.stringify({ crv, kty, x, y }))
              .digest('base64url')
          }`,
        );
        triggered = true;
        return res({
          type: 'http-01',
          url: url('/prove'),
          token,
          status: 'processing',
        });
      }
      const id = Number(path.split('/').at(-1));
      assert(orders[id] && orders[id].account === header.kid);
      if (path.startsWith('/resource/')) {
        assertEquals(payload, undefined);
        polls.order++;
        const fault = faults.orderPoll;
        if (fault?.id === id) {
          return res(
            {
              type: acme +
                (fault.status === 404 ? 'malformed' : 'serverInternal'),
            },
            fault.status,
            {
              'retry-after': fault.retry,
            },
          );
        }
        if (removed.has(id)) return res({ type: acme + 'malformed' }, 404);
        return res(order(id));
      }
      if (path.startsWith('/finalize/')) {
        assert(authorized);
        orders[id].chain = await certificate(payload.csr, id);
        return res({ ...order(id), status: 'processing' });
      }
      assertEquals(path, `/download/${id}`);
      assertEquals(payload, undefined);
      polls.download++;
      if (faults.download) {
        const retry = faults.download;
        faults.download = undefined;
        return res({ type: acme + 'serverInternal' }, 503, {
          'retry-after': retry,
        });
      }
      return res(orders[id].chain, 200, {
        'content-type': 'application/pem-certificate-chain',
      });
    };
    const https = Deno.serve({
      hostname: '127.0.0.1',
      port: 0,
      key: tls.facade.key,
      cert: tls.facade.cert,
      onListen() {},
    }, async (req) => {
      try {
        return await handler(req);
      } catch (e) {
        failed ??= e;
        return new Response(null, { status: 500 });
      }
    });
    const origin = `https://127.0.0.1:${https.addr.port}`;
    return {
      directory: url('/directory'),
      apiRoots: tls.facade.ca,
      issuedRoot,
      faults,
      accounts,
      orders,
      polls,
      stats: () => ({ attempts, validations, nonceHeads, recovered }),
      get ariId() {
        return ariId;
      },
      async legacyOrder() {
        const client = Deno.createHttpClient({ caCerts: tls.facade.ca });
        try {
          const response = await fetch(url('/legacy-order'), {
            method: 'POST',
            client,
            redirect: 'error',
            signal: AbortSignal.timeout(3000),
          });
          await response.body?.cancel();
        } finally {
          client.close();
        }
      },
      async close() {
        await https.shutdown();
        await tls.close();
        if (failed) throw failed;
      },
    };
  } catch (error) {
    await tls.close();
    throw error;
  }
}
