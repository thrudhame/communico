// The runtime adapter maps these to Matrix responses. No HTTP framework enters
// the portable graph, and a retryable evidence failure never earns admission.
export class CommonsError extends Error {
  constructor(
    readonly status: number,
    readonly errcode: string,
    message: string,
  ) {
    super(message);
  }
}

export function unavailable(reason: string): never {
  throw new CommonsError(503, 'M_UNAVAILABLE', reason);
}

export function badRequest(reason: string): never {
  throw new CommonsError(400, 'M_BAD_JSON', reason);
}
