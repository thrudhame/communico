import type { ServingMaterial } from '#engine/tls/custody.ts';
import { ServerLifetime } from './server-lifetime.ts';

type Bind = Pick<Deno.NetAddr, 'hostname' | 'port'>;
type Generation = {
  material: ServingMaterial;
  authority: AbortSignal;
  lifetime: ServerLifetime;
  servers: Deno.HttpServer<Deno.NetAddr>[];
  detach?: () => void;
  replacing?: boolean;
  drain?: Promise<Record<string, number>>;
  transport?: Promise<void>;
};
type Change = { unavailableMs: number; rebindMs: number };

const usable = (gen: Pick<Generation, 'material' | 'authority'>) =>
  !gen.authority.aborted && Date.now() < gen.material.expires;

/** Stable Deno HTTPS owner. A cut is admitted only after every bind succeeds. */
export class ManagedHttps {
  #binds: readonly Bind[];
  #active?: Generation;
  #lastGood?: Pick<Generation, 'material' | 'authority'>;
  #draining = new Set<Promise<void>>();
  #update?: Promise<boolean>;
  #closing?: Promise<void>;

  constructor(
    binds: readonly Bind[],
    private readonly handler: Deno.ServeHandler<Deno.NetAddr>,
    private readonly graceSeconds: number,
    private readonly report: (cause: 'bind' | 'drain') => void,
    private readonly changed: (timing: Change) => void = () => {},
  ) {
    this.#binds = binds;
  }

  status() {
    const gen = this.#active;
    const issue = gen && !gen.replacing && usable(gen)
      ? gen.material.issue
      : null;
    return {
      ready: issue !== null && gen?.servers.length === this.#binds.length,
      issue,
    };
  }

  replace(material: ServingMaterial, authority: AbortSignal): Promise<boolean> {
    if (this.#closing || !usable({ material, authority })) {
      return Promise.resolve(false);
    }
    if (this.#update) throw new Error('managed HTTPS update already running');
    return this.#update = this.#replace(material, authority).finally(() => {
      this.#update = undefined;
    });
  }

  async #replace(material: ServingMaterial, authority: AbortSignal) {
    const previous = this.#active;
    const began = performance.now();
    if (previous) {
      // Deno 2.9.7 cancels admitted H1 uploads even during native graceful
      // shutdown. Fence in JS and keep reading within the existing budget.
      previous.replacing = true;
      await this.#drain(previous);
    }
    const cutAt = performance.now();
    if (previous) await this.#retire(previous);
    if (await this.#bind({ material, authority })) {
      this.#lastGood = { material, authority };
      if (previous) {
        this.changed({
          unavailableMs: cutAt - began,
          rebindMs: performance.now() - cutAt,
        });
      }
      return true;
    }
    if (!this.#closing && usable({ material, authority })) this.report('bind');
    if (this.#lastGood && this.#lastGood.authority === authority) {
      await this.#bind(this.#lastGood, true);
    }
    return false;
  }

  async #bind(
    cut: Pick<Generation, 'material' | 'authority'>,
    restoring = false,
  ) {
    const gen: Generation = {
      ...cut,
      lifetime: new ServerLifetime(),
      servers: [],
    };
    const handle = gen.lifetime.wrap('managed-https', this.handler);
    const resolvedBinds = [...this.#binds];
    try {
      for (const [i, bind] of this.#binds.entries()) {
        if (!this.#closing && usable(gen)) {
          try {
            const server = Deno.serve({
              ...bind,
              cert: gen.material.cert,
              key: gen.material.key,
              signal: gen.lifetime.controller.signal,
              onListen() {},
            }, (request, info) => {
              if (this.#active !== gen || gen.replacing || !usable(gen)) {
                return Response.json(
                  {
                    errcode: 'M_UNAVAILABLE',
                    error: 'managed HTTPS unavailable; retry',
                  },
                  { status: 503, headers: { connection: 'close' } },
                );
              }
              return handle(request, info);
            });
            gen.servers.push(server);
            resolvedBinds[i] = server.addr;
          } catch (error) {
            if (!restoring) throw error;
            // Retain last-good on every available port.
          }
        }
      }
      if (this.#closing || !usable(gen) || !gen.servers.length) return false;
      this.#binds = resolvedBinds;
      this.#active = gen;
      let timer: ReturnType<typeof setTimeout>;
      const withdraw = () => {
        if (this.#lastGood?.material === gen.material) {
          this.#lastGood = undefined;
        }
        this.#retire(gen);
      };
      const schedule = () => {
        if (!usable(gen)) return withdraw();
        timer = setTimeout(
          schedule,
          Math.min(2147483647, gen.material.expires - Date.now()),
        );
      };
      gen.detach = () => {
        clearTimeout(timer);
        gen.authority.removeEventListener('abort', withdraw);
      };
      gen.authority.addEventListener('abort', withdraw, { once: true });
      schedule();
      return true;
    } catch {
      return false;
    } finally {
      if (!gen.detach) await this.#retire(gen);
    }
  }

  #drain(gen: Generation) {
    return gen.drain ??= gen.lifetime.drain(this.graceSeconds);
  }

  #retire(gen: Generation): Promise<void> {
    if (gen.transport) return gen.transport;
    if (this.#active === gen) this.#active = undefined;
    gen.detach?.();
    const drained = this.#drain(gen);
    // Abort the old native server before its resource is consumed. Normal
    // renewal has already drained; expiry/revocation cuts admission now.
    gen.lifetime.controller.abort();
    gen.transport = Promise.allSettled(
      gen.servers.map((server) => server.finished),
    )
      .then((results) => {
        if (results.some(({ status }) => status === 'rejected')) {
          this.report('drain');
        }
      });
    const done = Promise.all([
      gen.transport,
      drained.then(() => gen.lifetime.close()),
    ])
      .then(() => {}).finally(() => this.#draining.delete(done));
    this.#draining.add(done);
    return gen.transport;
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      if (this.#active) {
        const gen = this.#active;
        await this.#drain(gen);
        await this.#retire(gen);
      }
      await this.#update;
      await Promise.all(this.#draining);
      this.#lastGood = undefined;
    })();
  }
}
