import { sql, type Kysely } from 'kysely';
import { Agent, fetch as undiciFetch } from 'undici';
import { raiseAlert } from '../alerts/alerts.js';
import { openSecrets } from '../connections/crypto.js';
import type { Tx } from '../db/client.js';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { signatureHeader } from './signing.js';
import { checkWebhookUrl, guardedLookup, type Resolver } from './url-guard.js';

/** Waits after failed attempts 1–5; the 6th failure gives up. */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
/** Given-up deliveries in a row before a subscription is switched off. */
export const DISABLE_AFTER = 20;
const LEASE_MS = 60_000;
const PARALLEL = 5;

export interface DeliverDeps {
  db: Kysely<DB>;
  secretsKey: string;
  allowPrivate: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  resolve?: Resolver;
  timeoutMs?: number;
}

interface Claimed {
  id: number;
  tenant_id: string;
  subscription_id: string;
  attempts: number;
  url: string;
  secret_sealed: string;
  enabled: boolean;
  event_id: string;
  type: string;
  data: unknown;
  created_at: Date;
}

interface Outcome {
  statusCode: number | null;
  error: string | null;
  durationMs: number;
  excerpt: string | null;
}

/**
 * Send due webhook deliveries. Rows are leased in a short transaction (SKIP LOCKED, so two runners
 * never take the same row), sent with no transaction open (a slow brand must not hold a pool
 * connection), then each result is recorded in its own transaction.
 */
export async function deliverDue(d: DeliverDeps, limit = 20): Promise<{ delivered: number; retried: number; failed: number }> {
  const now = d.now?.() ?? new Date();
  const claimed = await withScope(d.db, { kind: 'system' }, async (tx) => {
    const due = await tx
      .selectFrom('webhook_deliveries')
      .select('id')
      .where('status', '=', 'pending')
      .where('next_attempt_at', '<=', now)
      .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', now)]))
      .orderBy('next_attempt_at')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute();
    if (due.length === 0) return [];
    await tx
      .updateTable('webhook_deliveries')
      .set({ lease_until: new Date(now.getTime() + LEASE_MS) })
      .where('id', 'in', due.map((r) => r.id))
      .execute();
    return tx
      .selectFrom('webhook_deliveries as d')
      .innerJoin('webhook_subscriptions as s', 's.id', 'd.subscription_id')
      .innerJoin('api_events as e', 'e.id', 'd.event_id')
      .select(['d.id', 'd.tenant_id', 'd.subscription_id', 'd.attempts', 's.url', 's.secret_sealed', 's.enabled', 'e.id as event_id', 'e.type', 'e.data', 'e.created_at'])
      .where('d.id', 'in', due.map((r) => r.id))
      .execute() as Promise<Claimed[]>;
  });

  const result = { delivered: 0, retried: 0, failed: 0 };
  if (claimed.length === 0) return result;
  const queue = [...claimed];
  // Connections dial only addresses that pass the SSRF check (see guardedLookup).
  const dispatcher = pinnedDispatcher(d);
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const outcome = c.enabled ? await send(d, c, now, dispatcher) : { statusCode: null, error: 'subscription disabled', durationMs: 0, excerpt: null };
      const kind = await record(d, c, outcome, now);
      result[kind]++;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, claimed.length) }, worker));
  } finally {
    await dispatcher.close().catch(() => {});
  }
  return result;
}

/** An HTTP agent whose DNS lookups re-apply the webhook URL guard, so the vetted address is the one dialled. */
export function pinnedDispatcher(d: Pick<DeliverDeps, 'allowPrivate' | 'resolve'>): Agent {
  return new Agent({ connect: { lookup: guardedLookup({ allowPrivate: d.allowPrivate, resolve: d.resolve }) } });
}

