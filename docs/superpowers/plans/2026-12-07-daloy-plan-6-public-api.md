# Daloy Plan 6: public API and partner webhooks

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** client brands integrate with Daloy without the dashboard: a versioned REST API under `/v1`
(create B2B/manual orders, read orders with their timelines, read stock, manage webhook
subscriptions) authenticated by per-tenant API keys, with `Idempotency-Key` on every POST, rate
limits and generated OpenAPI + Swagger UI; and outbound **partner webhooks**: business events fan
out to each brand's subscribed endpoints, HMAC-signed, retried with backoff, logged with response
codes, and resendable from the dashboard.

**Architecture:** business events (`order.received`, `order.shipped`, `order.cancelled`,
`tracking.updated`, `inventory.changed`) are written to an `api_events` table and published to the
`daloy.events` topic exchange through the outbox, in the same transaction as the state change that
caused them. A `webhooks.fanout` consumer turns each event into one `webhook_deliveries` row per
matching subscription. A `webhooks` job claims due deliveries (`FOR UPDATE SKIP LOCKED`, leased),
POSTs them **outside** any transaction, and records each attempt. Per-endpoint retries live in the
table, not the RabbitMQ retry tiers, so a brand's broken endpoint never parks dead letters or blocks
other brands. `/v1` is one encapsulated Fastify plugin with its own auth hook, rate limiter and
error shape; API-key requests run under the client RLS scope of the key's tenant.

**Tech Stack:** Fastify 5 + TypeBox, `@fastify/swagger` (present), new `@fastify/swagger-ui` and
`@fastify/rate-limit`, Kysely + SQL migration `0007`, amqplib, Node `fetch`, Vitest; dashboard
React 19 + TanStack Query + Tailwind (existing `web/`).

**Spec:** `docs/superpowers/specs/2026-12-05-daloy-design.md` §5.1, §5.2, §8.1, §8.3, §11, §12 phase 6.

## Global Constraints

- ₱0: no paid services; new npm dependencies only `@fastify/swagger-ui` and `@fastify/rate-limit`.
- Tenant isolation by Postgres RLS (spec §8.1): an API key's requests run under `daloy.scope = 'client'` with the key's tenant; never under `system` or `staff`.
- API keys stored hashed (spec §8.3); the plaintext key is shown exactly once, at creation.
- `Idempotency-Key` is required on every `POST /v1/*` (spec §8.3).
- Webhook signing secrets are sealed with `SECRETS_KEY` (`sealSecrets`/`openSecrets` from `src/connections/crypto.ts`), never returned after creation/rotation, never logged.
- RabbitMQ stays under 100 queues (spec §5.2): this plan adds exactly one queue, `<prefix>.webhooks.fanout`.
- HTTP calls to brand endpoints never run inside a DB transaction (Plan 5 pool-deadlock lesson).
- Money is integer minor units + currency; `/v1` orders accept `currency: 'PHP'` only (matches `CanonicalOrderSchema`).
- Internal detail (workflow steps, message events, hold reasons from internals) never appears in `/v1` responses or webhook payloads; clients see what the client portal shows (`CLIENT_TIMELINE` in `src/orders/routes.ts`).
- Owner preference: while tasks are in progress write code without running builds/typecheck/tests; run the verification steps in one batch at the end (Task 8) unless the owner asks sooner.

## Review Focus

