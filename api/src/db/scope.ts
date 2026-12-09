import { sql, type Kysely } from 'kysely';
import type { Tx } from './client.js';
import type { DB } from './schema.js';

export type Scope =
  | { kind: 'system' } // workers, relay, auth lookups
  | { kind: 'staff'; userId: string } // admin, engineer, support
  | { kind: 'client'; userId: string; tenantId: string }
  | { kind: 'apikey'; keyId: string; tenantId: string }; // a brand's /v1 request: RLS as that client

/**
 * Run fn in a transaction whose row-level-security scope is set.
 * The settings are transaction-local, so they never leak to the next
 * user of a pooled connection.
 */
export function withScope<T>(db: Kysely<DB>, scope: Scope, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const userId = scope.kind === 'staff' || scope.kind === 'client' ? scope.userId : '';
  const tenantId = scope.kind === 'client' || scope.kind === 'apikey' ? scope.tenantId : '';
  // An API key acts as its brand's client: same row-level security, no user.
  const dbScope = scope.kind === 'apikey' ? 'client' : scope.kind;
  return db.transaction().execute(async (tx) => {
    await sql`select set_config('daloy.scope', ${dbScope}, true),
                     set_config('daloy.user_id', ${userId}, true),
                     set_config('daloy.tenant_id', ${tenantId}, true)`.execute(tx);
    return fn(tx);
  });
}
