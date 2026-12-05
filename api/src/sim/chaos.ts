import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { DB, SimSystem } from '../db/schema.js';

export type { SimSystem } from '../db/schema.js';

export interface ChaosSettings {
  latencyMs?: number;
  errorRate?: number;
  rateLimitStorm?: boolean;
  timeoutRate?: number;
  malformedRate?: number;
  duplicateWebhookRate?: number;
  outOfOrderWebhooks?: boolean;
  expiredTokens?: boolean;
  partialShipmentRate?: number;
  rejectSkus?: string[];
  cancelAfterPacking?: boolean;
}

export const MAX_CHAOS_TTL_SECONDS = 3600;
const CACHE_MS = 1000;
const cache = new Map<string, { settings: ChaosSettings; expiresAt: number; fetchedAt: number }>();
const key = (system: SimSystem, accountId: string | null) => `${system}|${accountId ?? ''}`;

export function resetChaosCache(): void {
  cache.clear();
}

/** The active, unexpired chaos for a system (and account, for channel simulators), or {}. */
export async function getChaos(db: Kysely<DB>, system: SimSystem, accountId: string | null, now = new Date()): Promise<ChaosSettings> {
  const k = key(system, accountId);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.fetchedAt < CACHE_MS) return now.getTime() < hit.expiresAt ? hit.settings : {};
  const row = await db
    .selectFrom('sim.chaos')
    .select(['settings', 'expires_at'])
    .where('system', '=', system)
    .where(sql<boolean>`account_id is not distinct from ${accountId}`)
    .executeTakeFirst();
  const entry = row
    ? { settings: row.settings as ChaosSettings, expiresAt: row.expires_at.getTime(), fetchedAt: Date.now() }
    : { settings: {}, expiresAt: 0, fetchedAt: Date.now() };
  cache.set(k, entry);
  return now.getTime() < entry.expiresAt ? entry.settings : {};
}

/** Replace the chaos for a system/account; it expires after ttlSeconds (1–3600). */
export async function setChaos(
  db: Kysely<DB>,
  system: SimSystem,
  accountId: string | null,
  settings: ChaosSettings,
  ttlSeconds = 600,
  now = new Date(),
): Promise<Date> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_CHAOS_TTL_SECONDS) {
    throw new RangeError(`ttlSeconds must be 1–${MAX_CHAOS_TTL_SECONDS}`);
  }
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  await db
    .insertInto('sim.chaos')
    .values({ system, account_id: accountId, settings: JSON.stringify(settings), expires_at: expiresAt })
    .onConflict((oc) =>
      oc.columns(['system', 'account_id']).doUpdateSet({ settings: JSON.stringify(settings), expires_at: expiresAt, created_at: now }),
    )
    .execute();
  cache.delete(key(system, accountId));
  return expiresAt;
}

export async function clearChaos(db: Kysely<DB>, system?: SimSystem, accountId?: string | null): Promise<void> {
  let q = db.deleteFrom('sim.chaos');
  if (system) q = q.where('system', '=', system);
  if (accountId !== undefined) q = q.where(sql<boolean>`account_id is not distinct from ${accountId}`);
  await q.execute();
  cache.clear();
}

export async function listChaos(db: Kysely<DB>, now = new Date()) {
  return db
    .selectFrom('sim.chaos')
    .select(['system', 'account_id as accountId', 'settings', 'expires_at as expiresAt'])
    .where('expires_at', '>', now)
    .orderBy('id')
    .execute();
}

declare module 'fastify' {
  interface FastifyRequest {
    simChaos: ChaosSettings;
  }
}

export interface ChaosOptions {
  random?: () => number;
  speed?: number;
  /** Real milliseconds a "timeout" holds the request before answering 504. */
  timeoutHoldMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MALFORMED = Symbol('malformed');

/**
 * Apply a simulator's chaos to every request of the plugin it is registered in: latency,
 * 429 storms, 500s, timeouts and truncated JSON. Simulator handlers read req.simChaos for the
 * rest (expired tokens, partial shipments, unknown SKUs).
 */
export function registerChaos(
  app: FastifyInstance,
  db: Kysely<DB>,
  system: SimSystem,
  resolveAccountId: (req: FastifyRequest) => Promise<string | null> | string | null,
  opts: ChaosOptions = {},
): void {
  const random = opts.random ?? Math.random;
  const hold = opts.timeoutHoldMs ?? 30_000 / (opts.speed ?? 1);
  app.addHook('onRequest', async (req, reply) => {
    const accountId = await resolveAccountId(req);
    const c = await getChaos(db, system, accountId);
    req.simChaos = c;
    if (c.latencyMs && c.latencyMs > 0) await sleep(Math.min(c.latencyMs, 60_000));
    if (c.rateLimitStorm) return reply.code(429).header('retry-after', '5').send({ error: 'rate_limited' });
    if (c.errorRate && random() < c.errorRate) return reply.code(500).send({ error: 'internal_error' });
    if (c.timeoutRate && random() < c.timeoutRate) {
      await sleep(hold);
      return reply.code(504).send({ error: 'gateway_timeout' });
    }
    if (c.malformedRate && random() < c.malformedRate) (req as unknown as Record<symbol, boolean>)[MALFORMED] = true;
  });
  app.addHook('onSend', async (req, _reply, payload) => {
    if (!(req as unknown as Record<symbol, boolean>)[MALFORMED] || typeof payload !== 'string') return payload;
    return payload.slice(0, Math.max(1, Math.floor(payload.length / 2)));
  });
}
