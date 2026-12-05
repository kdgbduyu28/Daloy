import { sql, type Kysely, type Selectable } from 'kysely';
import type { DB, SimWmsOrdersTable, WmsLine, WmsPacked } from '../../db/schema.js';
import { sharedAccount } from '../accounts.js';
import { tenantForClientCode } from '../../demo/catalogue.js';
import { cancelChannelOrder } from '../channels.js';
import { clearChaos, getChaos, type ChaosSettings } from '../chaos.js';
import { simSignatureHeaders } from '../signing.js';
import { enqueueWebhook } from '../webhooks.js';

export type WmsOrder = Selectable<SimWmsOrdersTable>;

export class WmsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface CreateWmsOrder {
  clientCode: string;
  externalRef: string;
  channelOrderNumber?: string;
  lines: WmsLine[];
  shipTo: Record<string, unknown>;
}

const after = (now: Date, minutes: number, speed: number) => new Date(now.getTime() + (minutes * 60_000) / speed);
/** Minutes a status lasts before the warehouse moves on (divided by SIM_SPEED). */
export const WMS_STEP_MINUTES = { accepted: 1, picking: 2, labelled: 1 } as const;

export function toWmsView(o: WmsOrder) {
  return {
    id: o.id,
    clientCode: o.client_code,
    externalRef: o.external_ref,
    channelOrderNumber: o.channel_order_number,
    status: o.status,
    lines: o.lines,
    shipTo: o.ship_to,
    packed: o.packed,
    label: o.label,
    createdAt: o.created_at.toISOString(),
    updatedAt: o.updated_at.toISOString(),
  };
}

class Exists extends Error {}

