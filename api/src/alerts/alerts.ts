import type { Kysely } from 'kysely';
import type { Tx } from '../db/client.js';
import type { AlertSeverity, DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';

export interface NewAlert {
  tenantId?: string | null;
  severity: AlertSeverity;
  kind: string;
  message: string;
  detail?: Record<string, unknown>;
}

/** Raise an alert in the caller's transaction (so it exists only if the cause committed). */
export async function raiseAlert(tx: Tx, a: NewAlert): Promise<void> {
  await tx
    .insertInto('alerts')
    .values({ tenant_id: a.tenantId ?? null, severity: a.severity, kind: a.kind, message: a.message.slice(0, 1000), detail: JSON.stringify(a.detail ?? {}) })
    .execute();
}

const ICON: Record<AlertSeverity, string> = { info: 'ℹ️', warning: '⚠️', critical: '🚨' };

/**
 * Send unsent alerts to a Slack incoming webhook. Marked sent before the post: an alert can be
 * lost if Slack is down, but never posted twice; the in-app list has every alert either way.
 */
export async function flushAlertsToSlack(db: Kysely<DB>, url: string, fetchImpl: typeof fetch = fetch, limit = 20): Promise<number> {
  const batch = await withScope(db, { kind: 'system' }, async (tx) =>
    tx
      .updateTable('alerts')
      .set({ sent_at: new Date() })
      .where('id', 'in', tx.selectFrom('alerts').select('id').where('sent_at', 'is', null).orderBy('id').limit(limit).forUpdate().skipLocked())
      .returning(['id', 'severity', 'kind', 'message'])
      .execute(),
  );
  for (const a of batch) {
    await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `${ICON[a.severity]} *${a.kind}*: ${a.message}` }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  }
  return batch.length;
}
