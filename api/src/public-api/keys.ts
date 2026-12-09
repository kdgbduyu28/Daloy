import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';

export const API_KEY_PREFIX = 'dly_';

export const hashApiKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

/**
 * A new API key. 256 random bits, so a plain SHA-256 is enough to store it (nothing to brute
 * force), and checking it costs nothing per request, unlike argon2.
 */
export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = API_KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key) };
}

/** Same shape for a key the seed was given (demo keys from the environment). */
export function describeApiKey(key: string): { key: string; prefix: string; hash: string } {
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key) };
}

const USE_RECORD_MS = 60_000;

/** The active key's id and tenant, or null. Runs as system: clients cannot read api_keys. */
export async function resolveApiKey(db: Kysely<DB>, key: string): Promise<{ id: string; tenantId: string } | null> {
  if (!key.startsWith(API_KEY_PREFIX) || key.length > 200) return null;
  return withScope(db, { kind: 'system' }, async (tx) => {
    const row = await tx
      .selectFrom('api_keys')
      .select(['id', 'tenant_id', 'last_used_at'])
      .where('key_hash', '=', hashApiKey(key))
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (!row) return null;
    // Record use at most once a minute, so busy keys do not write on every request.
    if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > USE_RECORD_MS) {
      await tx.updateTable('api_keys').set({ last_used_at: new Date() }).where('id', '=', row.id).execute();
    }
    return { id: row.id, tenantId: row.tenant_id };
  });
}
