import { randomInt } from 'node:crypto';
import { sql, type Kysely, type Selectable } from 'kysely';
import type { DB, ShipmentStatus, SimShipmentsTable } from '../../db/schema.js';
import { sharedAccount } from '../accounts.js';
import { simSignatureHeaders } from '../signing.js';
import { enqueueWebhook } from '../webhooks.js';

export interface Parcel {
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
}
export type Service = 'STANDARD' | 'EXPRESS';

const isMetroManila = (postalCode: string) => /^1\d{3}$/.test(postalCode);

/** Bilis Express tariff: base price plus a step per started 500 g of chargeable weight. */
export function quote(parcel: Parcel, postalCode: string): { service: Service; amountMinor: number; currency: 'PHP'; etaDays: number }[] {
  const volumetric = Math.ceil((parcel.lengthCm * parcel.widthCm * parcel.heightCm) / 3.5); // grams, 3500 cm³/kg
  const steps = Math.max(1, Math.ceil(Math.max(parcel.weightGrams, volumetric) / 500));
  const metro = isMetroManila(postalCode);
  const standard = (metro ? 8500 : 12000) + (steps - 1) * (metro ? 2500 : 4000);
  return [
    { service: 'STANDARD', amountMinor: standard, currency: 'PHP', etaDays: metro ? 2 : 4 },
    { service: 'EXPRESS', amountMinor: Math.round((standard * 1.8) / 100) * 100, currency: 'PHP', etaDays: metro ? 1 : 2 },
  ];
}

/** Minutes until the next status, keyed by the current status (divided by SIM_SPEED). */
export const STEP_MINUTES: Partial<Record<ShipmentStatus, number>> = { label_created: 2, picked_up: 5, in_transit: 10, out_for_delivery: 5 };
const NEXT: Partial<Record<ShipmentStatus, ShipmentStatus>> = {
  label_created: 'picked_up',
  picked_up: 'in_transit',
  in_transit: 'out_for_delivery',
  out_for_delivery: 'delivered',
};

export const newTrackingNumber = () => `BX${String(randomInt(0, 10 ** 10)).padStart(10, '0')}`;

export function toShipmentView(s: Selectable<SimShipmentsTable>, publicBaseUrl: string) {
  return {
    trackingNumber: s.tracking_number,
    clientCode: s.client_code,
    reference: s.reference,
    service: s.service,
    status: s.status,
    amountMinor: s.amount_minor,
    codAmountMinor: s.cod_amount_minor,
    currency: 'PHP',
    labelUrl: `${publicBaseUrl}/sim/bilis/v1/labels/${s.tracking_number}`,
    events: s.events,
    createdAt: s.created_at.toISOString(),
  };
}

const after = (now: Date, minutes: number, speed: number) => new Date(now.getTime() + (minutes * 60_000) / speed);

