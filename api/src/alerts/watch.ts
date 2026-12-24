import { sql, type Kysely } from 'kysely';
import type { DB, SimSystem } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { Tx } from '../db/client.js';
import { raiseAlert } from './alerts.js';

/** Not shipped yet. A part-shipped order met its time; a cancelling one no longer has one. */
const UNSHIPPED = ['received', 'on_hold', 'processing', 'needs_attention'] as const;
const LISTED = 5;

interface DueOrder {
  id: string;
  tenant_id: string;
  channel_order_number: string;
  status: string;
  hold_reason: string | null;
}

const describe = (o: DueOrder) => `${o.channel_order_number} (${o.status.replaceAll('_', ' ')}${o.hold_reason ? `: ${o.hold_reason}` : ''})`;

/**
 * Warn when a quarter of an order's time is left and again when it runs out. Each order is
 * reported once per stage, and a brand's orders share one alert: a stopped warehouse makes one
 * alert per check, not one per order.
 */
export async function watchShipTimes(db: Kysely<DB>, now = new Date()): Promise<{ late: number; dueSoon: number }> {
  return withScope(db, { kind: 'system' }, async (tx) => {
    const mark = (stage: 'late' | 'due_soon') => {
      const q = tx.updateTable('orders').set({ ship_alert: stage }).where('status', 'in', UNSHIPPED);
      const due =
        stage === 'late'
          ? q.where('ship_by', '<=', now).where(sql<boolean>`ship_alert is distinct from 'late'`)
          : q.where('ship_by', '>', now).where(sql<boolean>`ship_by - (ship_by - received_at) / 4 <= ${now}`).where('ship_alert', 'is', null);
      return due.returning(['id', 'tenant_id', 'channel_order_number', 'status', 'hold_reason']).execute();
    };
    const late = await mark('late');
    const soon = await mark('due_soon');
    const names = new Map((await tx.selectFrom('tenants').select(['id', 'name']).execute()).map((t) => [t.id, t.name]));
    for (const [orders, kind] of [[late, 'order_late'], [soon, 'order_due_soon']] as const) {
      for (const [tenantId, name] of names) {
        const mine = orders.filter((o) => o.tenant_id === tenantId);
        if (!mine.length) continue;
        const more = mine.length > LISTED ? ` and ${mine.length - LISTED} more` : '';
        const what = `${mine.length} ${name} order${mine.length === 1 ? '' : 's'}`;
        const isLate = kind === 'order_late';
        await raiseAlert(tx, {
          tenantId,
          severity: isLate ? 'critical' : 'warning',
          kind,
          message: `${what} ${isLate ? `${mine.length === 1 ? 'has' : 'have'} passed the ship-by time` : `must ship soon`}: ${mine.slice(0, LISTED).map(describe).join(', ')}${more}`,
          detail: { ...(mine.length === 1 ? { orderId: mine[0]!.id } : {}), orderIds: mine.slice(0, 100).map((o) => o.id) },
        });
      }
    }
    return { late: late.length, dueSoon: soon.length };
  });
}

export const FAILURE_WATCH = {
  windowMin: 30,
  baselineHours: 24,
  /** Too few tries, or one message failing over and over, says nothing about the partner. */
  minAttempts: 5,
  minFailingMessages: 3,
  /** At or above this, always worth an alert. */
  highRate: 0.5,
  /** Below that: at least this much, and double the partner's own usual rate. */
  raisedRate: 0.2,
  /** Say it again only after this long. */
  repeatHours: 2,
} as const;

interface PartnerStats {
  partner: SimSystem;
  tenant_id: string | null;
  attempts: number;
  failures: number;
  failing_messages: number;
  before_attempts: number;
  before_failures: number;
}

async function partnerStats(tx: Tx, now: Date): Promise<PartnerStats[]> {
  const f = FAILURE_WATCH;
  // Calls Daloy makes. Incoming webhooks say nothing about whether the partner answers us.
  const { rows } = await sql<PartnerStats>`
    with calls as (
      select partner, case when partner in ('wms', 'carrier') then null else tenant_id end as tenant_id, message_id,
             event <> 'consumed' as failed, at > ${now}::timestamptz - make_interval(mins => ${f.windowMin}) as recent
      from message_events
      where partner is not null and type <> 'partner.webhook' and event in ('consumed', 'retried', 'parked')
        and at > ${now}::timestamptz - make_interval(hours => ${f.baselineHours}, mins => ${f.windowMin}) and at <= ${now}::timestamptz
    )
    select partner, tenant_id,
           count(*) filter (where recent)::int as attempts,
           count(*) filter (where recent and failed)::int as failures,
           count(distinct message_id) filter (where recent and failed)::int as failing_messages,
           count(*) filter (where not recent)::int as before_attempts,
           count(*) filter (where not recent and failed)::int as before_failures
    from calls group by partner, tenant_id`.execute(tx);
  return rows;
}

export function isFailing(s: Omit<PartnerStats, 'partner' | 'tenant_id'>): boolean {
  const f = FAILURE_WATCH;
  if (s.attempts < f.minAttempts || s.failing_messages < f.minFailingMessages) return false;
  const rate = s.failures / s.attempts;
  const usual = s.before_attempts ? s.before_failures / s.before_attempts : 0;
  return rate >= f.highRate || (rate >= f.raisedRate && rate >= 2 * usual);
}

/** One alert per partner connection when its calls start failing more than usual. */
export async function watchPartnerFailures(db: Kysely<DB>, now = new Date()): Promise<number> {
  return withScope(db, { kind: 'system' }, async (tx) => {
    let raised = 0;
    for (const s of (await partnerStats(tx, now)).filter(isFailing)) {
      const sameTenant = sql<boolean>`tenant_id is not distinct from ${s.tenant_id}::uuid`;
      const recent = await tx
        .selectFrom('alerts')
        .select('id')
        .where('kind', '=', 'partner_failing')
        .where(sql<string>`detail ->> 'partner'`, '=', s.partner)
        .where('created_at', '>', new Date(now.getTime() - FAILURE_WATCH.repeatHours * 3_600_000))
        .where(sameTenant)
        .limit(1)
        .executeTakeFirst();
      if (recent) continue;
      const conn = await tx.selectFrom('connections').select(['id', 'name', 'last_error']).where('system', '=', s.partner).where(sameTenant).executeTakeFirst();
      const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : 'no calls');
      await raiseAlert(tx, {
        tenantId: s.tenant_id,
        severity: s.failures / s.attempts >= FAILURE_WATCH.highRate ? 'critical' : 'warning',
        kind: 'partner_failing',
        message:
          `${conn?.name ?? s.partner}: ${s.failures} of ${s.attempts} calls failed in the last ${FAILURE_WATCH.windowMin} minutes ` +
          `(${pct(s.failures, s.attempts)}; the day before: ${pct(s.before_failures, s.before_attempts)})` +
          (conn?.last_error ? `. Last error: ${conn.last_error.slice(0, 300)}` : ''),
        detail: { partner: s.partner, connectionId: conn?.id, attempts: s.attempts, failures: s.failures },
      });
      raised++;
    }
    return raised;
  });
}
