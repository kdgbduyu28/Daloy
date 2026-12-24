import type { Kysely } from 'kysely';
import type { Tx } from '../db/client.js';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { Broker, RawMessage } from './broker.js';
import { parseEnvelope, type Envelope } from './envelope.js';
import { partnerOf } from './partner.js';
import { raiseAlert } from '../alerts/alerts.js';
import { ERROR_HEADER, QUEUE_HEADER, type TopologyNames } from './topology.js';

const MAX_RAW = 100_000;

/** Postgres text and jsonb can't hold NUL characters; keep everything else readable. */
function storableText(body: Buffer): string {
  return body.toString('utf8').replaceAll(String.fromCharCode(0), '\\u0000').slice(0, MAX_RAW);
}

export async function insertDeadLetter(tx: Tx, queue: string, env: Envelope): Promise<void> {
  const last = env.failures.at(-1);
  const inserted = await tx
    .insertInto('dead_letters')
    .values({
      queue,
      message_id: env.messageId,
      correlation_id: env.correlationId,
      tenant_id: env.tenantId,
      type: env.type,
      attempt: env.attempt,
      envelope: JSON.stringify(env),
      error: last?.error ?? 'unknown error',
      failures: JSON.stringify(env.failures),
      partner: partnerOf(env),
    })
    .onConflict((oc) => oc.column('message_id').where('message_id', 'is not', null).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) {
    await raiseAlert(tx, {
      tenantId: env.tenantId,
      severity: 'critical',
      kind: 'dead_letter',
      message: `${env.type} from ${queue} was dead-lettered: ${(last?.error ?? 'unknown error').slice(0, 300)}`,
      detail: { deadLetterId: inserted.id, correlationId: env.correlationId },
    });
  }
}

export async function insertRawDeadLetter(tx: Tx, queue: string, body: Buffer, error: string): Promise<void> {
  await tx.insertInto('dead_letters').values({ queue, raw_body: storableText(body), error }).execute();
}

/**
 * Move every parked message into the dead_letters table and ack it, so the
 * dashboard works from Postgres and the broker's queue stays short.
 * A message the database can't store as an envelope (e.g. a NUL character in
 * its payload) is stored as raw text instead, so parking never loops.
 */
export function startParkingConsumer(deps: {
  db: Kysely<DB>;
  broker: Broker;
  names: TopologyNames;
}): Promise<() => Promise<void>> {
  const { db, broker, names } = deps;

  async function onMessage(raw: RawMessage): Promise<void> {
    const queue = String(raw.headers[QUEUE_HEADER] ?? 'unknown');
    let env: Envelope | null = null;
    try {
      env = parseEnvelope(raw.body);
    } catch {
      env = null;
    }

    if (!env) {
      const error = String(raw.headers[ERROR_HEADER] ?? 'unparseable');
      await withScope(db, { kind: 'system' }, (tx) => insertRawDeadLetter(tx, queue, raw.body, error));
    } else {
      const parsed = env;
      try {
        await withScope(db, { kind: 'system' }, (tx) => insertDeadLetter(tx, queue, parsed));
      } catch (err) {
        // Only a database outage should be retried (the adapter requeues on throw).
        // A value Postgres refuses to store becomes a raw dead letter.
        const code = (err as { code?: string }).code ?? '';
        if (!/^(22|23)/.test(code)) throw err;
        const msg = `could not store envelope: ${(err as Error).message}`;
        await withScope(db, { kind: 'system' }, (tx) => insertRawDeadLetter(tx, queue, raw.body, msg));
      }
    }
    raw.ack();
  }

  return broker.consume(names.parkingQueue, onMessage);
}
