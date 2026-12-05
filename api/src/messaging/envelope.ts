import { randomUUID } from 'node:crypto';
import { currentContext } from '../context.js';
import { UnparseableMessageError } from './errors.js';

export interface Failure {
  at: string;
  attempt: number;
  error: string;
  permanent: boolean;
}

export interface Envelope<P = unknown> {
  /** uuid, new for every publish including replays; the dedupe key. */
  messageId: string;
  /** e.g. 'order.received', 'wms.submit' */
  type: string;
  /** One per business flow (an order); kept across retries and replays. */
  correlationId: string;
  tenantId: string | null;
  occurredAt: string;
  /** 1-based delivery attempt. */
  attempt: number;
  /** messageId of the dead-lettered message this replays. */
  replayOf?: string;
  failures: Failure[];
  payload: P;
}

export function newEnvelope<P>(
  type: string,
  payload: P,
  opts: { correlationId?: string; tenantId?: string | null; replayOf?: string } = {},
): Envelope<P> {
  const ctx = currentContext();
  const env: Envelope<P> = {
    messageId: randomUUID(),
    type,
    correlationId: opts.correlationId ?? ctx?.correlationId ?? randomUUID(),
    tenantId: opts.tenantId ?? ctx?.tenantId ?? null,
    occurredAt: new Date().toISOString(),
    attempt: 1,
    failures: [],
    payload,
  };
  if (opts.replayOf) env.replayOf = opts.replayOf;
  return env;
}

// messageId and tenantId go into uuid columns: anything else could never be stored.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseEnvelope(buf: Buffer): Envelope {
  let v: unknown;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new UnparseableMessageError('body is not valid JSON');
  }
  const e = v as Partial<Envelope> | null;
  if (
    !e ||
    typeof e !== 'object' ||
    typeof e.messageId !== 'string' ||
    !UUID.test(e.messageId) ||
    (e.tenantId != null && (typeof e.tenantId !== 'string' || !UUID.test(e.tenantId))) ||
    typeof e.type !== 'string' ||
    typeof e.correlationId !== 'string' ||
    typeof e.attempt !== 'number' ||
    !Array.isArray(e.failures) ||
    !('payload' in e)
  ) {
    throw new UnparseableMessageError('body is not a Daloy envelope');
  }
  return e as Envelope;
}
