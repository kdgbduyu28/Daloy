import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** jsonb: read as parsed JSON, written as a JSON string. */
type Json<T = unknown> = ColumnType<T, string | undefined, string>;

export interface TenantsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  created_at: Timestamp;
}

export interface UsersTable {
  id: Generated<string>;
  email: string;
  password_hash: string;
  role: 'admin' | 'engineer' | 'support' | 'client';
  tenant_id: string | null;
  created_at: Timestamp;
}

export interface SessionsTable {
  id: string;
  user_id: string;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  created_at: Timestamp;
}

export interface AuditLogTable {
  id: Generated<number>;
  at: Timestamp;
  actor_id: string | null;
  tenant_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: Json<Record<string, unknown>>;
}

export interface OutboxTable {
  id: Generated<number>;
  created_at: Timestamp;
  exchange: string;
  routing_key: string;
  headers: Json<Record<string, string>>;
  envelope: Json<unknown>;
  sent_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface ProcessedMessagesTable {
  consumer: string;
  message_id: string;
  processed_at: Timestamp;
}

export type MessageEvent =
  | 'published'
  | 'consumed'
  | 'skipped_duplicate'
  | 'retried'
  | 'parked'
  | 'replayed'
  | 'discarded';

export interface MessageEventsTable {
  id: Generated<number>;
  at: Timestamp;
  correlation_id: string;
  message_id: string;
  tenant_id: string | null;
  type: string;
  event: MessageEvent;
  queue: string | null;
  attempt: number;
  detail: Json<Record<string, unknown>>;
}

export interface DB {
  tenants: TenantsTable;
  users: UsersTable;
  sessions: SessionsTable;
  audit_log: AuditLogTable;
  outbox: OutboxTable;
  processed_messages: ProcessedMessagesTable;
  message_events: MessageEventsTable;
}
