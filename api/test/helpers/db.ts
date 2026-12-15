import { testConfig } from './config.js';
import { sql, type Kysely } from 'kysely';
import { createDb } from '../../src/db/client.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { seed } from '../../src/db/seed.js';
import { resetChaosCache } from '../../src/sim/chaos.js';
import { resetRateLimits } from '../../src/sim/rate-limit.js';
import { requireEnv } from './config.js';

export const TEST_PASSWORD = 'test-password-123';

/** Connection as daloy_app: row-level security applies. */
export function appDb(): Kysely<DB> {
  return createDb(requireEnv('TEST_DATABASE_URL'));
}

/** Connection as daloy_owner, for truncating between tests. */
export function ownerDb(): Kysely<DB> {
  return createDb(requireEnv('TEST_MIGRATION_DATABASE_URL'));
}

export async function resetDb(owner: Kysely<DB>): Promise<void> {
  const { rows } = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = 'public' and tablename <> 'schema_migrations'`.execute(owner);
  const sim = await sql<{ tablename: string }>`select tablename from pg_tables where schemaname = 'sim'`.execute(owner);
  resetChaosCache();
  resetRateLimits();
  const list = [...rows.map((r) => `"${r.tablename}"`), ...sim.rows.map((r) => `sim."${r.tablename}"`)].join(', ');
  if (!list) return;
  await sql.raw(`truncate ${list} restart identity cascade`).execute(owner);
}

export interface SeedIds {
  tenants: Record<'kape-tayo' | 'banig-home' | 'lakad', string>;
  users: Record<'admin' | 'engineer' | 'support' | 'kape' | 'banig' | 'lakad', string>;
  /** Plaintext demo API keys (only their hashes are in the database). */
  apiKeys: Record<'kape-tayo' | 'banig-home' | 'lakad', string>;
}

export const TEST_API_KEYS = {
  'kape-tayo': 'dly_test_kape_tayo_0000000000000000000000000000',
  'banig-home': 'dly_test_banig_home_000000000000000000000000000',
  lakad: 'dly_test_lakad_00000000000000000000000000000000',
} as const;

/** Truncate, seed, and return the ids tests refer to. */
export async function resetAndSeed(owner: Kysely<DB>, db: Kysely<DB>): Promise<SeedIds> {
  await resetDb(owner);
  await seed(db, TEST_PASSWORD, { secretsKey: testConfig().secretsKey, apiKeys: TEST_API_KEYS });
  return withScope(db, { kind: 'system' }, async (tx) => {
    const tenants = await tx.selectFrom('tenants').select(['id', 'slug']).execute();
    const users = await tx.selectFrom('users').select(['id', 'email']).execute();
    const t = (slug: string) => tenants.find((r) => r.slug === slug)!.id;
    const u = (email: string) => users.find((r) => r.email === email)!.id;
    return {
      tenants: { 'kape-tayo': t('kape-tayo'), 'banig-home': t('banig-home'), lakad: t('lakad') },
      users: {
        admin: u('admin@pantalan.test'),
        engineer: u('engineer@pantalan.test'),
        support: u('support@pantalan.test'),
        kape: u('client@kapetayo.test'),
        banig: u('client@banighome.test'),
        lakad: u('client@lakad.test'),
      },
      apiKeys: { ...TEST_API_KEYS },
    };
  });
}
