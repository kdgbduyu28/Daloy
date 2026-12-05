import { sql, type Kysely, type Selectable } from 'kysely';
import type { DB, SimAccountsTable, SimSystem } from '../db/schema.js';

export type SimAccount = Selectable<SimAccountsTable>;

export function accountById(db: Kysely<DB>, id: string): Promise<SimAccount | undefined> {
  return db.selectFrom('sim.accounts').selectAll().where('id', '=', id).executeTakeFirst();
}

/** Find an account by one of its credential fields (shop domain, shop id, username, API key). */
export function accountByCredential(db: Kysely<DB>, system: SimSystem, field: string, value: string): Promise<SimAccount | undefined> {
  return db
    .selectFrom('sim.accounts')
    .selectAll()
    .where('system', '=', system)
    .where(sql<string>`credentials ->> ${field}`, '=', value)
    .executeTakeFirst();
}

export function tenantAccount(db: Kysely<DB>, system: SimSystem, tenant: string): Promise<SimAccount | undefined> {
  return db.selectFrom('sim.accounts').selectAll().where('system', '=', system).where('tenant_slug', '=', tenant).executeTakeFirst();
}

export async function sharedAccount(db: Kysely<DB>, system: 'wms' | 'carrier'): Promise<SimAccount> {
  const a = await db.selectFrom('sim.accounts').selectAll().where('system', '=', system).where('tenant_slug', 'is', null).executeTakeFirst();
  if (!a) throw new Error(`no ${system} simulator account; run the seed`);
  return a;
}

export async function nextOrderNumber(db: Kysely<DB>): Promise<number> {
  const { rows } = await sql<{ n: string }>`select nextval('sim.order_seq') as n`.execute(db);
  return Number(rows[0]!.n);
}

export const money = (minor: number) => (minor / 100).toFixed(2);
