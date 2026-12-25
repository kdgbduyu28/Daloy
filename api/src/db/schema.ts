import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** jsonb: read as parsed JSON, written as a JSON string. */
type Json<T = unknown> = ColumnType<T, string | undefined, string>;

export interface TenantsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  wms_client_code: ColumnType<string | null, string | null | undefined, string | null>;
  ship_within_hours: Generated<number>;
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
  partner: SimSystem | null;
}

export type DeadLetterStatus = 'open' | 'replayed' | 'discarded';

export interface DeadLettersTable {
  id: Generated<number>;
  parked_at: Timestamp;
  queue: string;
  message_id: string | null;
  correlation_id: string | null;
  tenant_id: string | null;
  type: string | null;
  attempt: number | null;
  envelope: ColumnType<unknown | null, string | null | undefined, string | null>;
  raw_body: string | null;
  error: string;
  failures: Json<unknown[]>;
  status: ColumnType<DeadLetterStatus, DeadLetterStatus | undefined, DeadLetterStatus>;
  resolved_by: string | null;
  resolved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  resolution: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  partner: SimSystem | null;
}

// ---- Simulated partner systems (schema `sim`, no row-level security) ----

export type SimSystem = 'shopify' | 'palengke' | 'retailer' | 'wms' | 'carrier';
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type NullableJson<T> = ColumnType<T | null, string | null | undefined, string | null>;

export interface SimAccountsTable {
  id: Generated<string>;
  system: SimSystem;
  tenant_slug: string | null;
  name: string;
  credentials: Json<Record<string, string>>;
  webhook_url: string | null;
  created_at: Timestamp;
}

export interface SimProductsTable {
  id: Generated<number>;
  tenant_slug: string;
  channel_sku: string;
  warehouse_sku: string;
  title: string;
  price_minor: number;
  currency: ColumnType<string, string | undefined, string>;
}

export interface SimChannelStockTable {
  account_id: string;
  sku: string;
  available: number;
  updated_at: Timestamp;
}

export interface SimInventoryTable {
  client_code: string;
  warehouse_sku: string;
  on_hand: number;
  reserved: ColumnType<number, number | undefined, number>;
  weight_grams: number;
}

