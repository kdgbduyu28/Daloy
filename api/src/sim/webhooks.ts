import { sql, type Kysely } from 'kysely';
import type { DB, SimSystem } from '../db/schema.js';
import { getChaos } from './chaos.js';
import { simSignatureHeaders } from './signing.js';

export interface WebhookToSend {
  accountId: string | null;
  system: SimSystem;
  topic: string;
  url: string;
  body: string;
  headers: Record<string, string>;
}

/** Retry delays after attempts 1–4; the 5th failure marks the delivery failed. */
export const WEBHOOK_RETRY_MS = [10_000, 60_000, 300_000, 1_800_000];
export const WEBHOOK_MAX_ATTEMPTS = 5;
/** A claimed batch is invisible to other dispatchers for this long. */
const LEASE_MS = 60_000;

export async function enqueueWebhook(db: Kysely<DB>, d: WebhookToSend, now = new Date()): Promise<void> {
  await db
    .insertInto('sim.webhook_deliveries')
    .values({
      account_id: d.accountId,
      system: d.system,
      topic: d.topic,
      url: d.url,
      headers: JSON.stringify(d.headers),
      body: d.body,
      next_attempt_at: now,
    })
    .execute();
}

export interface DispatchOptions {
  fetchImpl?: typeof fetch;
  random?: () => number;
  limit?: number;
  speed?: number;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function post(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: string, timeoutMs: number) {
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer().catch(() => undefined);
    return { ok: res.ok, status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    const e = err as Error;
    return { ok: false, status: null, error: e.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : e.message };
  }
}

/**
 * Send the webhooks that are due. Rows are claimed with a lease first, so the HTTP calls run
 * outside any transaction, concurrently: one slow target never holds up the rest.
 */
export async function dispatchDue(db: Kysely<DB>, now: Date, opts: DispatchOptions = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const random = opts.random ?? Math.random;
  const speed = opts.speed ?? 1;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const leaseUntil = new Date(now.getTime() + LEASE_MS);

  const claimed = await db
    .updateTable('sim.webhook_deliveries')
    .set({ next_attempt_at: leaseUntil })
    .where(
      'id',
      'in',
      db
        .selectFrom('sim.webhook_deliveries')
        .select('id')
        .where('status', '=', 'pending')
        .where('next_attempt_at', '<=', now)
        .orderBy('next_attempt_at')
        .orderBy('id')
        .limit(opts.limit ?? 20)
        .forUpdate()
        .skipLocked(),
    )
    .returningAll()
    .execute();

  // X-Sim-* signatures carry a timestamp receivers check for freshness, so a retry is re-signed
  // now rather than sent with the timestamp of its first attempt.
  const accountIds = [...new Set(claimed.filter((r) => r.headers['x-sim-timestamp'] && r.account_id).map((r) => r.account_id!))];
  const secrets = new Map(
    accountIds.length
      ? (await db.selectFrom('sim.accounts').select(['id', 'credentials']).where('id', 'in', accountIds).execute()).map((a) => [a.id, a.credentials.webhookSecret])
      : [],
  );
  for (const row of claimed) {
    const secret = row.account_id ? secrets.get(row.account_id) : undefined;
    if (secret && row.headers['x-sim-timestamp']) row.headers = { ...row.headers, ...simSignatureHeaders(secret, row.body, now) };
  }

  const withChaos = await Promise.all(claimed.map(async (row) => ({ row, chaos: await getChaos(db, row.system, row.account_id) })));
  if (withChaos.some((w) => w.chaos.outOfOrderWebhooks)) {
    for (let i = withChaos.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [withChaos[i], withChaos[j]] = [withChaos[j]!, withChaos[i]!];
    }
  }

  const result = { delivered: 0, failed: 0, retried: 0 };
  await Promise.allSettled(
    withChaos.map(async ({ row, chaos }) => {
      if (chaos.outOfOrderWebhooks) await sleep(Math.floor(random() * 2000));
      const r = await post(fetchImpl, row.url, row.headers, row.body, timeoutMs);
      if (r.ok && chaos.duplicateWebhookRate && random() < chaos.duplicateWebhookRate) {
        await post(fetchImpl, row.url, row.headers, row.body, timeoutMs);
      }
      const attempts = row.attempts + 1;
      if (r.ok) {
        result.delivered++;
        await db
          .updateTable('sim.webhook_deliveries')
          .set({ status: 'delivered', attempts, last_status: r.status, last_error: null })
          .where('id', '=', row.id)
          .execute();
        return;
      }
      const giveUp = attempts >= WEBHOOK_MAX_ATTEMPTS;
      if (giveUp) result.failed++;
      else result.retried++;
      const delay = (WEBHOOK_RETRY_MS[attempts - 1] ?? WEBHOOK_RETRY_MS.at(-1)!) / speed;
      await db
        .updateTable('sim.webhook_deliveries')
        .set({
          status: giveUp ? 'failed' : 'pending',
          attempts,
          last_status: r.status,
          last_error: r.error,
          next_attempt_at: new Date(now.getTime() + delay),
        })
        .where('id', '=', row.id)
        .execute();
    }),
  );
  return result;
}

export async function webhookCounts(db: Kysely<DB>) {
  const rows = await db
    .selectFrom('sim.webhook_deliveries')
    .select(['status', sql<number>`count(*)::int`.as('n')])
    .groupBy('status')
    .execute();
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  return { pending: by.pending ?? 0, delivered: by.delivered ?? 0, failed: by.failed ?? 0 };
}
