import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { TLS_BODY_BYTES } from './wire.ts';

const prefix = 'urn:ietf:params:acme:error:';
const urlAlphabet = /^[A-Za-z0-9_-]+$/;
export const isToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 22 && value.length <= 256 &&
  urlAlphabet.test(value);
export const base64url = (value: string | Uint8Array) =>
  Buffer.from(value).toString('base64url');

export class AcmeProblem extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
    readonly retry?: string,
    readonly method?: RequestInit['method'],
  ) {
    super('ACME operation failed'); // Never include URLs, tokens or CA detail.
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AcmeProblem('invalidResponse');
  }
  return value as Record<string, unknown>;
}

export function problemType(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return 'server';
  const code = value.slice(prefix.length);
  return /^[A-Za-z]{1,32}$/.test(code) ? code : 'server';
}

export async function accountSigner(pkcs8: Uint8Array<ArrayBuffer>) {
  const privateKey = createPrivateKey({
    key: Buffer.from(pkcs8),
    type: 'pkcs8',
    format: 'der',
  });
  const { crv, kty, x, y } = createPublicKey(privateKey).export({
    format: 'jwk',
  });
  if (crv !== 'P-256' || kty !== 'EC' || !x || !y) {
    throw new AcmeProblem('accountStorage');
  }
  const jwk = { crv, kty, x, y }; // RFC 7638 lexicographic member order.
  const thumbprint = base64url(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify(jwk)),
      ),
    ),
  );
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  return { key, jwk, thumbprint };
}

type AccountSigner = Awaited<ReturnType<typeof accountSigner>>;
type Reply = { headers: Headers; text: string };
type Directory = {
  nonce: string;
  account: string;
  order: string;
  ari?: string;
  terms?: string;
};

export class AcmeWire {
  readonly #origin: string;
  readonly #client?: Deno.HttpClient;
  #nonce?: string;
  #directory?: Directory;
  constructor(readonly endpoint: string, caCerts?: string[]) {
    this.#origin = new URL(endpoint).origin;
    this.resource(endpoint);
    if (caCerts) this.#client = Deno.createHttpClient({ caCerts });
  }

  resource(raw: unknown): string {
    if (
      typeof raw === 'string' && raw.length <= 4096 &&
      /^https:\/\/[^#\s\\]+$/.test(raw)
    ) {
      const url = URL.parse(raw);
      if (
        url?.origin === this.#origin && !url.username && !url.password &&
        url.href === raw
      ) return raw;
    }
    throw new AcmeProblem('invalidResponse');
  }

  close() {
    this.#client?.close();
  }

  async freshNonce(signal: AbortSignal) {
    const dir = await this.directory(signal);
    this.#nonce = undefined;
    await this.#request(
      dir.nonce,
      { method: 'HEAD', cache: 'no-store' },
      signal,
    );
  }

  async #request(
    url: string,
    options: RequestInit,
    signal: AbortSignal,
  ): Promise<Reply> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const response = await fetch(this.resource(url), {
      ...options,
      signal: bounded,
      client: this.#client,
      redirect: 'error',
    });
    const nonce = response.headers.get('replay-nonce');
    if (nonce && nonce.length <= 256 && urlAlphabet.test(nonce)) {
      this.#nonce = nonce;
    }
    let text = '';
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let size = 0;
      let done = false;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) {
            done = true;
            break;
          }
          size += next.value.byteLength;
          if (size > TLS_BODY_BYTES) {
            throw new AcmeProblem(
              'invalidResponse',
              response.status,
              retryHeader(response.headers),
            );
          }
          text += decoder.decode(next.value, { stream: true });
        }
        text += decoder.decode();
      } catch (error) {
        // Keep throttle instructions even if the problem document is unreadable.
        if (response.status === 429 || response.status === 503) {
          throw new AcmeProblem(
            'server',
            response.status,
            retryHeader(response.headers),
          );
        }
        throw error;
      } finally {
        if (!done) await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (!response.ok) {
      let code = 'server';
      try {
        code = problemType(record(JSON.parse(text)).type);
      } catch { /* Not an ACME problem document. */ }
      throw new AcmeProblem(
        code,
        response.status,
        retryHeader(response.headers),
        options.method ?? 'GET',
      );
    }
    return { text, headers: response.headers };
  }

  async directory(signal: AbortSignal): Promise<Directory> {
    if (this.#directory) return this.#directory;
    const row = json(await this.#request(this.endpoint, {}, signal));
    const terms = row.meta === undefined
      ? undefined
      : record(row.meta).termsOfService;
    if (terms !== undefined) {
      const url = typeof terms === 'string' && terms.length <= 4096
        ? URL.parse(terms)
        : null;
      // Metadata is an agreement reference, not an ACME endpoint to fetch.
      if (url?.protocol !== 'https:' || url.username || url.password) {
        throw new AcmeProblem('invalidResponse');
      }
    }
    return this.#directory = {
      nonce: this.resource(row.newNonce),
      account: this.resource(row.newAccount),
      order: this.resource(row.newOrder),
      ...(typeof terms === 'string' && { terms }),
      ...(row.renewalInfo !== undefined &&
        { ari: this.resource(row.renewalInfo) }),
    };
  }

  async post(
    url: string,
    signer: AccountSigner,
    kid: string | undefined,
    payload: object | undefined,
    signal: AbortSignal,
    beforeSend?: () => void,
  ): Promise<Reply> {
    const data = payload === undefined
      ? ''
      : base64url(JSON.stringify(payload));
    for (let i = 0;; i++) {
      if (!this.#nonce) {
        await this.freshNonce(signal);
      }
      if (!this.#nonce) throw new AcmeProblem('invalidResponse');
      const nonce = this.#nonce;
      this.#nonce = undefined;
      const header = base64url(
        JSON.stringify({
          alg: 'ES256',
          ...(kid === undefined
            ? { jwk: signer.jwk }
            : { kid: this.resource(kid) }),
          nonce,
          url: this.resource(url),
        }),
      );
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        signer.key,
        new TextEncoder().encode(`${header}.${data}`),
      );
      beforeSend?.(); // Recheck after obtaining the nonce and signing.
      try {
        return await this.#request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/jose+json' },
          body: JSON.stringify({
            protected: header,
            payload: data,
            signature: base64url(new Uint8Array(signature)),
          }),
        }, signal);
      } catch (error) {
        if (
          !(error instanceof AcmeProblem && error.code === 'badNonce' && i < 2)
        ) throw error;
      }
    }
  }

  ari(url: string, signal: AbortSignal) {
    return this.#request(url, { cache: 'no-store' }, signal);
  }
}

export const retryHeader = (headers: Headers) =>
  headers.get('retry-after') ?? undefined;
export function json(reply: Reply) {
  try {
    return record(JSON.parse(reply.text));
  } catch {
    throw new AcmeProblem('invalidResponse', 0, retryHeader(reply.headers));
  }
}