async function send(d: DeliverDeps, c: Claimed, now: Date, dispatcher: Agent): Promise<Outcome> {
  const started = Date.now();
  const guard = await checkWebhookUrl(c.url, { allowPrivate: d.allowPrivate, resolve: d.resolve });
  if (!guard.ok) return { statusCode: null, error: `url_not_allowed: ${guard.reason}`, durationMs: 0, excerpt: null };
  const body = JSON.stringify({ id: c.event_id, type: c.type, createdAt: c.created_at.toISOString(), apiVersion: 'v1', data: c.data });
  let secret: string;
  try {
    secret = openSecrets(d.secretsKey, c.secret_sealed).secret!;
  } catch {
    return { statusCode: null, error: 'signing secret cannot be opened', durationMs: 0, excerpt: null };
  }
  try {
    const doFetch = d.fetch ?? (undiciFetch as unknown as typeof fetch);
    const res = await doFetch(c.url, {
      method: 'POST',
      dispatcher,
      redirect: 'manual',
      signal: AbortSignal.timeout(d.timeoutMs ?? 10_000),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Daloy-Webhooks/1',
        'daloy-event-id': c.event_id,
        'daloy-event-type': c.type,
        'daloy-delivery-id': String(c.id),
        'daloy-delivery-attempt': String(c.attempts + 1),
        'daloy-signature': signatureHeader(secret, body, now),
      },
      body,
    } as RequestInit);
    const text = (await res.text().catch(() => '')).slice(0, 500);
    const ok = res.status >= 200 && res.status < 300;
    return { statusCode: res.status, error: ok ? null : res.status >= 300 && res.status < 400 ? 'redirects are not followed' : `HTTP ${res.status}`, durationMs: Date.now() - started, excerpt: text || null };
  } catch (err) {
    const e = err as Error;
    // undici reports connection failures as "fetch failed" with the real reason in `cause`.
    const cause = (e as { cause?: Error }).cause;
    const msg = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : (cause?.message ?? e.message ?? String(err));
    return { statusCode: null, error: msg.slice(0, 500), durationMs: Date.now() - started, excerpt: null };
  }
}

async function record(d: DeliverDeps, c: Claimed, o: Outcome, now: Date): Promise<'delivered' | 'retried' | 'failed'> {
  return withScope(d.db, { kind: 'system' }, async (tx) => {
    await tx
      .insertInto('webhook_attempts')
      .values({ tenant_id: c.tenant_id, delivery_id: c.id, status_code: o.statusCode, error: o.error, duration_ms: o.durationMs, response_excerpt: o.excerpt })
      .execute();
    const attempts = c.attempts + 1;
    const base = { attempts, last_status_code: o.statusCode, last_error: o.error, lease_until: null };
    if (o.statusCode !== null && o.statusCode >= 200 && o.statusCode < 300) {
      await tx.updateTable('webhook_deliveries').set({ ...base, status: 'delivered', delivered_at: now }).where('id', '=', c.id).execute();
      await tx.updateTable('webhook_subscriptions').set({ consecutive_failures: 0 }).where('id', '=', c.subscription_id).execute();
      return 'delivered';
    }
    if (o.statusCode === 410) {
      await tx.updateTable('webhook_deliveries').set({ ...base, status: 'failed' }).where('id', '=', c.id).execute();
      await disable(tx, c, 'endpoint returned 410 Gone');
      return 'failed';
    }
    if (attempts < MAX_ATTEMPTS && c.enabled) {
      await tx
        .updateTable('webhook_deliveries')
        .set({ ...base, next_attempt_at: new Date(now.getTime() + BACKOFF_MS[attempts - 1]!) })
        .where('id', '=', c.id)
        .execute();
      return 'retried';
    }
    await tx.updateTable('webhook_deliveries').set({ ...base, status: 'failed' }).where('id', '=', c.id).execute();
    const sub = await tx
      .updateTable('webhook_subscriptions')
      .set({ consecutive_failures: sql<number>`consecutive_failures + 1` })
      .where('id', '=', c.subscription_id)
      .returning(['consecutive_failures', 'enabled'])
      .executeTakeFirst();
    if (sub && sub.enabled && sub.consecutive_failures >= DISABLE_AFTER) {
      await disable(tx, c, `${DISABLE_AFTER} deliveries in a row failed`);
    }
    return 'failed';
  });
}

async function disable(tx: Tx, c: Claimed, reason: string) {
  await tx.updateTable('webhook_subscriptions').set({ enabled: false, disabled_reason: reason, updated_at: new Date() }).where('id', '=', c.subscription_id).execute();
  await raiseAlert(tx, {
    tenantId: c.tenant_id,
    severity: 'warning',
    kind: 'webhook_disabled',
    message: `Webhook to ${c.url} was switched off: ${reason}`,
    detail: { subscriptionId: c.subscription_id },
  });
}

/**
 * Queue a delivery to be sent again at once, keeping its attempt history. Refused while the
 * subscription is disabled (it would only fail again, or reach an endpoint the brand turned off).
 */
export async function resendDelivery(tx: Tx, deliveryId: number): Promise<'queued' | 'not_found' | 'subscription_disabled'> {
  const d = await tx
    .selectFrom('webhook_deliveries as d')
    .innerJoin('webhook_subscriptions as s', 's.id', 'd.subscription_id')
    .select(['d.id', 's.enabled'])
    .where('d.id', '=', deliveryId)
    .executeTakeFirst();
  if (!d) return 'not_found';
  if (!d.enabled) return 'subscription_disabled';
  await tx.updateTable('webhook_deliveries').set({ status: 'pending', next_attempt_at: new Date(), lease_until: null }).where('id', '=', deliveryId).execute();
  return 'queued';
}