export async function createShipment(
  db: Kysely<DB>,
  input: {
    clientCode: string;
    service: Service;
    parcel: Parcel;
    shipTo: { postalCode: string } & Record<string, unknown>;
    reference: string;
    codAmountMinor?: number;
    deliveryNotes?: string;
  },
  now: Date,
  speed: number,
): Promise<{ shipment: Selectable<SimShipmentsTable>; created: boolean }> {
  const rate = quote(input.parcel, input.shipTo.postalCode).find((r) => r.service === input.service)!;
  const inserted = await db
    .insertInto('sim.shipments')
    .values({
      tracking_number: newTrackingNumber(),
      client_code: input.clientCode,
      reference: input.reference,
      service: input.service,
      parcel: JSON.stringify(input.parcel),
      ship_to: JSON.stringify(input.shipTo),
      amount_minor: rate.amountMinor,
      cod_amount_minor: input.codAmountMinor ?? null,
      delivery_notes: input.deliveryNotes ?? null,
      status: 'label_created',
      events: JSON.stringify([{ status: 'label_created', at: now.toISOString() }]),
      next_step_at: after(now, STEP_MINUTES.label_created!, speed),
      created_at: now,
    })
    .onConflict((oc) => oc.columns(['client_code', 'reference']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (inserted) return { shipment: inserted, created: true };
  const existing = await db
    .selectFrom('sim.shipments')
    .selectAll()
    .where('client_code', '=', input.clientCode)
    .where('reference', '=', input.reference)
    .executeTakeFirstOrThrow();
  return { shipment: existing, created: false };
}

/** 'voided' | 'already_voided' | 'already_picked_up' | 'not_found' */
export async function voidShipment(db: Kysely<DB>, trackingNumber: string, now: Date) {
  const event = JSON.stringify([{ status: 'voided', at: now.toISOString() }]);
  const r = await db
    .updateTable('sim.shipments')
    .set({ status: 'voided', next_step_at: null, events: sql`events || ${event}::jsonb` })
    .where('tracking_number', '=', trackingNumber)
    .where('status', '=', 'label_created')
    .returning('tracking_number')
    .executeTakeFirst();
  if (r) return 'voided' as const;
  const s = await db.selectFrom('sim.shipments').select('status').where('tracking_number', '=', trackingNumber).executeTakeFirst();
  if (!s) return 'not_found' as const;
  return s.status === 'voided' ? ('already_voided' as const) : ('already_picked_up' as const);
}

/**
 * Advance due shipments one status each. A label is picked up only once the warehouse has
 * shipped the order carrying it (or when no warehouse order carries it).
 */
export async function carrierTick(db: Kysely<DB>, now: Date, opts: { speed?: number } = {}): Promise<number> {
  const speed = opts.speed ?? 1;
  const due = await db
    .selectFrom('sim.shipments')
    .select(['tracking_number', 'status'])
    .where('next_step_at', '<=', now)
    .where('status', 'in', ['label_created', 'picked_up', 'in_transit', 'out_for_delivery'])
    .orderBy('next_step_at')
    .limit(100)
    .execute();
  if (due.length === 0) return 0;
  const account = await sharedAccount(db, 'carrier');
  let moved = 0;
  for (const s of due) {
    if (s.status === 'label_created') {
      const wms = await db
        .selectFrom('sim.wms_orders')
        .select('status')
        .where(sql<string>`label ->> 'trackingNumber'`, '=', s.tracking_number)
        .executeTakeFirst();
      if (wms?.status === 'cancelled') {
        await db.updateTable('sim.shipments').set({ next_step_at: null }).where('tracking_number', '=', s.tracking_number).execute();
        continue;
      }
      if (wms && wms.status !== 'shipped') {
        // Not shipped yet: look again in a minute instead of on every tick.
        await db.updateTable('sim.shipments').set({ next_step_at: new Date(now.getTime() + 60_000) }).where('tracking_number', '=', s.tracking_number).execute();
        continue;
      }
    }
    const next = NEXT[s.status]!;
    const minutes = STEP_MINUTES[next];
    const event = JSON.stringify([{ status: next, at: now.toISOString() }]);
    await db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('sim.shipments')
        .set({ status: next, events: sql`events || ${event}::jsonb`, next_step_at: minutes ? after(now, minutes, speed) : null })
        .where('tracking_number', '=', s.tracking_number)
        .where('status', '=', s.status)
        .returningAll()
        .executeTakeFirst();
      if (!row) return;
      moved++;
      if (!account.webhook_url) return;
      const body = JSON.stringify({
        event: 'tracking.updated',
        trackingNumber: row.tracking_number,
        clientCode: row.client_code,
        reference: row.reference,
        status: row.status,
        at: now.toISOString(),
        events: row.events,
      });
      await enqueueWebhook(
        tx,
        {
          accountId: account.id,
          system: 'carrier',
          topic: 'tracking.updated',
          url: account.webhook_url,
          body,
          headers: { 'content-type': 'application/json', ...simSignatureHeaders(account.credentials.webhookSecret!, body, now) },
        },
        now,
      );
    });
  }
  return moved;
}
