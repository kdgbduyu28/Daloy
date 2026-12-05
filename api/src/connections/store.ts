import type { Tx } from '../db/client.js';
import type { SimSystem } from '../db/schema.js';
import { PermanentError } from '../messaging/errors.js';
import { openSecrets, sealSecrets } from './crypto.js';

export interface Connection {
  id: string;
  tenantId: string | null;
  system: SimSystem;
  name: string;
  baseUrl: string;
  config: Record<string, string>;
  secrets: Record<string, string>;
  cursor: Record<string, unknown>;
}

type Row = { id: string; tenant_id: string | null; system: SimSystem; name: string; base_url: string; config: Record<string, string>; secrets: string; cursor: Record<string, unknown> };

const toConnection = (key: string, r: Row): Connection => ({
  id: r.id,
  tenantId: r.tenant_id,
  system: r.system,
  name: r.name,
  baseUrl: r.base_url,
  config: r.config,
  secrets: openSecrets(key, r.secrets),
  cursor: r.cursor,
});

const COLS = ['id', 'tenant_id', 'system', 'name', 'base_url', 'config', 'secrets', 'cursor'] as const;

/** The enabled connection for a system (tenantId null: the shared WMS or courier). */
export async function findConnection(tx: Tx, key: string, system: SimSystem, tenantId: string | null, opts: { lock?: boolean } = {}): Promise<Connection> {
  let q = tx.selectFrom('connections').select(COLS).where('system', '=', system).where('enabled', '=', true);
  q = tenantId === null ? q.where('tenant_id', 'is', null) : q.where('tenant_id', '=', tenantId);
  if (opts.lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  if (!r) throw new PermanentError(`no enabled ${system} connection${tenantId ? ` for tenant ${tenantId}` : ''}`);
  return toConnection(key, r);
}

export async function connectionById(tx: Tx, key: string, id: string, opts: { lock?: boolean } = {}): Promise<Connection | undefined> {
  let q = tx.selectFrom('connections').select(COLS).where('id', '=', id).where('enabled', '=', true);
  if (opts.lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r && toConnection(key, r);
}

export async function listConnections(tx: Tx, key: string, systems: SimSystem[]): Promise<Connection[]> {
  const rows = await tx.selectFrom('connections').select(COLS).where('system', 'in', systems).where('enabled', '=', true).orderBy('created_at').execute();
  return rows.map((r) => toConnection(key, r));
}

export async function saveSecrets(tx: Tx, key: string, id: string, secrets: Record<string, string>): Promise<void> {
  await tx.updateTable('connections').set({ secrets: sealSecrets(key, secrets) }).where('id', '=', id).execute();
}

export async function saveCursor(tx: Tx, id: string, cursor: Record<string, unknown>): Promise<void> {
  await tx.updateTable('connections').set({ cursor: JSON.stringify(cursor) }).where('id', '=', id).execute();
}

export async function markHealth(tx: Tx, id: string, error: string | null, now = new Date()): Promise<void> {
  await tx
    .updateTable('connections')
    .set(error === null ? { last_success_at: now } : { last_error: error.slice(0, 500), last_error_at: now })
    .where('id', '=', id)
    .execute();
}
