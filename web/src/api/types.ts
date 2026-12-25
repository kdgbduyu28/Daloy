export type Role = "admin" | "engineer" | "support" | "client";

export interface Me {
  id: string;
  email: string;
  role: Role;
  tenantId: string | null;
}

export type OrderStatus =
  | "received"
  | "on_hold"
  | "processing"
  | "partially_shipped"
  | "shipped"
  | "cancelling"
  | "cancelled"
  | "return_expected"
  | "needs_attention";

export type Channel = "shopify" | "palengke" | "retailer" | "api";
export type System = "shopify" | "palengke" | "retailer" | "wms" | "carrier";

export interface OrderSummary {
  id: string;
  tenantId: string;
  tenantName: string;
  channel: Channel;
  channelOrderNumber: string | null;
  status: OrderStatus;
  holdReason: string | null;
  totalMinor: number | null;
  receivedAt: string;
  updatedAt: string;
  /** Staff only. */
  shipBy?: string | null;
  shipAlert?: "due_soon" | "late" | null;
}

export interface OrderLine {
  channelSku: string;
  warehouseSku?: string | null;
  title?: string;
  qty: number;
  unitPriceMinor?: number;
}

export interface TimelineEntry {
  at: string;
  kind: string;
  message: string;
  detail?: unknown;
}

