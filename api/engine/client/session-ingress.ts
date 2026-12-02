import type { Context } from '@pathfinder/pathfinder';
import { type App, theApp } from '#engine/app.ts';

export type SessionIngress = Pick<
  App,
  'tenant' | 'server' | 'store' | 'replica'
>;

/** Listener-owned dependencies, not request data. Legacy listeners keep their
 * existing singleton until composed with an explicit ingress. */
export function sessionIngress(context?: Context): SessionIngress {
  const app = context?.app as { sessionIngress?: SessionIngress } | undefined;
  return app?.sessionIngress ?? theApp();
}
