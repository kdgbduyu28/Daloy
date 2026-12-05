import { sql } from 'kysely';
import type { Tx } from '../db/client.js';

export interface StockLine {
  warehouseSku: string;
  qty: number;
}

/** Merge repeated SKUs and sort, so locks are always taken in the same order (no deadlocks). */
function merge(lines: StockLine[]): StockLine[] {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.warehouseSku, (m.get(l.warehouseSku) ?? 0) + l.qty);
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([warehouseSku, qty]) => ({ warehouseSku, qty }));
}

/**
 * Reserve stock for every line or for none. Idempotent per order: an order that already holds
 * reservations is reported as reserved.
 */
export async function reserve(tx: Tx, tenantId: string, orderId: string, lines: StockLine[]): Promise<{ ok: true } | { ok: false; short: string[] }> {
  const existing = await tx.selectFrom('inventory_reservations').select('id').where('order_id', '=', orderId).limit(1).executeTakeFirst();
  if (existing) return { ok: true };
  const wanted = merge(lines);
  const levels = await tx
    .selectFrom('inventory_levels')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('warehouse_sku', 'in', wanted.map((l) => l.warehouseSku))
    .orderBy('warehouse_sku')
    .forUpdate()
    .execute();
  const short = wanted
    .filter((l) => {
      const lv = levels.find((x) => x.warehouse_sku === l.warehouseSku);
      return !lv || lv.on_hand - lv.reserved - lv.safety_buffer < l.qty;
    })
    .map((l) => l.warehouseSku);
  if (short.length) return { ok: false, short };
  for (const l of wanted) {
    await tx
      .updateTable('inventory_levels')
      .set({ reserved: sql`reserved + ${l.qty}`, updated_at: sql`now()` })
      .where('tenant_id', '=', tenantId)
      .where('warehouse_sku', '=', l.warehouseSku)
      .execute();
    await tx.insertInto('inventory_reservations').values({ tenant_id: tenantId, order_id: orderId, warehouse_sku: l.warehouseSku, qty: l.qty }).execute();
  }
  return { ok: true };
}

/** Shipped units leave the warehouse: out of on_hand and out of the reservation. */
export async function consume(tx: Tx, tenantId: string, orderId: string, lines: StockLine[]): Promise<void> {
  for (const l of merge(lines)) {
    const r = await tx
      .selectFrom('inventory_reservations')
      .selectAll()
      .where('order_id', '=', orderId)
      .where('warehouse_sku', '=', l.warehouseSku)
      .where('status', '=', 'held')
      .forUpdate()
      .executeTakeFirst();
    const take = r ? Math.min(l.qty, r.qty - r.consumed) : 0;
    if (r && take > 0) {
      await tx
        .updateTable('inventory_reservations')
        .set({ consumed: r.consumed + take, status: r.consumed + take >= r.qty ? 'consumed' : 'held', updated_at: sql`now()` })
        .where('id', '=', r.id)
        .execute();
    }
    await tx
      .updateTable('inventory_levels')
      .set({ on_hand: sql`greatest(on_hand - ${l.qty}, 0)`, reserved: sql`greatest(reserved - ${take}, 0)`, updated_at: sql`now()` })
      .where('tenant_id', '=', tenantId)
      .where('warehouse_sku', '=', l.warehouseSku)
      .execute();
  }
}

/** Give back whatever the order still holds. Idempotent. */
export async function release(tx: Tx, tenantId: string, orderId: string): Promise<number> {
  const held = await tx
    .selectFrom('inventory_reservations')
    .selectAll()
    .where('order_id', '=', orderId)
    .where('status', '=', 'held')
    .orderBy('warehouse_sku')
    .forUpdate()
    .execute();
  let units = 0;
  for (const r of held) {
    const back = r.qty - r.consumed;
    units += back;
    await tx
      .updateTable('inventory_levels')
      .set({ reserved: sql`greatest(reserved - ${back}, 0)`, updated_at: sql`now()` })
      .where('tenant_id', '=', tenantId)
      .where('warehouse_sku', '=', r.warehouse_sku)
      .execute();
    await tx.updateTable('inventory_reservations').set({ status: 'released', updated_at: sql`now()` }).where('id', '=', r.id).execute();
  }
  return units;
}
