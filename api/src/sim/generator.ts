import type { Kysely } from 'kysely';
import type { DB, GeneratorNextOrder } from '../db/schema.js';
import { tenantAccount } from './accounts.js';
import { CITIES, FIRST_NAMES, LAST_NAMES, STREETS, TENANT_SLUGS } from '../demo/catalogue.js';
import { createChannelOrder, type SimCustomer, type SimOrderRef } from './channels.js';
import type { SimConfig } from './config.js';
import { createPurchaseOrder } from './retailer/store.js';

export const GENERATOR_INTERVAL_MS = 20_000;
export const HEARTBEAT_WINDOW_MS = 15 * 60_000;

const pick = <T>(xs: readonly T[], random: () => number): T => xs[Math.floor(random() * xs.length)]!;

export function syntheticCustomer(random: () => number): SimCustomer {
  const first = pick(FIRST_NAMES, random);
  const last = pick(LAST_NAMES, random);
  const city = pick(CITIES, random);
  const n = Math.floor(random() * 900) + 100;
  return {
    name: `${first} ${last}`,
    phone: `+63 9${String(Math.floor(random() * 1e9)).padStart(9, '0')}`,
    email: `${first}.${last}${n}@example.test`.toLowerCase(),
    address: { line1: `${n} ${pick(STREETS, random)}`, city: city.city, province: city.province, postalCode: city.postalCode, country: 'PH' },
  };
}

/** Place one demo order on a channel: Shopify 50%, Palengke 35%, Sari Retail 15%. */
export async function generateOrder(db: Kysely<DB>, now: Date, random: () => number = Math.random, forced: GeneratorNextOrder | null = null): Promise<SimOrderRef> {
  const r = random();
  const system = forced?.system ?? (r < 0.5 ? 'shopify' : r < 0.85 ? 'palengke' : 'retailer');
  const tenant = forced?.tenant ?? pick(TENANT_SLUGS, random);
  const account = await tenantAccount(db, system, tenant);
  if (!account) throw new Error(`no ${system} simulator account for ${tenant}; run the seed`);

  const products = await db.selectFrom('sim.products').selectAll().where('tenant_slug', '=', tenant).orderBy('id').execute();
  const shuffled = [...products].sort(() => random() - 0.5);
  const forcedProduct = forced?.warehouseSku ? products.find((p) => p.warehouse_sku === forced.warehouseSku) : undefined;
  const count = 1 + Math.floor(random() * 3);
  const chosen = [...(forcedProduct ? [forcedProduct] : []), ...shuffled.filter((p) => p !== forcedProduct)].slice(0, count);
  const retail = system === 'retailer';
  const lines = chosen.map((p) => ({ channelSku: p.channel_sku, qty: retail ? 6 + Math.floor(random() * 19) : 1 + Math.floor(random() * 2) }));

  if (retail) return createPurchaseOrder(db, account.id, lines, now, Math.floor(random() * 4));
  return createChannelOrder(db, account.id, { lines, customer: syntheticCustomer(random) }, now);
}

/**
 * Place an order if the generator is on, someone sent a heartbeat in the last 15 minutes and the
 * last order was at least 20 s (÷ SIM_SPEED) ago. The slot is claimed in one transaction, so two
 * processes never both place an order for the same slot.
 */
export async function generatorTick(
  db: Kysely<DB>,
  now: Date,
  cfg: Pick<SimConfig, 'generator' | 'speed'>,
  random: () => number = Math.random,
): Promise<SimOrderRef | null> {
  if (cfg.generator !== 'on') return null;
  const claim = await db.transaction().execute(async (tx) => {
    const s = await tx.selectFrom('sim.generator_state').selectAll().where('id', '=', 1).forUpdate().executeTakeFirst();
    if (!s?.last_heartbeat_at || now.getTime() - s.last_heartbeat_at.getTime() > HEARTBEAT_WINDOW_MS) return null;
    if (s.last_order_at && now.getTime() - s.last_order_at.getTime() < GENERATOR_INTERVAL_MS / cfg.speed) return null;
    await tx.updateTable('sim.generator_state').set({ last_order_at: now, next_order: null }).where('id', '=', 1).execute();
    return { forced: s.next_order };
  });
  if (!claim) return null;
  return generateOrder(db, now, random, claim.forced);
}

export async function heartbeat(db: Kysely<DB>, now = new Date()): Promise<void> {
  await db.updateTable('sim.generator_state').set({ last_heartbeat_at: now }).where('id', '=', 1).execute();
}
