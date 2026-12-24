import { sql } from 'kysely';
import { audit } from '../audit.js';
import type { SessionUser } from '../auth/sessions.js';
import type { Tx } from '../db/client.js';
import type { DeadLetterStatus, SimSystem } from '../db/schema.js';
import { newEnvelope, type Envelope, type Failure } from '../messaging/envelope.js';
import { logEvent } from '../messaging/events-log.js';
import { enqueue } from '../messaging/outbox.js';

export type { DeadLetterStatus } from '../db/schema.js';

export class DeadLetterError extends Error {
  constructor(
    readonly code: 'not_found' | 'already_resolved' | 'unparseable' | 'edit_requires_engineer',
    readonly status: 404 | 409 | 403,
  ) {
    super(code);
  }
}

export interface DeadLetterSummary {
  id: number;
  parkedAt: string;
  queue: string;
  type: string | null;
  messageId: string | null;
  correlationId: string | null;
  tenantId: string | null;
  attempt: number | null;
  error: string;
  status: DeadLetterStatus;
}

export interface DeadLetter extends DeadLetterSummary {
  envelope: Envelope | null;
  rawBody: string | null;
  failures: Failure[];
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolution: Record<string, unknown> | null;
}

const summaryCols = [
  'id', 'parked_at', 'queue', 'type', 'message_id', 'correlation_id', 'tenant_id', 'attempt', 'error', 'status',
] as const;

type SummaryRow = {
  id: number; parked_at: Date; queue: string; type: string | null; message_id: string | null;
  correlation_id: string | null; tenant_id: string | null; attempt: number | null; error: string; status: DeadLetterStatus;
};

const toSummary = (r: SummaryRow): DeadLetterSummary => ({
  id: r.id,
  parkedAt: r.parked_at.toISOString(),
  queue: r.queue,
  type: r.type,
  messageId: r.message_id,
  correlationId: r.correlation_id,
  tenantId: r.tenant_id,
  attempt: r.attempt,
  error: r.error,
  status: r.status,
});

export async function listDeadLetters(
  tx: Tx,
  f: { status?: DeadLetterStatus; queue?: string; tenantId?: string; limit?: number; before?: number },
): Promise<DeadLetterSummary[]> {
  let q = tx.selectFrom('dead_letters').select(summaryCols).orderBy('id', 'desc').limit(Math.min(f.limit ?? 50, 200));
  if (f.status) q = q.where('status', '=', f.status);
  if (f.queue) q = q.where('queue', '=', f.queue);
  if (f.tenantId) q = q.where('tenant_id', '=', f.tenantId);
  if (f.before) q = q.where('id', '<', f.before);
  return (await q.execute()).map(toSummary);
}

export async function getDeadLetter(tx: Tx, id: number): Promise<DeadLetter | null> {
  const r = await tx.selectFrom('dead_letters').selectAll().where('id', '=', id).executeTakeFirst();
  if (!r) return null;
  return {
    ...toSummary(r),
    envelope: (r.envelope as Envelope | null) ?? null,
    rawBody: r.raw_body,
    failures: r.failures as Failure[],
    resolvedBy: r.resolved_by,
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    resolution: r.resolution,
  };
}

/** Lock the row and check it can still be resolved. */
async function claimOpen(tx: Tx, id: number) {
  const r = await tx.selectFrom('dead_letters').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  if (!r) throw new DeadLetterError('not_found', 404);
  if (r.status !== 'open') throw new DeadLetterError('already_resolved', 409);
  return r;
}

const NO_EDIT = Symbol('no-edit');

/**
 * Republish through the outbox with a new messageId, the same correlation id,
 * and replayOf pointing at the parked message. `editedPayload` omitted means
 * "replay as is"; only engineers and admins may edit.
 */
