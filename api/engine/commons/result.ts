import { sendVerdicts } from '#engine/federation/responses.ts';
import { protocol } from '#engine/net/upstream-error.ts';

export type MatrixResult = {
  status: 200;
  body: { pdus: Record<string, { error?: string }> };
};

/** Private local custody says nothing about the remote Matrix disposition. */
export type HandoffReceipt = {
  kind: 'commons-handoff';
  version: 1;
  destination: string;
  txnId: string;
  digest: string;
};

export function matrixResult(status: number, body: unknown): MatrixResult {
  if (status !== 200) protocol('send-verdict', 'expected HTTP 200');
  return { status: 200, body: { pdus: sendVerdicts(body) } };
}
