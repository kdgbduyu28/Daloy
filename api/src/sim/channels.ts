import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { accountById, type SimAccount } from './accounts.js';
import { createPalengkeOrder, cancelPalengkeOrder } from './palengke/store.js';
import { createShopifyOrder, cancelShopifyOrder } from './shopify/store.js';

/** Synthetic customer: fictional names and addresses only. */
export interface SimCustomer {
  name: string;
  phone: string;
  email: string;
  address: { line1: string; city: string; province: string; postalCode: string; country: 'PH' };
}

export interface ChannelOrderInput {
  lines: { channelSku: string; qty: number }[];
  customer: SimCustomer;
}

export interface SimOrderRef {
  accountId: string;
  system: SimAccount['system'];
  externalId: string;
  number: string;
}

export class SimInputError extends Error {}

export async function loadLines(db: Kysely<DB>, tenant: string, lines: ChannelOrderInput['lines']) {
  if (lines.length === 0) throw new SimInputError('an order needs at least one line');
  const products = await db
    .selectFrom('sim.products')
    .selectAll()
    .where('tenant_slug', '=', tenant)
    .where('channel_sku', 'in', lines.map((l) => l.channelSku))
    .execute();
  return lines.map((l) => {
    const p = products.find((x) => x.channel_sku === l.channelSku);
    if (!p) throw new SimInputError(`unknown SKU ${l.channelSku} for ${tenant}`);
    if (!Number.isInteger(l.qty) || l.qty < 1) throw new SimInputError(`quantity must be a positive integer`);
    return { product: p, qty: l.qty };
  });
}

/** Place an order on a channel simulator, as if a shopper had checked out. */
export async function createChannelOrder(db: Kysely<DB>, accountId: string, input: ChannelOrderInput, now = new Date()): Promise<SimOrderRef> {
  const account = await accountById(db, accountId);
  if (!account) throw new SimInputError(`no simulator account ${accountId}`);
  if (account.system === 'shopify') return createShopifyOrder(db, account, input, now);
  if (account.system === 'palengke') return createPalengkeOrder(db, account, input, now);
  throw new SimInputError(`${account.system} accounts do not take shopper orders`);
}

/** The shopper cancels. Returns false when the order can no longer be cancelled (already fulfilled or shipped). */
export async function cancelChannelOrder(db: Kysely<DB>, accountId: string, externalId: string, now = new Date()): Promise<boolean> {
  const account = await accountById(db, accountId);
  if (!account) throw new SimInputError(`no simulator account ${accountId}`);
  if (account.system === 'shopify') return cancelShopifyOrder(db, account, externalId, now);
  if (account.system === 'palengke') return cancelPalengkeOrder(db, account, externalId, now);
  throw new SimInputError(`${account.system} orders cannot be cancelled by a shopper`);
}