export interface StepRow {
  step: string;
  kind: string;
  attempt: number;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface MessageRow {
  at: string;
  type: string;
  event: string;
  queue: string | null;
  attempt: number | null;
  messageId: string;
  detail: unknown;
}

export interface TrackingRow {
  trackingNumber: string;
  shipment: number;
  status: string;
  events: { at: string; status: string; description?: string; location?: string }[];
  updatedAt: string;
}

export interface OrderDetail {
  id: string;
  tenantId: string;
  channel: Channel;
  channelOrderId: string;
  channelOrderNumber: string | null;
  status: OrderStatus;
  holdReason: string | null;
  customer: Record<string, unknown> | null;
  shipTo: Record<string, string | undefined> | null;
  lines: OrderLine[];
  totalMinor: number | null;
  /** Only on orders that came with them. */
  shippingFeeMinor?: number;
  otherFeesMinor?: number;
  discountMinor?: number;
  paymentMethod?: "prepaid" | "cod";
  codAmountMinor?: number;
  deliveryNotes?: string;
  placedAt: string | null;
  receivedAt: string;
  shipBy?: string | null;
  tracking: TrackingRow[];
  timeline: TimelineEntry[];
  steps: StepRow[];
  messages: MessageRow[];
  run: {
    id: string;
    state: string;
    currentStep: string | null;
    holdReason: string | null;
    version: number;
    shipments: unknown[];
    returnExpected: boolean;
  } | null;
}

export type DeadLetterStatus = "open" | "replayed" | "discarded";

export interface DeadLetterSummary {
  id: number;
  parkedAt: string;
  queue: string;
  type: string | null;
  messageId: string | null;
  correlationId: string | null;
  tenantId: string | null;
  attempt: number | null;
  error: string;
  status: DeadLetterStatus;
}

export interface DeadLetter extends DeadLetterSummary {
  envelope: { messageId: string; type: string; correlationId: string; payload: unknown; [k: string]: unknown } | null;
  rawBody: string | null;
  failures: { at: string; attempt: number; error: string; permanent: boolean }[];
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolution: Record<string, unknown> | null;
}

export type TriageCause =
  | "auth_expired"
  | "rate_limited"
  | "partner_down"
  | "bad_mapping"
  | "bad_address"
  | "duplicate"
  | "order_state"
  | "bad_message"
  | "setup_missing"
  | "daloy_bug"
  | "unknown";

/** Why something failed and what to do about it. A suggestion only. */
export interface Triage {
  /** From fixed rules, always. */
  suggestion: { cause: TriageCause; confidence: "high" | "medium" | "low"; summary: string; evidence: string[]; steps: { text: string; to?: string }[] };
  runbooks: { id: string; title: string; body: string }[];
  incidents: { id: string; cause: TriageCause; note: string; recordedAt: string; same: boolean }[];
  /** From a model, only when someone asked for it. */
  ai: { cause: TriageCause; explanation: string; steps: string[]; citations: string[]; provider: string; model: string; at: string } | null;
  aiAvailable: boolean;
  /** Only in the answer to asking the model. */
  aiProblem?: "over_budget" | "timeout" | "provider_error" | "invalid_answer" | null;
  feedback: { cause: TriageCause; note: string; recordedAt: string; rulesRight: boolean; aiRight: boolean | null } | null;
}

export interface DeadLetterGroup {
  partner: System | null;
  tenantId: string | null;
  tenantName: string | null;
  open: number;
  replayable: number;
  newestId: number;
  lastError: string;
  answering: boolean | null;
}

export interface ConnectionRow {
  id: string;
  system: System;
  name: string;
  tenant_id: string | null;
  tenant_name: string | null;
  enabled: boolean;
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  secretFields: string[];
}

export interface FieldRule {
  from: string[];
  separator: string;
}
export type FieldRules = Record<string, FieldRule>;
export interface FieldMapping {
  targets: { key: string; label: string; scope: "order" | "line" }[];
  sources: { key: string; label: string; scope: "order" | "line" }[];
  separators: string[];
  maxSources: number;
  rules: FieldRules;
  preview: MappedOrder;
}
export interface MappedOrder {
  customer: Record<string, string>;
  shipTo: Record<string, string>;
  lines: { title?: string }[];
}

export interface Overview {
  hours: { hour: string; received: number; shipped: number }[];
  byStatus: Partial<Record<OrderStatus, number>>;
  messages24h: { consumed: number; retried: number; parked: number };
  failureRate: number;
  openDeadLetters: number;
  openAlerts: number;
  connections: {
    id: string;
    system: System;
    name: string;
    tenantName: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
  }[];
  queues: { name: string; messages: number; consumers: number }[] | null;
}

export interface Alert {
  id: number;
  tenant_id: string | null;
  severity: "info" | "warning" | "critical";
  kind: string;
  message: string;
  detail: Record<string, unknown>;
  created_at: string;
  sent_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

export interface AuditRow {
  id: number;
  at: string;
  action: string;
  targetType: string;
  targetId: string | null;
  tenantId: string | null;
  detail: Record<string, unknown> | null;
  actor: string | null;
}

export interface UserRow {
  id: string;
  email: string;
  role: Role;
  tenantId: string | null;
  tenantName: string | null;
  createdAt: string;
}

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  wmsClientCode: string | null;
  shipWithinHours?: number;
}

export interface StockRow {
  tenantId: string;
  warehouseSku: string;
  onHand: number;
  reserved: number;
  safetyBuffer: number;
  available: number;
  updatedAt: string;
}

export interface Mapping {
  tenantId: string;
  channel: Channel | "*";
  channelSku: string;
  warehouseSku: string;
}

export interface SimAccount {
  id: string;
  system: System;
  tenantSlug: string | null;
  name: string;
}

export interface ChaosSettings {
  latencyMs?: number;
  errorRate?: number;
  rateLimitStorm?: boolean;
  timeoutRate?: number;
  malformedRate?: number;
  duplicateWebhookRate?: number;
  outOfOrderWebhooks?: boolean;
  expiredTokens?: boolean;
  partialShipmentRate?: number;
  rejectSkus?: string[];
  cancelAfterPacking?: boolean;
}

export interface Scenario {
  name: string;
  title: string;
  description: string;
  durationSeconds: number;
}

export interface SimStatus {
  generator: "on" | "off";
  speed: number;
  lastOrderAt: string | null;
  lastHeartbeatAt: string | null;
  webhooks: { pending: number; delivered: number; failed: number };
  chaos: { system: System; accountId: string | null; settings: ChaosSettings; expiresAt: string }[];
  scenarios: { scenario: string; startedAt: string; endsAt: string }[];
}

export interface ApiKeyRow {
  id: string;
  tenantId: string;
  tenantName: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface WebhookSubscription {
  id: string;
  tenantId: string;
  tenantName: string;
  url: string;
  events: string[];
  enabled: boolean;
  disabledReason: string | null;
  consecutiveFailures: number;
  description: string | null;
  createdAt: string;
  last24h: { delivered: number; pending: number; failed: number };
}

export interface WebhookDelivery {
  id: string;
  eventId: string;
  eventType: string;
  orderId: string | null;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string;
  deliveredAt: string | null;
  createdAt: string;
}

export interface WebhookAttempt {
  at: string;
  statusCode: number | null;
  error: string | null;
  durationMs: number;
  responseExcerpt: string | null;
}
