// Never imported by commons/worker.ts. Only this isolated entry understands the
// random hop established by the loopback client-certificate-checking TLS proxy.
import { CommonsObject, type Transport } from '#root/commons/object.ts';
import { route } from '#root/commons/router.ts';
import type { Bindings, ObjectState } from '#root/commons/runtime.ts';
import { requestTarget } from '#root/commons/protocol.ts';

export type LabBindings = Bindings & {
  LAB_HOP: string;
  LAB_TRANSPORT: string;
};
export class LabCommonsObject extends CommonsObject {
  constructor(state: ObjectState, env: LabBindings) {
    const transport: Transport = async function labTransport(
      job,
      host,
      signal,
    ) {
      return await fetch(env.LAB_TRANSPORT + job.uri, {
        method: job.method,
        headers: {
          authorization: job.authorization,
          'content-type': 'application/json',
          'x-lab-destination': job.destination,
          'x-lab-approved-host': host,
        },
        body: job.body,
        redirect: 'manual',
        signal,
      });
    };
    super(state, env, transport);
  }
}
export default {
  fetch(request: Request, env: LabBindings): Promise<Response> {
    const privateHop = env.LAB_HOP.length >= 32 &&
      request.headers.get('x-lab-hop') === env.LAB_HOP;
    const headers = new Headers();
    const authorization = request.headers.get('authorization');
    if (authorization) headers.set('authorization', authorization);
    const generation = request.headers.get('x-commons-generation');
    if (privateHop && generation) {
      headers.set('x-commons-generation', generation);
    }
    // Public Host/routing headers can never choose the private hostname.
    const target = privateHop ? env.PRIVATE_HOST : env.FEDERATION_HOST;
    const clean = new Request(
      'https://' + target + requestTarget(request.url),
      {
        method: request.method,
        headers,
        body: request.body,
        duplex: 'half',
      } as RequestInit,
    );
    return route(clean, env, function laboratoryHomeIdentity() {
      return privateHop;
    });
  },
};
