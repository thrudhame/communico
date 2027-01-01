import type {
  EventSignatureArgs,
  EventSignatureStatus,
  KeyResolver,
} from './deps.ts';

export async function eventSignatureStatus(
  keys: KeyResolver,
  args: EventSignatureArgs,
): Promise<EventSignatureStatus> {
  if (keys.eventSignatureStatus) return await keys.eventSignatureStatus(args);
  return await keys.verifyEventSignature(args) ? 'verified' : 'invalid';
}