export async function replayDeadLetter(
  tx: Tx,
  id: number,
  by: SessionUser,
  editedPayload: unknown = NO_EDIT,
): Promise<{ messageId: string }> {
  const edited = editedPayload !== NO_EDIT;
  if (edited && by.role !== 'engineer' && by.role !== 'admin') {
    throw new DeadLetterError('edit_requires_engineer', 403);
  }
  const row = await claimOpen(tx, id);
  const original = row.envelope as Envelope | null;
  if (!original) throw new DeadLetterError('unparseable', 409);

  const payload = edited ? editedPayload : original.payload;
  const env = newEnvelope(original.type, payload, {
    correlationId: original.correlationId,
    tenantId: original.tenantId,
    replayOf: original.messageId,
  });

  await enqueue(tx, { exchange: '', routingKey: row.queue }, env);
  await tx
    .updateTable('dead_letters')
    .set({
      status: 'replayed',
      resolved_by: by.id,
      resolved_at: new Date(),
      resolution: JSON.stringify({ kind: edited ? 'replay_edited' : 'replay', replayMessageId: env.messageId }),
    })
    .where('id', '=', id)
    .execute();
  await audit(tx, {
    actorId: by.id,
    tenantId: original.tenantId,
    action: edited ? 'dead_letter.replay_edited' : 'dead_letter.replay',
    targetType: 'dead_letter',
    targetId: String(id),
    detail: edited ? { before: original.payload, after: payload, replayMessageId: env.messageId } : { replayMessageId: env.messageId },
  });
  await logEvent(tx, { env: original, event: 'replayed', queue: row.queue, detail: { replayMessageId: env.messageId, edited } });
  return { messageId: env.messageId };
}

export interface DeadLetterGroup {
  /** Null: Daloy's own messages. */
  partner: SimSystem | null;
  /** Set for sales channels (a brand's own shop); null for the shared warehouse and courier. */
  tenantId: string | null;
  tenantName: string | null;
  open: number;
  /** Open ones that still hold a message to send again. */
  replayable: number;
  newestId: number;
  lastError: string;
  /** The partner's latest call went through, so a replay is likely to work. Null: no calls to judge by. */
  answering: boolean | null;
}

/** Open dead letters, counted per partner connection. */
export async function deadLetterGroups(tx: Tx): Promise<DeadLetterGroup[]> {
  const { rows } = await sql<DeadLetterGroup>`
    with open as (
      select id, partner, case when partner in ('wms', 'carrier') or partner is null then null else tenant_id end as tenant_id,
             envelope is not null as replayable, error
      from dead_letters where status = 'open'
    ), g as (
      select partner, tenant_id, count(*)::int as open, count(*) filter (where replayable)::int as replayable,
             max(id)::int as newest, (array_agg(error order by id desc))[1] as last_error
      from open group by partner, tenant_id
    )
    select g.partner, g.tenant_id as "tenantId", t.name as "tenantName", g.open, g.replayable,
           g.newest as "newestId", g.last_error as "lastError",
           case when c.last_success_at is null and c.last_error_at is null then null
                else coalesce(c.last_success_at, '-infinity') > coalesce(c.last_error_at, '-infinity') end as "answering"
    from g
    left join tenants t on t.id = g.tenant_id
    left join connections c on c.system = g.partner and c.tenant_id is not distinct from g.tenant_id
    order by g.open desc, g.partner nulls last`.execute(tx);
  return rows;
}

export const BULK_LIMIT = 100;

/**
 * Replay a partner's open dead letters as they are, oldest first, up to the newest one the caller
 * saw: anything parked since is left for a fresh look. One transaction, at most BULK_LIMIT.
 */
export async function replayGroup(
  tx: Tx,
  by: SessionUser,
  g: { partner: SimSystem | null; tenantId: string | null; upToId: number },
): Promise<{ replayed: number; remaining: number }> {
  const matching = () => {
    let q = tx
      .selectFrom('dead_letters')
      .where('status', '=', 'open')
      .where('envelope', 'is not', null)
      .where('id', '<=', g.upToId)
      .where(sql<boolean>`partner is not distinct from ${g.partner}::text`);
    if (g.tenantId) q = q.where('tenant_id', '=', g.tenantId);
    return q;
  };
  // Rows someone else is resolving right now are skipped, not waited for.
  const rows = await matching().select('id').orderBy('id').limit(BULK_LIMIT).forUpdate().skipLocked().execute();
  for (const r of rows) await replayDeadLetter(tx, r.id, by);
  const left = await matching().select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow();
  return { replayed: rows.length, remaining: left.n };
}

export async function discardDeadLetter(tx: Tx, id: number, by: SessionUser, reason: string): Promise<void> {
  const row = await claimOpen(tx, id);
  await tx
    .updateTable('dead_letters')
    .set({ status: 'discarded', resolved_by: by.id, resolved_at: new Date(), resolution: JSON.stringify({ kind: 'discard', reason }) })
    .where('id', '=', id)
    .execute();
  await audit(tx, {
    actorId: by.id,
    tenantId: row.tenant_id,
    action: 'dead_letter.discard',
    targetType: 'dead_letter',
    targetId: String(id),
    detail: { reason },
  });
  const env = row.envelope as Envelope | null;
  if (env) await logEvent(tx, { env, event: 'discarded', queue: row.queue, detail: { reason } });
}