/** Accept an order and reserve its stock, or return the existing order for the same externalRef. */
export async function createWmsOrder(
  db: Kysely<DB>,
  input: CreateWmsOrder,
  chaos: ChaosSettings,
  now: Date,
  speed: number,
): Promise<{ order: WmsOrder; created: boolean }> {
  if (!tenantForClientCode(input.clientCode)) throw new WmsError(400, 'unknown_client_code');
  if (new Set(input.lines.map((l) => l.sku)).size !== input.lines.length) throw new WmsError(400, 'duplicate_sku');
  const existing = () =>
    db
      .selectFrom('sim.wms_orders')
      .selectAll()
      .where('client_code', '=', input.clientCode)
      .where('external_ref', '=', input.externalRef)
      .executeTakeFirst();
  const found = await existing();
  if (found) return { order: found, created: false };

  try {
    const order = await db.transaction().execute(async (tx) => {
      const known = await tx
        .selectFrom('sim.inventory')
        .select('warehouse_sku')
        .where('client_code', '=', input.clientCode)
        .where('warehouse_sku', 'in', input.lines.map((l) => l.sku))
        .execute();
      const rejected = new Set(chaos.rejectSkus ?? []);
      const unknown = input.lines.map((l) => l.sku).filter((s) => rejected.has(s) || !known.some((k) => k.warehouse_sku === s));
      if (unknown.length) throw new WmsError(422, 'unknown_sku', { skus: unknown });

      const short: string[] = [];
      for (const l of input.lines) {
        const r = await tx
          .updateTable('sim.inventory')
          .set({ reserved: sql`reserved + ${l.qty}` })
          .where('client_code', '=', input.clientCode)
          .where('warehouse_sku', '=', l.sku)
          .where(sql<boolean>`on_hand - reserved >= ${l.qty}`)
          .returning('warehouse_sku')
          .executeTakeFirst();
        if (!r) short.push(l.sku);
      }
      if (short.length) throw new WmsError(422, 'insufficient_stock', { skus: short });

      const row = await tx
        .insertInto('sim.wms_orders')
        .values({
          client_code: input.clientCode,
          external_ref: input.externalRef,
          channel_order_number: input.channelOrderNumber ?? null,
          lines: JSON.stringify(input.lines),
          ship_to: JSON.stringify(input.shipTo),
          status: 'accepted',
          next_step_at: after(now, WMS_STEP_MINUTES.accepted, speed),
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) => oc.columns(['client_code', 'external_ref']).doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new Exists(); // a concurrent create won: undo our reservation
      return row;
    });
    return { order, created: true };
  } catch (err) {
    if (err instanceof Exists) return { order: (await existing())!, created: false };
    throw err;
  }
}

async function release(db: Kysely<DB>, clientCode: string, lines: WmsLine[], shipped: WmsLine[] | null) {
  for (const l of lines) {
    const out = shipped?.find((s) => s.sku === l.sku)?.qty ?? 0;
    await db
      .updateTable('sim.inventory')
      .set({ reserved: sql`greatest(reserved - ${l.qty}, 0)`, on_hand: sql`greatest(on_hand - ${out}, 0)` })
      .where('client_code', '=', clientCode)
      .where('warehouse_sku', '=', l.sku)
      .execute();
  }
}

/** Cancel unless shipped. Releases the reservation. Idempotent. */
export async function cancelWmsOrder(db: Kysely<DB>, id: string, now: Date): Promise<WmsOrder> {
  const cancelled = await db.transaction().execute(async (tx) => {
    const row = await tx
      .updateTable('sim.wms_orders')
      .set({ status: 'cancelled', next_step_at: null, updated_at: now })
      .where('id', '=', id)
      .where('status', 'in', ['accepted', 'picking', 'packed', 'labelled'])
      .returningAll()
      .executeTakeFirst();
    if (row) await release(tx, row.client_code, row.lines, null);
    return row;
  });
  if (cancelled) return cancelled;
  const o = await db.selectFrom('sim.wms_orders').selectAll().where('id', '=', id).executeTakeFirst();
  if (!o) throw new WmsError(404, 'not_found');
  if (o.status === 'shipped') throw new WmsError(409, 'already_shipped');
  return o; // already cancelled
}

export async function labelWmsOrder(db: Kysely<DB>, id: string, label: { trackingNumber: string; labelUrl: string }, now: Date, speed: number): Promise<WmsOrder> {
  const row = await db
    .updateTable('sim.wms_orders')
    .set({ status: 'labelled', label: JSON.stringify(label), next_step_at: after(now, WMS_STEP_MINUTES.labelled, speed), updated_at: now })
    .where('id', '=', id)
    .where('status', '=', 'packed')
    .returningAll()
    .executeTakeFirst();
  if (row) return row;
  const o = await db.selectFrom('sim.wms_orders').select('status').where('id', '=', id).executeTakeFirst();
  if (!o) throw new WmsError(404, 'not_found');
  throw new WmsError(409, 'invalid_state', { status: o.status });
}

async function notify(db: Kysely<DB>, event: 'order.packed' | 'order.shipped', o: WmsOrder, data: unknown, now: Date) {
  const account = await sharedAccount(db, 'wms');
  if (!account.webhook_url) return;
  const body = JSON.stringify({
    event,
    orderId: o.id,
    externalRef: o.external_ref,
    clientCode: o.client_code,
    channelOrderNumber: o.channel_order_number,
    at: now.toISOString(),
    data,
  });
  await enqueueWebhook(
    db,
    {
      accountId: account.id,
      system: 'wms',
      topic: event,
      url: account.webhook_url,
      body,
      headers: { 'content-type': 'application/json', ...simSignatureHeaders(account.credentials.webhookSecret!, body, now) },
    },
    now,
  );
}

async function pack(db: Kysely<DB>, o: WmsOrder, chaos: ChaosSettings, random: () => number): Promise<WmsPacked> {
  const weights = await db
    .selectFrom('sim.inventory')
    .select(['warehouse_sku', 'weight_grams'])
    .where('client_code', '=', o.client_code)
    .where('warehouse_sku', 'in', o.lines.map((l) => l.sku))
    .execute();
  const lines = o.lines.map((l) => ({ ...l }));
  const backordered: WmsLine[] = [];
  const units = lines.reduce((s, l) => s + l.qty, 0);
  if (chaos.partialShipmentRate && random() < chaos.partialShipmentRate && units > 1) {
    const first = lines[0]!;
    const short = Math.max(1, Math.ceil(first.qty / 2));
    first.qty -= short;
    backordered.push({ sku: first.sku, qty: short });
  }
  const packedLines = lines.filter((l) => l.qty > 0);
  const packedUnits = packedLines.reduce((s, l) => s + l.qty, 0);
  const weightGrams = 150 + packedLines.reduce((s, l) => s + l.qty * (weights.find((w) => w.warehouse_sku === l.sku)?.weight_grams ?? 300), 0);
  return { weightGrams, dims: { lengthCm: 30, widthCm: 20, heightCm: Math.min(60, 5 + packedUnits * 3) }, lines: packedLines, backordered };
}

/** "Customer cancels after packing": cancel the channel order this warehouse order came from. */
async function maybeCancelAtChannel(db: Kysely<DB>, o: WmsOrder, now: Date) {
  if (!o.channel_order_number) return;
  const tenant = tenantForClientCode(o.client_code);
  const channelOrder = await db
    .selectFrom('sim.orders')
    .innerJoin('sim.accounts', 'sim.accounts.id', 'sim.orders.account_id')
    .select(['sim.orders.external_id', 'sim.accounts.id as accountId', 'sim.accounts.system'])
    .where('sim.orders.number', '=', o.channel_order_number)
    .where('sim.accounts.tenant_slug', '=', tenant)
    .executeTakeFirst();
  if (!channelOrder) return;
  const chaos = await getChaos(db, channelOrder.system, channelOrder.accountId, now);
  if (!chaos.cancelAfterPacking) return;
  await clearChaos(db, channelOrder.system, channelOrder.accountId); // one order per scenario
  await cancelChannelOrder(db, channelOrder.accountId, channelOrder.external_id, now);
}

/** Move due warehouse orders one step: accepted → picking → packed; labelled → shipped. */
export async function wmsTick(db: Kysely<DB>, now: Date, opts: { speed?: number; random?: () => number } = {}): Promise<number> {
  const speed = opts.speed ?? 1;
  const random = opts.random ?? Math.random;
  const due = await db
    .selectFrom('sim.wms_orders')
    .selectAll()
    .where('next_step_at', '<=', now)
    .where('status', 'in', ['accepted', 'picking', 'labelled'])
    .orderBy('next_step_at')
    .limit(100)
    .execute();
  if (due.length === 0) return 0;
  const chaos = await getChaos(db, 'wms', null, now);
  let moved = 0;
  for (const o of due) {
    if (o.status === 'accepted') {
      const r = await db
        .updateTable('sim.wms_orders')
        .set({ status: 'picking', next_step_at: after(now, WMS_STEP_MINUTES.picking, speed), updated_at: now })
        .where('id', '=', o.id)
        .where('status', '=', 'accepted')
        .returning('id')
        .executeTakeFirst();
      if (r) moved++;
    } else if (o.status === 'picking') {
      const packed = await pack(db, o, chaos, random);
      const row = await db.transaction().execute(async (tx) => {
        const r = await tx
          .updateTable('sim.wms_orders')
          .set({ status: 'packed', packed: JSON.stringify(packed), next_step_at: null, updated_at: now })
          .where('id', '=', o.id)
          .where('status', '=', 'picking')
          .returningAll()
          .executeTakeFirst();
        if (r) await notify(tx, 'order.packed', r, { packed }, now);
        return r;
      });
      if (row) {
        moved++;
        await maybeCancelAtChannel(db, row, now);
      }
    } else if (o.status === 'labelled') {
      const ok = await db.transaction().execute(async (tx) => {
        const r = await tx
          .updateTable('sim.wms_orders')
          .set({ status: 'shipped', next_step_at: null, updated_at: now })
          .where('id', '=', o.id)
          .where('status', '=', 'labelled')
          .returningAll()
          .executeTakeFirst();
        if (!r) return false;
        await release(tx, r.client_code, r.lines, r.packed?.lines ?? r.lines);
        await notify(tx, 'order.shipped', r, { trackingNumber: r.label?.trackingNumber, packed: r.packed }, now);
        return true;
      });
      if (ok) moved++;
    }
  }
  return moved;
}
