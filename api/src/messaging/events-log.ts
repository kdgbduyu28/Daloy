import type { Tx } from '../db/client.js';
import type { MessageEvent } from '../db/schema.js';
import type { Envelope } from './envelope.js';
import { partnerOf } from './partner.js';

export type { MessageEvent } from '../db/schema.js';

export async function logEvent(
  tx: Tx,
  e: { env: Envelope; event: MessageEvent; queue?: string; detail?: object },
): Promise<void> {
  await tx
    .insertInto('message_events')
    .values({
      correlation_id: e.env.correlationId,
      message_id: e.env.messageId,
      tenant_id: e.env.tenantId,
      type: e.env.type,
      event: e.event,
      queue: e.queue ?? null,
      attempt: e.env.attempt,
      detail: JSON.stringify(e.detail ?? {}),
      partner: partnerOf(e.env),
    })
    .execute();
}
