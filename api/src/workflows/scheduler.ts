import { sql, type Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { newEnvelope } from '../messaging/envelope.js';
import { enqueue } from '../messaging/outbox.js';
import type { TopologyNames } from '../messaging/topology.js';
import { eventRoutingKey } from './contract.js';

/**
 * Turn passed deadlines into workflow.timeout events. Each deadline is claimed once (skip locked,
 * then cleared) and the event goes through the outbox like any other.
 */
export async function scanDeadlines(db: Kysely<DB>, names: TopologyNames, now = new Date(), limit = 100): Promise<number> {
  return withScope(db, { kind: 'system' }, async (tx) => {
    const due = await tx
      .selectFrom('workflow_runs')
      .select(['id', 'tenant_id', 'subject_id', 'state', 'current_step', 'step_attempt', 'comp_queue', sql<boolean>`coalesce((context ->> '$comp')::boolean, false)`.as('comp')])
      .where('deadline_at', '<=', now)
      .where('state', 'in', ['running', 'cancelling'])
      .orderBy('deadline_at')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute();
    for (const r of due) {
      const compensating = r.state === 'cancelling' && r.comp;
      const payload = { runId: r.id, step: compensating ? r.comp_queue[0] : r.current_step, attempt: r.step_attempt, kind: compensating ? 'compensation' : 'forward' };
      await enqueue(
        tx,
        { exchange: names.events, routingKey: eventRoutingKey('workflow.timeout', r.tenant_id) },
        newEnvelope('workflow.timeout', payload, { correlationId: r.subject_id, tenantId: r.tenant_id }),
      );
      await tx.updateTable('workflow_runs').set({ deadline_at: null }).where('id', '=', r.id).execute();
    }
    return due.length;
  });
}

export function startScheduler(db: Kysely<DB>, names: TopologyNames, opts: { intervalMs?: number; onError?: (err: unknown) => void } = {}) {
  const intervalMs = opts.intervalMs ?? 5000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> = Promise.resolve();
  const loop = () => {
    if (stopped) return;
    running = scanDeadlines(db, names)
      .then(() => undefined, (err: unknown) => opts.onError?.(err))
      .finally(() => {
        if (!stopped) timer = setTimeout(loop, intervalMs);
      });
  };
  timer = setTimeout(loop, intervalMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
