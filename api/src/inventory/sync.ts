import { findConnection, listConnections, markHealth } from '../connections/store.js';
import * as wms from '../connectors/wms.js';
import { withScope } from '../db/scope.js';
import { newEnvelope } from '../messaging/envelope.js';
import { enqueue } from '../messaging/outbox.js';
import { publishEvent } from '../events/publish.js';
import type { PollDeps } from '../inbound/polls.js';

export interface SyncResult {
  tenants: number;
  levels: number;
  pushes: number;
}

/**
 * Inventory sync (spec §6.2): take on-hand stock from the WMS as the truth, then queue a push of
 * each channel SKU whose available stock (on hand − reserved − safety buffer) differs from what
 * that channel was last told. Pushes go through the channel.inventory worker (rate limited).
 */
export async function syncInventory(d: PollDeps, opts: { tenantId?: string } = {}): Promise<SyncResult> {
  const result: SyncResult = { tenants: 0, levels: 0, pushes: 0 };
  const tenants = await withScope(d.db, { kind: 'system' }, (tx) => {
    let q = tx.selectFrom('tenants').select(['id', 'wms_client_code']).where('wms_client_code', 'is not', null);
    if (opts.tenantId) q = q.where('id', '=', opts.tenantId);
    return q.execute();
  });
  for (const t of tenants) {
    await withScope(d.db, { kind: 'system' }, async (tx) => {
      const c = await findConnection(tx, d.secretsKey, 'wms', null);
      const items = await wms.inventory(c, t.wms_client_code!);
      await markHealth(tx, c.id, null);
      const before = new Map(
        (await tx.selectFrom('inventory_levels').select(['warehouse_sku', 'on_hand']).where('tenant_id', '=', t.id).execute()).map((l) => [l.warehouse_sku, l.on_hand]),
      );
      const changed: string[] = [];
      for (const it of items) {
        if (before.get(it.sku) !== it.onHand) changed.push(it.sku);
        await tx
          .insertInto('inventory_levels')
          .values({ tenant_id: t.id, warehouse_sku: it.sku, on_hand: it.onHand, updated_at: new Date() })
          .onConflict((oc) => oc.columns(['tenant_id', 'warehouse_sku']).doUpdateSet({ on_hand: it.onHand, updated_at: new Date() }))
          .execute();
        result.levels++;
      }
      const channels = (await listConnections(tx, d.secretsKey, ['shopify', 'palengke'])).filter((x) => x.tenantId === t.id);
      const levels = await tx.selectFrom('inventory_levels').selectAll().where('tenant_id', '=', t.id).execute();
      const avail = new Map(levels.map((l) => [l.warehouse_sku, Math.max(0, l.on_hand - l.reserved - l.safety_buffer)]));
      // Brands hear about on-hand changes from the warehouse (not every reservation: volume).
      for (const sku of changed) {
        const l = levels.find((x) => x.warehouse_sku === sku);
        if (l) await publishEvent(tx, d.names, { type: 'inventory.changed', tenantId: t.id, data: { sku, onHand: l.on_hand, available: avail.get(sku)! } });
      }
      const maps = await tx.selectFrom('sku_mappings').selectAll().where('tenant_id', '=', t.id).execute();
      for (const ch of channels) {
        const pushed = new Map(
          (await tx.selectFrom('inventory_pushes').select(['channel_sku', 'available']).where('connection_id', '=', ch.id).execute()).map((p) => [p.channel_sku, p.available]),
        );
        // A channel-specific mapping beats the '*' one for the same channel SKU.
        const skus = new Map<string, string>();
        for (const m of maps.filter((m) => m.channel === '*')) skus.set(m.channel_sku, m.warehouse_sku);
        for (const m of maps.filter((m) => m.channel === ch.system)) skus.set(m.channel_sku, m.warehouse_sku);
        for (const [channelSku, warehouseSku] of skus) {
          const available = avail.get(warehouseSku);
          if (available === undefined || pushed.get(channelSku) === available) continue;
          await enqueue(
            tx,
            { exchange: d.names.commands, routingKey: 'channel.inventory' },
            newEnvelope('channel.inventory', { system: ch.system, channelSku, available }, { tenantId: t.id }),
          );
          result.pushes++;
        }
      }
    });
    result.tenants++;
  }
  return result;
}