1. **SSRF through subscription URLs:** a brand registers `http://169.254.169.254/…`, `http://localhost:8030/api/…` or a hostname that resolves to a private address. Expect 422 `url_not_allowed` at create/update **and** a refused delivery at send time (DNS checked again; redirects not followed), unless `WEBHOOK_ALLOW_PRIVATE=true` (dev/tests only). → Task 5 tests.
2. **Same Idempotency-Key, different body or concurrent duplicates:** two identical POSTs at once create one order; the second gets the first's stored response; same key with a different body gets 422 `idempotency_key_reused`. → Task 3 tests.
3. **Cross-tenant access with a valid key:** Kape Tayo's key asks for a Banig Home order id, webhook, delivery or stock row: 404, never the row. → Task 2/3/5 tests.
4. **A brand endpoint that hangs or always 500s:** the deliverer times out at 10 s, backs off, gives up after the last tier, and other subscriptions keep being delivered on time; after 20 consecutive given-up deliveries the subscription is disabled and an alert raised. → Task 6 tests.
5. **Duplicate event delivery after a crash** (fan-out redelivered, deliverer dies after the POST but before recording): one delivery row per (subscription, event); the receiver sees a stable `Daloy-Event-Id` to dedupe on. Documented in `docs/api.md`. → Task 4/6 tests.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `api/migrations/0007_public_api.sql` | `api_keys`, `idempotency_keys`, `api_events`, `webhook_subscriptions`, `webhook_deliveries`, `webhook_attempts`, `sim_brand_inbox`; RLS |
| `api/src/db/schema.ts` | Kysely types for the new tables |
| `api/src/db/scope.ts` | new `Scope` kind `apikey` |
| `api/src/public-api/keys.ts` | key generation, hashing, lookup |
| `api/src/public-api/plugin.ts` | `/v1` plugin: auth hook, rate limit, error shape, route registration |
| `api/src/public-api/idempotency.ts` | `withIdempotency()` |
| `api/src/public-api/orders.ts` | `/v1/orders`, `/v1/stock` |
| `api/src/public-api/webhooks.ts` | `/v1/webhooks*`, `/v1/events`, `/v1/webhook-deliveries/:id/resend` |
| `api/src/orders/client-view.ts` | client-visible order view shared by `/api/orders/:id` (client scope) and `/v1/orders/:id` |
| `api/src/events/publish.ts` | `publishEvent()`: `api_events` row + outbox publish |
| `api/src/webhooks/fanout.ts` | `webhooks.fanout` consumer |
| `api/src/webhooks/deliver.ts` | claim, sign, POST, record; backoff; disable |
| `api/src/webhooks/url-guard.ts` | URL + resolved-address checks |
| `api/src/webhooks/signing.ts` | `Daloy-Signature` header |
| `api/src/ops/integration-routes.ts` | dashboard API: `/api/api-keys`, `/api/webhooks`, deliveries, resend |
| `api/src/sim/brand-hooks.ts` | `/sim/brand-hooks/:slug` receiver (demo brands' endpoints) |
| `web/src/pages/ApiKeys.tsx`, `web/src/pages/Webhooks.tsx` | dashboard pages |
| `docs/api.md` | auth, idempotency, rate limits, errors, events, signatures, versioning and deprecation |

---

### Task 1: Schema, API keys and the `apikey` scope

**Files:**
- Create: `api/migrations/0007_public_api.sql`, `api/src/public-api/keys.ts`
- Modify: `api/src/db/schema.ts`, `api/src/db/scope.ts`, `api/src/db/seed.ts`, `api/test/helpers/db.ts` (`SeedIds` gains `apiKeys: Record<tenantSlug, string>` plaintext for tests)
- Test: `api/test/public-api/keys.test.ts`, extend `api/test/integration/rls.test.ts`

**Interfaces:**
- Produces:
  - `type Scope = … | { kind: 'apikey'; keyId: string; tenantId: string }` — `withScope` sets `daloy.scope='client'`, `daloy.user_id=''`, `daloy.tenant_id=tenantId`.
  - `generateApiKey(): { key: string; prefix: string; hash: string }` — key = `dly_` + 32 bytes base64url; prefix = first 12 chars; hash = hex SHA-256 of the key (keys are high-entropy, so no argon2).
  - `resolveApiKey(db: Kysely<DB>, key: string): Promise<{ id: string; tenantId: string } | null>` — system scope lookup by hash, ignores revoked, updates `last_used_at` at most once a minute.
  - Tables (columns the later tasks use):
    - `api_keys(id uuid pk, tenant_id, name, prefix, key_hash unique, created_by uuid null, created_at, last_used_at, revoked_at)`
    - `idempotency_keys(tenant_id, key text, method, path, request_hash, status_code int, response jsonb, created_at, pk(tenant_id,key))`
    - `api_events(id uuid pk /* = envelope messageId */, tenant_id, type, subject_id uuid null, data jsonb, created_at)`, index `(tenant_id, created_at desc)`
    - `webhook_subscriptions(id, tenant_id, url, events text[] /* ['*'] = all */, secret_sealed, enabled bool, disabled_reason text null, consecutive_failures int default 0, description, created_at, updated_at)`
    - `webhook_deliveries(id bigint identity, tenant_id, subscription_id, event_id → api_events, status 'pending'|'delivered'|'failed', attempts int, next_attempt_at, lease_until null, last_status_code int null, last_error text null, delivered_at null, created_at, unique(subscription_id, event_id))`, index `(status, next_attempt_at)`
    - `webhook_attempts(id, tenant_id, delivery_id, at, status_code null, error null, duration_ms, response_excerpt text /* ≤ 500 chars */)`
    - `sim_brand_inbox(id, tenant_slug, headers jsonb, body text, received_at)` (simulator table, system only)
  - RLS: `api_keys` internal only (lookups run as system); every other new table `daloy_can_see(tenant_id)` for select/insert/update/delete; `sim_brand_inbox` system only.
- Seed: one demo API key per brand, stored hashed; the plaintext demo keys come from `DEMO_API_KEY_<SLUG>` env or are printed once by the seed script.

- [ ] **Step 1: Write failing tests** — `keys.test.ts`: `resolveApiKey` returns `{id, tenantId}` for a fresh key; `null` for a revoked key, an unknown key, and a key differing in one char; the stored row never contains the plaintext. `rls.test.ts`: under `{ kind: 'apikey', tenantId: kapeTayo }` selecting `api_events`/`webhook_subscriptions`/`webhook_deliveries` returns only Kape Tayo rows; `api_keys` returns zero rows.
- [ ] **Step 2: Run** `npx vitest run test/public-api/keys.test.ts test/integration/rls.test.ts` — expect FAIL (no table / no export).
- [ ] **Step 3: Implement** the migration, schema types, scope kind, `keys.ts`, seed keys.
- [ ] **Step 4: Run** the same command — expect PASS.
- [ ] **Step 5: Commit** `feat(api): API keys, public API tables and apikey scope (Plan 6)`

---

### Task 2: The `/v1` plugin, read endpoints, OpenAPI and Swagger UI

**Files:**
- Create: `api/src/public-api/plugin.ts`, `api/src/public-api/orders.ts`, `api/src/orders/client-view.ts`
- Modify: `api/src/app.ts` (register plugin + swagger transform + swagger-ui), `api/src/orders/routes.ts` (client branch of `GET /api/orders/:id` uses `clientOrderView`), `api/package.json`
- Test: `api/test/public-api/read.test.ts`

**Interfaces:**
- Consumes: `resolveApiKey`, `Scope.apikey` (Task 1).
- Produces:
  - `publicApi: FastifyPluginAsyncTypebox` registered with `{ prefix: '/v1' }`. Its `onRequest` hook reads `Authorization: Bearer <key>` → 401 `{ error: 'unauthorized', message }` when missing/invalid; sets `req.apiKey = { id, tenantId }` and `req.scope = { kind: 'apikey', keyId, tenantId }`.
  - Error shape for every `/v1` error (incl. validation): `{ error: string /* snake_case code */, message: string }`; set with `setErrorHandler` inside the plugin.
  - Rate limit: `@fastify/rate-limit` inside the plugin, `hook: 'preHandler'`, `keyGenerator: req => req.apiKey!.id`, `max: 120`, `timeWindow: '1 minute'`; 429 body `{ error: 'rate_limited', message }` with `Retry-After`. Unauthenticated requests are not counted (they fail at 401 first).
  - `clientOrderView(tx: Tx, orderId: string): Promise<ClientOrder | null>` — `{ id, reference /* channel_order_number */, channel, status, lines, shipTo, totalMinor, currency, placedAt, receivedAt, updatedAt, shipments: { shipment, trackingNumber, status, events }[], timeline: { at, kind, message }[] }`; timeline filtered by `CLIENT_TIMELINE` (move the set into this file).
  - `GET /v1/orders?status&channel&reference&updatedSince&limit(1..100, default 50)&cursor` → `{ data: ClientOrderSummary[], nextCursor: string | null }` where `ClientOrderSummary` = `ClientOrder` without `lines`, `shipTo`, `shipments`, `timeline`; cursor = base64url of `received_at|id`, ordered `received_at desc, id desc`.
  - `GET /v1/orders/:id` → `ClientOrder` or 404 `not_found`.
  - `GET /v1/stock?sku` → `{ data: { sku, onHand, reserved, available }[] }` where `available = max(0, on_hand − reserved − safety_buffer)`.
  - OpenAPI: swagger `transform` hides every route whose URL does not start with `/v1`; `components.securitySchemes.apiKey = { type: 'http', scheme: 'bearer' }`; Swagger UI at `/docs`, JSON at `/docs/json`. `info.version: '1.0.0'`.

- [ ] **Step 1: Write failing tests** (`read.test.ts`, using `appWithDb` + seeded keys):
  - `GET /v1/orders` without a header → 401 `{ error: 'unauthorized' }`; with a revoked key → 401.
  - Kape Tayo key lists only Kape Tayo orders; `GET /v1/orders/<banig order id>` → 404 `not_found`.
  - `GET /v1/orders/:id` body has no `steps`, `messages`, `run` keys, and every `timeline[].kind` is in `CLIENT_TIMELINE`.
  - Paging: 3 orders, `limit=2` → 2 items + `nextCursor`; following it → 1 item, `nextCursor: null`; a garbage cursor → 400 `invalid_cursor`.
  - `GET /v1/stock` returns `available` computed as above for a seeded level `{on_hand: 10, reserved: 3, safety_buffer: 2}` → `5`.
  - 121st request inside a minute with one key → 429 `rate_limited` with `retry-after` header (test config sets `max` via `config.publicApi.rateLimitPerMinute`, default 120).
  - `GET /docs/json` → `paths` keys all start with `/v1`; `/api/auth/login` absent.
  - `GET /v1/orders?limit=500` → 400 with `{ error: 'invalid_request' }`.
- [ ] **Step 2: Run** `npx vitest run test/public-api/read.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** plugin, read routes, `clientOrderView`, swagger transform/UI; install the two dependencies.
- [ ] **Step 4: Run** `npx vitest run test/public-api/read.test.ts test/dashboard/api.test.ts` — expect PASS (dashboard client view unchanged).
- [ ] **Step 5: Commit** `feat(api): /v1 read API with API-key auth, rate limits and OpenAPI`

---

### Task 3: `POST /v1/orders` with idempotency keys

**Files:**
- Create: `api/src/public-api/idempotency.ts`
- Modify: `api/src/public-api/orders.ts`, `api/src/workflows/fulfillment.ts` (validate step: channel `api` maps SKUs identically), `api/src/jobs.ts` (purge job)
- Test: `api/test/public-api/create-order.test.ts`, extend `api/test/workflows/*` for the `api` channel mapping

**Interfaces:**
- Consumes: `receiveOrder(tx, names, tenantId, order)` (`src/orders/intake.ts`), `clientOrderView` (Task 2).
- Produces:
  - `withIdempotency<T>(tx: Tx, a: { tenantId: string; key: string; method: string; path: string; body: unknown }, fn: () => Promise<{ status: number; body: T }>): Promise<{ status: number; body: T; replayed: boolean }>` — inserts the key row **first** (`on conflict do nothing`), so a concurrent duplicate blocks on the row until the first commits; on conflict loads the row: different `request_hash` (SHA-256 of canonical JSON of method+path+body) → throws `IdempotencyReused` (422 `idempotency_key_reused`); same → returns stored `{status, response}` with `replayed: true` and header `Idempotent-Replayed: true`.
  - Plugin-level `preValidation` on POST: missing/empty/over-255-char `Idempotency-Key` → 400 `idempotency_key_required`.
  - `POST /v1/orders` body (TypeBox, `additionalProperties: false`): `{ reference: string(1..100), customer: {name, email?, phone?}, shipTo: CanonicalOrder['shipTo'], lines: { sku: string, qty: int 1..10000, unitPriceMinor: int ≥0, title?: string }[] (1..100), currency: 'PHP', placedAt?: date-time }`. Maps to `CanonicalOrder` with `channel: 'api'`, `channelOrderId = channelOrderNumber = reference`, `channelSku = sku`.
  - Unknown SKUs (not in the tenant's `inventory_levels`) → 422 `{ error: 'unknown_sku', message: 'Unknown SKU(s): A, B' }` before anything is stored.
  - 201 with `ClientOrder`; an existing `reference` without/with a new idempotency key → 409 `{ error: 'duplicate_reference', orderId }` (from `receiveOrder(...).created === false`).
  - Fulfillment validate: for `channel === 'api'`, `warehouseSku = channelSku` without a `sku_mappings` lookup.
  - Job `idempotency-purge` hourly: delete rows older than 24 h.
  - Audit: `order.created_via_api` with `detail: { apiKeyId }`, `actorId: null`.

- [ ] **Step 1: Write failing tests:**
  - POST without `Idempotency-Key` → 400 `idempotency_key_required`.
  - Valid POST → 201, order row has `channel='api'`, a fulfillment run exists, outbox holds `workflow.advance`.
  - Same key + same body again → 201, same body, header `idempotent-replayed: true`, still one order.
  - Same key + different body → 422 `idempotency_key_reused`.
  - Two identical requests fired with `Promise.all` → one order, both 201 with equal ids.
  - New key + already-used `reference` → 409 `duplicate_reference`.
  - Line with SKU `NOPE-1` → 422 `unknown_sku`, no order row.
  - Body with an extra property → 400 `invalid_request`.
  - Workflow test: an `api` order with warehouse SKU `KAPE-0001` passes validate with no mapping rows.
- [ ] **Step 2: Run** `npx vitest run test/public-api/create-order.test.ts test/workflows` — expect FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** the same — expect PASS.
- [ ] **Step 5: Commit** `feat(api): POST /v1/orders with Idempotency-Key`

---

### Task 4: Business events and fan-out to deliveries

**Files:**
- Create: `api/src/events/publish.ts`, `api/src/webhooks/fanout.ts`
- Modify: `api/src/orders/intake.ts`, `api/src/workflows/fulfillment.ts`, `api/src/inbound/process.ts` (tracking), `api/src/inventory/sync.ts`, `api/src/workflows/orchestrator.ts` (bindings + queue), `api/src/workers/index.ts` (start consumer)
- Test: `api/test/webhooks/events.test.ts`

**Interfaces:**
- Produces:
  - `PUBLIC_EVENTS = ['order.received', 'order.shipped', 'order.cancelled', 'tracking.updated', 'inventory.changed'] as const`; `type PublicEvent`.
  - `publishEvent(tx: Tx, names: TopologyNames, e: { type: PublicEvent; tenantId: string; subjectId?: string; data: object }): Promise<string /* event id */>` — creates the envelope (`correlationId = subjectId ?? new`), inserts `api_events(id = messageId, …)`, enqueues to `names.events` with routing key `eventRoutingKey(type, tenantId)`.
  - Event `data` (no internal fields): `order.received {orderId, reference, channel, status}`; `order.shipped {orderId, reference, shipment, trackingNumber, carrier: 'bilis', partial: boolean}`; `order.cancelled {orderId, reference}`; `tracking.updated {orderId, reference, shipment, trackingNumber, status}`; `inventory.changed {sku, onHand, available}`.
  - Emit points: `receiveOrder` when `created && !opts.cancelled` (and `order.cancelled` when created already cancelled); fulfillment when a shipment's `wms.shipped` is applied (one `order.shipped` per shipment) and in `onState('cancelled')`; `process.ts` after a tracking upsert that moved forward; `syncInventory` per warehouse SKU whose `on_hand` changed (compare before upsert).
  - Orchestrator binding `order.#` narrowed to `order.cancel_requested.#` (otherwise it would receive the new public events and park them as "no run").
  - New work queue `commandQueue(prefix, 'webhooks.fanout')` bound to `events` with routing keys `<type>.#` for each `PUBLIC_EVENTS` entry.
  - `fanOut(tx: Tx, env: Envelope): Promise<number>` — selects enabled subscriptions of `env.tenantId` whose `events` contains `env.type` or `'*'`; inserts `webhook_deliveries(status 'pending', next_attempt_at now())` `on conflict (subscription_id, event_id) do nothing`; returns rows inserted.

- [ ] **Step 1: Write failing tests** (`events.test.ts`, with the `pump`/`happy` flow helpers):
  - Intake of a canonical order writes one `api_events` row `order.received` and an outbox row with routing key `order.received.<tenant>`.
  - Running the happy flow to completion writes exactly one `order.shipped` per shipment (partial-pack flow → two, the first with `partial: true`).
  - Cancelling before WMS acceptance writes `order.cancelled` once.
  - A tracking webhook that moves backwards writes no `tracking.updated`.
  - `fanOut` with subscriptions `['order.shipped']`, `['*']`, a disabled one, and one for another tenant → inserts 2; calling it again with the same envelope → inserts 0.
  - The orchestrator queue's bindings no longer include `order.#` and an `order.shipped.<tenant>` message is not routed to it (topology test against real RabbitMQ).
- [ ] **Step 2: Run** `npx vitest run test/webhooks/events.test.ts test/workflows test/integration/broker.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — expect PASS, plus `npx vitest run test/connectors/e2e.test.ts` still PASS.
- [ ] **Step 5: Commit** `feat(api): public business events and webhook fan-out`

---

### Task 5: Webhook subscription API and URL guard

**Files:**
- Create: `api/src/public-api/webhooks.ts`, `api/src/webhooks/url-guard.ts`
- Modify: `api/src/config.ts` (`publicApi: { rateLimitPerMinute, webhookAllowPrivate }` from `PUBLIC_API_RATE_LIMIT`, `WEBHOOK_ALLOW_PRIVATE`)
- Test: `api/test/public-api/webhooks.test.ts`, `api/test/unit/url-guard.test.ts`

**Interfaces:**
- Consumes: `withIdempotency` (Task 3), `sealSecrets`/`openSecrets`, `PUBLIC_EVENTS` (Task 4).
- Produces:
  - `checkWebhookUrl(url: string, opts: { allowPrivate: boolean; resolve?: (host: string) => Promise<string[]> }): Promise<{ ok: true } | { ok: false; reason: string }>` — requires `https:` unless `allowPrivate`; rejects credentials in the URL, ports other than 443/80/8443 unless `allowPrivate`, and any resolved address in loopback, private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10), CGNAT (100.64/10), unique-local (fc00::/7), `0.0.0.0/8`, `::`, `::1`, or IPv4-mapped forms of these.
  - `POST /v1/webhooks {url, events: (PublicEvent | '*')[] (1..10, unique), description?}` → 201 `{ id, url, events, enabled, description, createdAt, secret /* 'whsec_' + 32 bytes base64url, only here */ }`; 422 `url_not_allowed` with the reason; max 10 subscriptions per tenant → 422 `too_many_subscriptions`.
  - `GET /v1/webhooks`, `GET /v1/webhooks/:id` (no secret), `PATCH /v1/webhooks/:id {url?, events?, enabled?, description?}` (re-enabling resets `consecutive_failures` and `disabled_reason`), `DELETE /v1/webhooks/:id` → 204 (pending deliveries of it marked `failed`, `last_error: 'subscription deleted'`).
  - `POST /v1/webhooks/:id/rotate-secret` → `{ secret }`.
  - `GET /v1/webhooks/:id/deliveries?status&limit&cursor` → `{ data: { id, eventId, eventType, status, attempts, lastStatusCode, lastError, nextAttemptAt, deliveredAt, createdAt }[], nextCursor }`.
  - `GET /v1/events?type&limit&cursor` → last 30 days of `api_events` for the tenant: `{ data: { id, type, createdAt, data }[], nextCursor }` (lets a brand catch up after an outage).
  - Audit for create/update/delete/rotate: `webhook.<verb>`, `actorId: null`, `detail: { apiKeyId, subscriptionId }`.

- [ ] **Step 1: Write failing tests:**
  - `url-guard.test.ts` (table-driven, injected `resolve`): `https://hooks.example.com/x` → ok; `http://hooks.example.com` → not ok (allowPrivate false); `https://user:pw@x.com` → not ok; host resolving to `127.0.0.1`, `10.1.2.3`, `169.254.169.254`, `::1`, `::ffff:192.168.1.1`, `100.64.0.1` → not ok; `http://localhost:8030/sim/brand-hooks/kape-tayo` with `allowPrivate: true` → ok.
  - Create → 201 with `secret` starting `whsec_`; the DB row's `secret_sealed` does not contain it; `GET` never returns `secret`.
  - Create with `url: 'http://169.254.169.254/latest'` → 422 `url_not_allowed`.
  - `events: ['order.exploded']` → 400 `invalid_request`.
  - 11th subscription → 422 `too_many_subscriptions`.
  - Banig Home key: `GET/PATCH/DELETE /v1/webhooks/<kape sub id>` → 404.
  - Rotate → new secret; `openSecrets` of the row yields the new one.
  - `GET /v1/events` lists only own tenant's events, newest first.
- [ ] **Step 2: Run** `npx vitest run test/public-api/webhooks.test.ts test/unit/url-guard.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — expect PASS.
- [ ] **Step 5: Commit** `feat(api): webhook subscription API with SSRF guard`

---

### Task 6: Signed delivery with backoff, resend, and the demo brand receiver

**Files:**
- Create: `api/src/webhooks/signing.ts`, `api/src/webhooks/deliver.ts`, `api/src/sim/brand-hooks.ts`
- Modify: `api/src/jobs.ts` (`webhooks` job every 5 s), `api/src/main.ts` (pass deps), `api/src/sim/index.ts` (register receiver), `api/src/db/seed.ts` (demo subscriptions pointing at the receiver, events `['*']`), `api/src/public-api/webhooks.ts` (resend route)
- Test: `api/test/webhooks/deliver.test.ts`

**Interfaces:**
- Consumes: `checkWebhookUrl` (Task 5), `webhook_deliveries` rows from `fanOut` (Task 4), `raiseAlert` (`src/alerts/alerts.ts`).
- Produces:
  - `signatureHeader(secret: string, body: string, at: Date): string` → `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`; `verifySignature(secret, body, header, now, toleranceSec = 300): boolean` (exported for docs/tests and the receiver).
  - Request: `POST <url>`, body = `JSON.stringify({ id: eventId, type, createdAt, apiVersion: 'v1', data })`, headers `content-type: application/json`, `user-agent: Daloy-Webhooks/1`, `daloy-event-id`, `daloy-event-type`, `daloy-delivery-id`, `daloy-delivery-attempt`, `daloy-signature`. `redirect: 'manual'` (3xx = failure), 10 s timeout via `AbortSignal.timeout`.
  - `BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000]` → at most 6 attempts, then `failed`.
  - `deliverDue(d: { db: Kysely<DB>; secretsKey: string; allowPrivate: boolean; fetch?: typeof fetch; now?: () => Date; resolve?: … }, limit = 20): Promise<{ delivered: number; retried: number; failed: number }>`:
    1. claim (system scope, own tx): `update webhook_deliveries set lease_until = now + 60 s where id in (select id … status='pending' and next_attempt_at <= now and (lease_until is null or lease_until < now) order by next_attempt_at limit $limit for update skip locked) returning …` joined with subscription url/secret/enabled and the event.
    2. per claimed row, **outside a transaction**, in parallel (max 5 at once): re-check the URL with `checkWebhookUrl`, then POST.
    3. record (own tx per row): insert `webhook_attempts`; 2xx → `delivered`, `delivered_at`, subscription `consecutive_failures = 0`; 410 → `failed` and subscription disabled (`disabled_reason: 'endpoint returned 410 Gone'`); other → `attempts+1`, `next_attempt_at = now + BACKOFF_MS[attempts-1]` or `failed` when exhausted (then subscription `consecutive_failures + 1`; at 20 → disabled with reason and a `warning` alert `webhook_disabled`). Always clear `lease_until`.
  - `resendDelivery(tx: Tx, deliveryId: string): Promise<boolean>` — sets `status='pending'`, `next_attempt_at=now()`, `lease_until=null` (attempt history kept); refused (false) while the subscription is disabled. Routes: `POST /v1/webhook-deliveries/:id/resend` (idempotency key required) → 202 `{ status: 'queued' }`, 409 `subscription_disabled`.
  - `/sim/brand-hooks/:slug` (POST) stores headers + body into `sim_brand_inbox` and answers 200, or the status in the `?status=` query (so the demo can show a failing brand endpoint); `GET /sim/brand-hooks/:slug/inbox?limit` returns the last entries.

- [ ] **Step 1: Write failing tests** (`deliver.test.ts`, local `receiver()` from `test/helpers/sim.ts`, `allowPrivate: true`, injected `now`):
  - A pending delivery is POSTed once; the receiver verifies `daloy-signature` with the subscription's secret via `verifySignature`; row → `delivered`, one attempt with `status_code 200`.
  - Receiver answers 500 → `attempts 1`, `next_attempt_at = now + 30 s`, `last_status_code 500`; at `now + 29 s` `deliverDue` sends nothing; at `now + 31 s` it sends again.
  - After the 6th failure → `failed`; subscription `consecutive_failures` incremented.
  - 20 consecutive given-up deliveries → subscription `enabled=false`, an alert `webhook_disabled` exists, new events fan out to it no more.
  - Receiver answers 410 → `failed` immediately, subscription disabled.
  - Receiver hangs → attempt recorded with `error` containing `timeout` after the (test-shortened) timeout; meanwhile a second subscription's delivery in the same batch is delivered (parallelism).
  - Receiver answers 302 → counted as failure, `Location` not followed.
  - Two concurrent `deliverDue` calls → each due delivery POSTed exactly once.
  - A subscription URL that now resolves to `10.0.0.5` (`allowPrivate: false`, injected `resolve`) → attempt recorded with `error: 'url_not_allowed…'`, no request made.
  - `resendDelivery` on a `delivered` row → `pending` again and delivered on the next run with `attempts` incremented; on a disabled subscription → false.
- [ ] **Step 2: Run** `npx vitest run test/webhooks/deliver.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `test/sim` — expect PASS.
- [ ] **Step 5: Commit** `feat(api): signed webhook delivery with backoff, resend and demo receiver`

