import type { Tx } from './db/client.js';

export interface AuditEntry {
  actorId: string | null;
  tenantId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: object;
}

export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  await tx
    .insertInto('audit_log')
    .values({
      actor_id: e.actorId,
      tenant_id: e.tenantId ?? null,
      action: e.action,
      target_type: e.targetType ?? null,
      target_id: e.targetId ?? null,
      detail: JSON.stringify(e.detail ?? {}),
    })
    .execute();
}