export interface SimOrdersTable {
  id: Generated<string>;
  account_id: string;
  external_id: string;
  number: string;
  status: string;
  payload: Json<Record<string, unknown>>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type WmsStatus = 'accepted' | 'picking' | 'packed' | 'labelled' | 'shipped' | 'cancelled';

export interface WmsLine {
  sku: string;
  qty: number;
}

export interface WmsPacked {
  weightGrams: number;
  dims: { lengthCm: number; widthCm: number; heightCm: number };
  lines: WmsLine[];
  backordered: WmsLine[];
}

export interface SimWmsOrdersTable {
  id: Generated<string>;
  client_code: string;
  external_ref: string;
  channel_order_number: string | null;
  lines: Json<WmsLine[]>;
  ship_to: Json<Record<string, unknown>>;
  status: WmsStatus;
  packed: NullableJson<WmsPacked>;
  label: NullableJson<{ trackingNumber: string; labelUrl: string }>;
  next_step_at: NullableTimestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type ShipmentStatus = 'label_created' | 'picked_up' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'voided';

export interface SimShipmentsTable {
  tracking_number: string;
  client_code: string;
  reference: string;
  service: string;
  parcel: Json<Record<string, unknown>>;
  ship_to: Json<Record<string, unknown>>;
  amount_minor: number;
  status: ShipmentStatus;
  events: ColumnType<{ status: ShipmentStatus; at: string }[], string | undefined, string>;
  next_step_at: NullableTimestamp;
  created_at: Timestamp;
  cod_amount_minor: number | null;
  delivery_notes: string | null;
}

export interface SimChaosTable {
  id: Generated<number>;
  system: SimSystem;
  account_id: string | null;
  settings: Json<Record<string, unknown>>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  created_at: Timestamp;
}

export interface SimScenarioRunsTable {
  id: Generated<number>;
  scenario: string;
  started_by: string | null;
  started_at: Timestamp;
  ends_at: ColumnType<Date, Date | string, Date | string>;
}

export interface SimWebhookDeliveriesTable {
  id: Generated<number>;
  account_id: string | null;
  system: SimSystem;
  topic: string;
  url: string;
  headers: Json<Record<string, string>>;
  body: string;
  status: ColumnType<'pending' | 'delivered' | 'failed', 'pending' | 'delivered' | 'failed' | undefined, 'pending' | 'delivered' | 'failed'>;
  attempts: ColumnType<number, number | undefined, number>;
  next_attempt_at: Timestamp;
  last_status: number | null;
  last_error: string | null;
  created_at: Timestamp;
}

export interface GeneratorNextOrder {
  tenant: string;
  system: 'shopify' | 'palengke' | 'retailer';
  warehouseSku?: string;
}

export interface SimGeneratorStateTable {
  id: number;
  last_heartbeat_at: NullableTimestamp;
  last_order_at: NullableTimestamp;
  next_order: NullableJson<GeneratorNextOrder>;
}

// ---- Orders, inventory and workflows ----

export type OrderStatus =
  | 'received' | 'on_hold' | 'processing' | 'partially_shipped' | 'shipped'
  | 'cancelling' | 'cancelled' | 'return_expected' | 'needs_attention';
export type PaymentMethod = 'prepaid' | 'cod';
export type OrderChannel = 'shopify' | 'palengke' | 'retailer' | 'api';

export interface OrdersTable {
  id: Generated<string>;
  tenant_id: string;
  channel: OrderChannel;
  channel_order_id: string;
  channel_order_number: string;
  status: ColumnType<OrderStatus, OrderStatus | undefined, OrderStatus>;
  hold_reason: string | null;
  customer: Json<Record<string, unknown>>;
  ship_to: Json<Record<string, unknown>>;
  lines: Json<unknown[]>;
  currency: ColumnType<string, string | undefined, string>;
  total_minor: number;
  placed_at: ColumnType<Date, Date | string, Date | string>;
  received_at: Timestamp;
  updated_at: Timestamp;
  ship_by: NullableTimestamp;
  ship_alert: 'due_soon' | 'late' | null;
  shipping_fee_minor: number | null;
  other_fees_minor: number | null;
  discount_minor: number | null;
  payment_method: PaymentMethod | null;
  cod_amount_minor: number | null;
  /** Personal data, like ship_to: never in logs or traces. */
  delivery_notes: string | null;
}

export interface OrderTimelineTable {
  id: Generated<number>;
  tenant_id: string;
  order_id: string;
  at: Timestamp;
  kind: string;
  message: string;
  detail: ColumnType<Record<string, unknown>, string | undefined, string>;
}

export interface SkuMappingsTable {
  tenant_id: string;
  channel: string;
  channel_sku: string;
  warehouse_sku: string;
}

export interface InventoryLevelsTable {
  tenant_id: string;
  warehouse_sku: string;
  on_hand: number;
  reserved: ColumnType<number, number | undefined, number>;
  safety_buffer: ColumnType<number, number | undefined, number>;
  updated_at: Timestamp;
}

export interface InventoryReservationsTable {
  id: Generated<number>;
  tenant_id: string;
  order_id: string;
  warehouse_sku: string;
  qty: number;
  consumed: ColumnType<number, number | undefined, number>;
  status: ColumnType<'held' | 'consumed' | 'released', 'held' | 'consumed' | 'released' | undefined, 'held' | 'consumed' | 'released'>;
  updated_at: Timestamp;
}

export type RunState = 'running' | 'held' | 'cancelling' | 'completed' | 'cancelled' | 'failed';

export interface WorkflowRunsTable {
  id: Generated<string>;
  tenant_id: string;
  type: string;
  subject_id: string;
  state: ColumnType<RunState, RunState | undefined, RunState>;
  version: ColumnType<number, number | undefined, number>;
  context: Json<Record<string, unknown>>;
  current_step: string | null;
  step_attempt: ColumnType<number, number | undefined, number>;
  waiting: ColumnType<boolean, boolean | undefined, boolean>;
  deadline_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  hold_reason: string | null;
  comp_queue: ColumnType<string[], string[] | undefined, string[]>;
  created_at: Timestamp;
  updated_at: Timestamp;
  finished_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface WorkflowStepsTable {
  id: Generated<number>;
  tenant_id: string;
  run_id: string;
  step: string;
  kind: 'forward' | 'compensation';
  attempt: ColumnType<number, number | undefined, number>;
  status: 'running' | 'done' | 'held' | 'failed' | 'ignored';
  started_at: Timestamp;
  finished_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  error: string | null;
  detail: ColumnType<Record<string, unknown>, string | undefined, string>;
}


// --- Plan 4: connectors -------------------------------------------------------------------------

export interface ConnectionsTable {
  id: Generated<string>;
  tenant_id: string | null;
  system: SimSystem;
  name: string;
  base_url: string;
  config: Json<Record<string, string>>;
  secrets: string;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  cursor: Json<Record<string, unknown>>;
  last_success_at: NullableTimestamp;
  last_error: string | null;
  last_error_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface InboundMessagesTable {
  id: Generated<number>;
  connection_id: string;
  tenant_id: string | null;
  system: SimSystem;
  topic: string;
  provider_id: string;
  headers: Json<Record<string, string>>;
  body: string;
  received_at: Generated<Date>;
  processed_at: NullableTimestamp;
  outcome: string | null;
}

export interface TrackingTable {
  tracking_number: string;
  tenant_id: string;
  order_id: string;
  shipment: number;
  status: string;
  events: Json<{ status: string; at: string }[]>;
  updated_at: Timestamp;
}

export interface InventoryPushesTable {
  connection_id: string;
  tenant_id: string;
  channel_sku: string;
  available: number;
  pushed_at: Timestamp;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export interface AlertsTable {
  id: Generated<number>;
  tenant_id: string | null;
  severity: AlertSeverity;
  kind: string;
  message: string;
  detail: Json<Record<string, unknown>>;
  created_at: Generated<Date>;
  sent_at: NullableTimestamp;
  acknowledged_at: NullableTimestamp;
  acknowledged_by: string | null;
}

export interface ApiKeysTable {
  id: Generated<string>;
  tenant_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_by: string | null;
  created_at: Generated<Date>;
  last_used_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
}

export interface IdempotencyKeysTable {
  tenant_id: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  status_code: number | null;
  response: ColumnType<unknown | null, string | null | undefined, string | null>;
  created_at: Generated<Date>;
}

export interface ApiEventsTable {
  id: string;
  tenant_id: string;
  type: string;
  subject_id: string | null;
  data: Json<Record<string, unknown>>;
  created_at: Generated<Date>;
}

export interface WebhookSubscriptionsTable {
  id: Generated<string>;
  tenant_id: string;
  url: string;
  events: string[];
  secret_sealed: string;
  enabled: Generated<boolean>;
  disabled_reason: string | null;
  consecutive_failures: Generated<number>;
  description: string | null;
  created_at: Generated<Date>;
  updated_at: Timestamp;
}

export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed';
export interface WebhookDeliveriesTable {
  id: Generated<number>;
  tenant_id: string;
  subscription_id: string;
  event_id: string;
  status: ColumnType<WebhookDeliveryStatus, WebhookDeliveryStatus | undefined, WebhookDeliveryStatus>;
  attempts: Generated<number>;
  next_attempt_at: Timestamp;
  lease_until: NullableTimestamp;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface WebhookAttemptsTable {
  id: Generated<number>;
  tenant_id: string;
  delivery_id: number;
  at: Generated<Date>;
  status_code: number | null;
  error: string | null;
  duration_ms: number;
  response_excerpt: string | null;
}

export interface SimBrandInboxTable {
  id: Generated<number>;
  tenant_slug: string;
  headers: Json<Record<string, string>>;
  body: string;
  received_at: Generated<Date>;
}

export interface TriageIncidentsTable {
  id: Generated<number>;
  tenant_id: string | null;
  dead_letter_id: number | null;
  connection_id: string | null;
  partner: SimSystem | null;
  message_type: string | null;
  http_status: number | null;
  error_code: string | null;
  error_words: string;
  fingerprint: string;
  rules_cause: string;
  ai_cause: string | null;
  cause: string;
  note: string;
  recorded_by: string | null;
  recorded_at: Timestamp;
}

export type TriageAiOutcome = 'pending' | 'ok' | 'timeout' | 'provider_error' | 'invalid_answer';

export interface TriageAiCallsTable {
  id: Generated<number>;
  at: Timestamp;
  dead_letter_id: number | null;
  connection_id: string | null;
  requested_by: string | null;
  provider: string;
  model: string;
  cost_micros: number;
  input_tokens: number | null;
  output_tokens: number | null;
  outcome: ColumnType<TriageAiOutcome, TriageAiOutcome | undefined, TriageAiOutcome>;
  answer: NullableJson<unknown>;
}

export interface DB {
  triage_incidents: TriageIncidentsTable;
  triage_ai_calls: TriageAiCallsTable;
  api_keys: ApiKeysTable;
  idempotency_keys: IdempotencyKeysTable;
  api_events: ApiEventsTable;
  webhook_subscriptions: WebhookSubscriptionsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  webhook_attempts: WebhookAttemptsTable;
  'sim.brand_inbox': SimBrandInboxTable;
  connections: ConnectionsTable;
  inbound_messages: InboundMessagesTable;
  tracking: TrackingTable;
  inventory_pushes: InventoryPushesTable;
  alerts: AlertsTable;
  orders: OrdersTable;
  order_timeline: OrderTimelineTable;
  sku_mappings: SkuMappingsTable;
  inventory_levels: InventoryLevelsTable;
  inventory_reservations: InventoryReservationsTable;
  workflow_runs: WorkflowRunsTable;
  workflow_steps: WorkflowStepsTable;
  'sim.accounts': SimAccountsTable;
  'sim.products': SimProductsTable;
  'sim.channel_stock': SimChannelStockTable;
  'sim.inventory': SimInventoryTable;
  'sim.orders': SimOrdersTable;
  'sim.wms_orders': SimWmsOrdersTable;
  'sim.shipments': SimShipmentsTable;
  'sim.chaos': SimChaosTable;
  'sim.scenario_runs': SimScenarioRunsTable;
  'sim.webhook_deliveries': SimWebhookDeliveriesTable;
  'sim.generator_state': SimGeneratorStateTable;
  dead_letters: DeadLettersTable;
  tenants: TenantsTable;
  users: UsersTable;
  sessions: SessionsTable;
  audit_log: AuditLogTable;
  outbox: OutboxTable;
  processed_messages: ProcessedMessagesTable;
  message_events: MessageEventsTable;
}
