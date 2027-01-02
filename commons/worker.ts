import {
  type ClientCertificate,
  enrolledCertificate,
  route,
} from './router.ts';
import type { Bindings } from './runtime.ts';
export { CommonsObject } from './object.ts';

export default {
  fetch(request: Request, env: Bindings): Promise<Response> {
    return route(
      request,
      env,
      function cloudflareHomeIdentity(config, request) {
        const cf = (request as Request & {
          cf?: { tlsClientAuth?: ClientCertificate };
        }).cf;
        return enrolledCertificate(config, cf?.tlsClientAuth);
      },
    );
  },
};
