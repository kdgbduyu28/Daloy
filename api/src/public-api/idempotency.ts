import { createHash } from 'node:crypto';
import type { Tx } from '../db/client.js';
import { ApiError } from './common.js';

/** JSON with object keys sorted, so the same body always hashes the same. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export const requestHash = (method: string, path: string, body: unknown) =>
  createHash('sha256').update(`${method} ${path}\n${canonicalJson(body)}`, 'utf8').digest('hex');

/**
 * Run fn at most once per (tenant, Idempotency-Key), in the caller's transaction.
 *
 * The key row is inserted first: a concurrent request with the same key blocks on that row until
 * the first transaction commits, then sees it and gets the stored response. If the first
 * transaction rolls back, the row goes with it and the retry runs normally.
 */
export async function withIdempotency<T>(
  tx: Tx,
  a: { tenantId: string; key: string; method: string; path: string; body: unknown },
  fn: () => Promise<{ status: number; body: T }>,
): Promise<{ status: number; body: T; replayed: boolean }> {
  const hash = requestHash(a.method, a.path, a.body);
  const inserted = await tx
    .insertInto('idempotency_keys')
    .values({ tenant_id: a.tenantId, key: a.key, method: a.method, path: a.path, request_hash: hash })
    .onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing())
    .returning('key')
    .executeTakeFirst();
  if (!inserted) {
    const prev = await tx
      .selectFrom('idempotency_keys')
      .select(['request_hash', 'status_code', 'response'])
      .where('tenant_id', '=', a.tenantId)
      .where('key', '=', a.key)
      .executeTakeFirstOrThrow();
    if (prev.request_hash !== hash) {
      throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request. Use a new key for a new request.');
    }
    return { status: prev.status_code ?? 200, body: prev.response as T, replayed: true };
  }
  const result = await fn();
  await tx
    .updateTable('idempotency_keys')
    .set({ status_code: result.status, response: JSON.stringify(result.body) })
    .where('tenant_id', '=', a.tenantId)
    .where('key', '=', a.key)
    .execute();
  return { ...result, replayed: false };
}

/** Keys are kept a day; after that the same reference is still refused by the order itself. */
export async function purgeIdempotencyKeys(tx: Tx, olderThanMs = 24 * 3600_000): Promise<number> {
  const r = await tx.deleteFrom('idempotency_keys').where('created_at', '<', new Date(Date.now() - olderThanMs)).executeTakeFirst();
  return Number(r.numDeletedRows);
}
