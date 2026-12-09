import { PUBLIC_EVENTS } from '../../src/events/publish.js';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { newEnvelope, type Envelope } from '../../src/messaging/envelope.js';
import { topologyNames } from '../../src/messaging/topology.js';
import type { CanonicalOrder } from '../../src/orders/canonical.js';
import { receiveOrder } from '../../src/orders/intake.js';
import type { CommandType, Packed, WarehouseLine } from '../../src/workflows/contract.js';
import { handleWorkflowEvent } from '../../src/workflows/engine.js';
import { fulfillment } from '../../src/workflows/fulfillment.js';

export const names = topologyNames('flow', 4);
const sys = { kind: 'system' } as const;

export function canonical(over: Partial<CanonicalOrder> = {}): CanonicalOrder {
  return {
    channel: 'shopify',
    channelOrderId: `${Math.floor(Math.random() * 1e9)}`,
    channelOrderNumber: '#5000001',
    customer: { name: 'Andrea Santos', email: 'andrea@example.test' },
    shipTo: { name: 'Andrea Santos', line1: '12 Mabini St.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1100', country: 'PH' },
    lines: [{ channelSku: 'KT-ARABICA-250', qty: 2, unitPriceMinor: 45000 }],
    currency: 'PHP',
    placedAt: new Date().toISOString(),
    ...over,
  };
}

export const intake = (db: Kysely<DB>, tenantId: string, order: CanonicalOrder) => withScope(db, sys, (tx) => receiveOrder(tx, names, tenantId, order));

export function deliver(db: Kysely<DB>, type: string, payload: object, opts: { now?: Date; tenantId?: string | null } = {}) {
  const env = newEnvelope(type, payload, { tenantId: opts.tenantId ?? null });
  return withScope(db, sys, (tx) => handleWorkflowEvent(tx, { names, now: opts.now ? () => opts.now! : undefined }, fulfillment, env));
}

export type Reply = [type: string, payload: Record<string, unknown>];
export type Worker = (p: Record<string, unknown>) => Reply[];
export type Workers = Partial<Record<CommandType, Worker>>;

const packedFor = (lines: WarehouseLine[], backordered: WarehouseLine[] = []): Packed => ({
  weightGrams: 670,
  dims: { lengthCm: 30, widthCm: 20, heightCm: 11 },
  lines,
  backordered,
});
const base = (p: Record<string, unknown>) => ({ runId: p.runId, shipment: p.shipment });

/** Workers that always succeed, as the real partners would on a good day. */
export const happy: Required<Workers> = {
  'wms.submit': (p) => [
    ['wms.accepted', { ...base(p), wmsOrderId: `wms-${String(p.shipment)}` }],
    ['wms.packed', { ...base(p), wmsOrderId: `wms-${String(p.shipment)}`, packed: packedFor(p.lines as WarehouseLine[]) }],
  ],
  'carrier.label': (p) => [['carrier.labelled', { ...base(p), trackingNumber: `BX000000000${String(p.shipment)}`, labelUrl: 'http://l', service: 'STANDARD', amountMinor: 8500 }]],
  'wms.label': (p) => [
    ['wms.labelled', { ...base(p), wmsOrderId: p.wmsOrderId }],
    ['wms.shipped', { ...base(p), wmsOrderId: p.wmsOrderId, trackingNumber: p.trackingNumber }],
  ],
  'channel.fulfill': (p) => [['channel.fulfilled', base(p)]],
  'wms.cancel': (p) => [['wms.cancelled', { ...base(p), wmsOrderId: p.wmsOrderId }]],
  'carrier.void': (p) => [['carrier.voided', { ...base(p), trackingNumber: p.trackingNumber }]],
  'channel.cancel': (p) => [['channel.cancelled', base(p)]],
};

/** A partial pack: half of the first line is backordered (first shipment only). */
export const partialPack: Worker = (p) => {
  const lines = p.lines as WarehouseLine[];
  if (p.shipment !== 1) return happy['wms.submit'](p);
  const [first, ...rest] = lines;
  const short = Math.ceil(first!.qty / 2);
  const packed = [{ sku: first!.sku, qty: first!.qty - short }, ...rest].filter((l) => l.qty > 0);
  return [
    ['wms.accepted', { ...base(p), wmsOrderId: 'wms-1' }],
    ['wms.packed', { ...base(p), wmsOrderId: 'wms-1', packed: packedFor(packed, [{ sku: first!.sku, qty: short }]) }],
  ];
};

/**
 * Drain the outbox like relay + broker + workers would: events go to the engine; commands go to
 * the scripted workers, whose replies go to the engine. Returns every command sent, in order.
 */
export async function pump(db: Kysely<DB>, workers: Workers = happy, opts: { now?: Date } = {}) {
  const commands: { type: string; payload: Record<string, unknown> }[] = [];
  for (let round = 0; round < 200; round++) {
    const rows = await withScope(db, sys, async (tx) => {
      const r = await tx.selectFrom('outbox').selectAll().where('sent_at', 'is', null).orderBy('id').execute();
      if (r.length) await tx.updateTable('outbox').set({ sent_at: new Date() }).where('id', 'in', r.map((x) => x.id)).execute();
      return r;
    });
    if (rows.length === 0) return commands;
    for (const row of rows) {
      const env = row.envelope as Envelope<Record<string, unknown>>;
      // Public business events go to the webhook fan-out, not the orchestrator.
      if (row.exchange.endsWith('.events') && (PUBLIC_EVENTS as readonly string[]).includes(env.type)) continue;
      if (row.exchange.endsWith('.events')) { // the API enqueues on the app prefix, tests on "flow"
        await deliver(db, env.type, env.payload, { now: opts.now, tenantId: env.tenantId });
        continue;
      }
      commands.push({ type: env.type, payload: env.payload });
      const worker = workers[env.type as CommandType];
      for (const [type, payload] of worker ? worker(env.payload) : []) await deliver(db, type, payload, { now: opts.now, tenantId: env.tenantId });
    }
  }
  throw new Error('pump did not settle');
}

export const types = (cmds: { type: string }[]) => cmds.map((c) => c.type);

export async function orderState(db: Kysely<DB>, orderId: string) {
  return withScope(db, sys, async (tx) => {
    const order = await tx.selectFrom('orders').selectAll().where('id', '=', orderId).executeTakeFirstOrThrow();
    const run = await tx.selectFrom('workflow_runs').selectAll().where('subject_id', '=', orderId).executeTakeFirstOrThrow();
    return { order, run, ctx: run.context as { shipments: { n: number; lines: WarehouseLine[] }[]; returnExpected?: boolean } };
  });
}

export async function stock(db: Kysely<DB>, tenantId: string, sku: string) {
  return withScope(db, sys, (tx) =>
    tx.selectFrom('inventory_levels').select(['on_hand', 'reserved']).where('tenant_id', '=', tenantId).where('warehouse_sku', '=', sku).executeTakeFirstOrThrow(),
  );
}
