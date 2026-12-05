import type { Tx } from '../db/client.js';

export async function addTimeline(
  tx: Tx,
  e: { tenantId: string; orderId: string; kind: string; message: string; detail?: object; at?: Date },
): Promise<void> {
  await tx
    .insertInto('order_timeline')
    .values({
      tenant_id: e.tenantId,
      order_id: e.orderId,
      kind: e.kind,
      message: e.message,
      detail: JSON.stringify(e.detail ?? {}),
      ...(e.at ? { at: e.at } : {}),
    })
    .execute();
}