---

### Task 7: Dashboard: API keys and webhooks

**Files:**
- Create: `api/src/ops/integration-routes.ts`, `web/src/pages/ApiKeys.tsx`, `web/src/pages/Webhooks.tsx`, `web/src/pages/Webhooks.test.tsx`
- Modify: `api/src/app.ts`, `web/src/App.tsx` (routes), `web/src/layout/AppShell.tsx` (nav), `web/src/api/types.ts`, `web/src/pages/OrderDetail.tsx` (webhook deliveries for the order's events, staff only)
- Test: `api/test/dashboard/integrations.test.ts`, `web/src/pages/Webhooks.test.tsx`

**Interfaces:**
- Consumes: `generateApiKey` (Task 1), `resendDelivery` (Task 6).
- Produces (session-cookie routes, existing `requireRole`):
  - `GET /api/api-keys?tenant` (admin) → `{ items: { id, tenantId, tenantName, name, prefix, createdAt, lastUsedAt, revokedAt }[] }`.
  - `POST /api/api-keys { tenantId, name }` (admin) → 201 `{ id, key /* once */, prefix }`; audit `api_key.created`.
  - `DELETE /api/api-keys/:id` (admin) → 204, sets `revoked_at`; audit `api_key.revoked`.
  - `GET /api/webhooks` (admin, engineer, support, client — RLS limits clients) → subscriptions with `tenantName`, `enabled`, `disabledReason`, `consecutiveFailures`, and 24 h counts `{ delivered, pending, failed }`.
  - `GET /api/webhooks/:id/deliveries?status&limit` and `GET /api/webhook-deliveries/:id` (attempts with status code, duration, error, response excerpt).
  - `POST /api/webhook-deliveries/:id/resend` (admin, engineer, support, client-own) → 202; audit `webhook.resent`.
  - `POST /api/webhooks/:id/enable` (admin, engineer) → re-enables, resets failures; audit.
  - Web: **API keys** page (admin nav only): table per tenant, "New key" dialog that shows the key once with a copy button and a "you will not see this again" note, revoke with confirm. **Webhooks** page (staff + client): subscriptions list with health badge, deliveries table (event type, status, attempts, last response code, next attempt) and attempt drill-down, **Resend** button, **Enable** for engineer/admin. Mobile: tables scroll horizontally like existing pages.

- [ ] **Step 1: Write failing tests:**
  - API: support → `POST /api/api-keys` 403; admin create → response has `key`, later `GET` has no `key` and no hash; revoked key → `/v1/orders` 401.
  - API: client sees only own subscriptions and can resend own delivery; resend of another tenant's delivery → 404.
  - Web (`Webhooks.test.tsx`): client role does not see the Enable button; Resend calls `POST /api/webhook-deliveries/<id>/resend` and refreshes the list; disabled subscription shows its `disabledReason`.
- [ ] **Step 2: Run** `npx vitest run test/dashboard/integrations.test.ts` (in `api/`) and `npx vitest run src/pages/Webhooks.test.tsx` (in `web/`) — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — expect PASS.
- [ ] **Step 5: Commit** `feat(web): API keys and webhooks pages`

---

### Task 8: Docs, end-to-end check and full verification

**Files:**
- Create: `docs/api.md`, `api/test/public-api/e2e.test.ts`
- Modify: `README.md` (public API section + `/docs` link), `docs/deploy.md` (new env: `PUBLIC_API_RATE_LIMIT`, `WEBHOOK_ALLOW_PRIVATE` must be unset in production; demo key env vars)

**Interfaces:**
- Consumes: everything above.
- `docs/api.md` sections (exact headings): Authentication · Idempotency · Rate limits · Errors · Pagination · Orders · Stock · Webhooks (events table with payloads, `Daloy-Signature` verification in Node, retry schedule `30 s, 2 min, 10 min, 1 h, 6 h`, dedupe on `Daloy-Event-Id`, auto-disable after 20 failed deliveries or a 410) · Versioning and deprecation (URL major version; additive changes — new fields, new event types, new optional params — ship in v1 and clients must ignore unknown fields; breaking changes only in `/v2`; a deprecated version answers with `Deprecation` and `Sunset` headers (RFC 9745 / RFC 8594) for at least 6 months before removal; event payloads carry `apiVersion`).

- [ ] **Step 1: Write the failing e2e test** (`startLive` helper, real RabbitMQ + simulators): create a subscription to `http://127.0.0.1:<port>/sim/brand-hooks/kape-tayo` (`allowPrivate`), `POST /v1/orders` with a seeded SKU, `drain` + run `deliverDue` until done; assert the inbox received `order.received` then `order.shipped` for that order with valid signatures, and `GET /v1/orders/:id` shows `status: 'shipped'` with a tracking number.
- [ ] **Step 2: Run** `npx vitest run test/public-api/e2e.test.ts` — expect FAIL until wiring gaps are fixed, then PASS.
- [ ] **Step 3: Write `docs/api.md`, README and deploy notes.**
- [ ] **Step 4: Full verification** (Postgres.app on :5435 up with `LC_ALL=en_US.UTF-8 kita/scripts/pg.sh up`, RabbitMQ from brew running):
  - `cd api && npm run typecheck && npm run lint && npm test` — expect 0 errors, all tests pass (251 + new).
  - `cd web && npm run typecheck && npm test && npm run build` — expect pass.
  - Browser: `npm run dev` in both, sign in as admin → create a key → `curl -H "Authorization: Bearer <key>" -H "Idempotency-Key: t1" localhost:8030/v1/orders -d …` → order appears; Webhooks page shows deliveries; `/docs` renders Swagger UI with only `/v1` paths.
- [ ] **Step 5: Commit** `docs: public API and webhooks guide; Plan 6 e2e` and push after the owner's OK.

---

## Rulings

- **Deliveries are table-driven, not RabbitMQ retry tiers.** The tiers end in parking → dead letters, which are for Daloy's own failures; a brand's broken endpoint must not flood staff's dead-letter queue or the 10,000-message cap. The broker still carries the events (fan-out consumer), so other consumers (Plan 7 clustering) can bind later.
- **Failure events stay internal.** `workflow.failed` is not a public event; brands see `status` via the API. Cost if wrong: one more event type later (additive).
- **`/v1` order lines carry warehouse SKUs** and are checked against the tenant's stock rows at POST, so a B2B order never sits in a mapping hold. Cost if wrong: brands with their own SKU codes need a mapping — add `channel = 'api'` mappings later without breaking the API.
- **No cancel endpoint in `/v1` yet** (spec §8.3 lists create/read/stock/subscriptions only). Additive later.
- **API keys use SHA-256, not argon2:** 256-bit random keys cannot be brute-forced, and argon2 on every request would cost ~50 ms of Render's free CPU.
- **Rate limit is in memory** (one process per deploy, spec §5). A restart resets counters; acceptable.
- **Signature scheme `t=…,v1=…`** (timestamp in the signed string) so replayed captures can be rejected by tolerance; same shape brands know from Stripe-style webhooks.
- **Idempotency rows are kept 24 h**; the same `reference` after that is still refused by the order's unique `(tenant, channel, channel_order_id)` → 409 `duplicate_reference`.
- **Inventory events come from the sync only** (on-hand changes), not every reservation, to keep volume inside CloudAMQP's 1M messages/month.
