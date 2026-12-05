# Daloy Plan 2: Simulators and Chaos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Five simulated partner systems that Daloy will talk to over HTTP, each with its own credentials, data, rate limits and failure modes; a chaos engine and named scenarios that trigger failures on demand; and a demo generator that places orders.

**Architecture:** The simulators live in the same Node process under `/sim/*`, but behave like separate systems: their own tables in a `sim` Postgres schema, their own credentials, and they are only reached over HTTP (Daloy code never calls them as functions). Asynchronous partner behaviour (warehouse progress, carrier tracking, webhook delivery, order generation) is driven by one simulator clock with `tick(now)` functions, so tests control time.

**Tech Stack:** as Plan 1, plus `fast-xml-parser` for the SOAP simulator.

**Spec:** `docs/superpowers/specs/2026-12-05-daloy-design.md` (§7 Connectors and simulators, §10 Demo script, §12 phase 2). Plan 1 is merged (`main` at `1eab5f8`).

## Global Constraints

- Everything in Plan 1's Global Constraints still applies (₱0, Node 24 target, ports, fictional names, no secrets in the repo, commit trailer, the owner's batch-verification preference).
- Fictional partner names: **Palengke Marketplace** (the Shopee-like marketplace), **Sari Retail Group** (the B2B SOAP retailer), **Pantalan WMS** (the 3PL's warehouse), **Bilis Express** (the carrier). Shopify keeps its name: it is a real integration target and the simulator mirrors its public API shapes, not its branding.
- Simulators are reached only over HTTP. Daloy-side code (Plans 3–4) must never import from `src/sim/`.
- Channel accounts belong to one tenant; Pantalan WMS and Bilis Express accounts are shared (tenant `null`) and identify the brand by `clientCode` on every call.
- Channel chaos is per account; WMS and carrier chaos is global (account `null`).
- Webhook signatures: Shopify-style `X-Shopify-Hmac-Sha256` = base64 HMAC-SHA256 of the raw body; every other simulator sends `X-Sim-Signature` = hex HMAC-SHA256 of `${timestamp}.${rawBody}` with `X-Sim-Timestamp`.
- Demo generator: about one order every **20 seconds**, only while the process runs; `SIM_SPEED` multiplies simulated progress (default 1).
- Every simulator's API is documented in `docs/partners/*.md`. Plan 7's RAG indexes those files, so they are written as real partner docs: endpoints, auth, errors, rate limits, webhooks.

## Review Focus

- **A webhook target that is down or slow** (Daloy asleep on Render, or its endpoint missing until Plan 4): deliveries retry with backoff and finally show as `failed`; the dispatcher never blocks on one slow target. Test in Task 3.
- **Chaos settings that never expire** (someone starts a storm and closes the tab): every chaos setting and scenario has an expiry; after it, the simulator behaves normally. Test in Task 2.
- **Concurrent requests racing on one simulator order** (cancel while the warehouse ticks it to shipped): the state machine allows only legal transitions; the loser gets 409. Test in Task 6.
- **Malformed requests from Daloy** (bad JSON, missing fields, a SOAP body that isn't XML): a 400 (or SOAP fault) with a clear message, never a 500. Tests in Tasks 4–6.
- **The generator running while nobody watches** on the free plan: it stops when `SIM_GENERATOR=off` or when no dashboard has called `/api/sim/heartbeat` for 15 minutes, so the CloudAMQP message quota isn't spent overnight. Test in Task 7.

---

## File structure

```
api/
  migrations/0004_simulators.sql      sim schema: accounts, products, inventory, orders, wms_orders,
                                      shipments, chaos, scenario_runs, webhook_deliveries, generator
  src/sim/
    config.ts                         SimConfig from env
    seed.ts                           accounts, catalogue, stock (idempotent)
    signing.ts                        HMAC helpers shared by simulators
    chaos.ts                          settings, cache, Fastify hook, expiry
    webhooks.ts                       enqueue + dispatcher tick
    rate-limit.ts                     token bucket per account
    shopify/  routes.ts  store.ts
    palengke/ routes.ts  store.ts
    retailer/ routes.ts  store.ts     SOAP endpoint + PO push
    wms/      routes.ts  store.ts  tick.ts
    carrier/  routes.ts  store.ts  tick.ts
    scenarios.ts                      named scenarios
    generator.ts                      demo order generator
    clock.ts                          startSimClock(): runs every tick on an interval
    admin-routes.ts                   /api/sim/* for staff (chaos, scenarios, generator, heartbeat)
    index.ts                          registerSimulators(app, deps)
  test/sim/…                          one file per simulator + chaos, webhooks, scenarios, generator
docs/partners/  shopify.md  palengke.md  sari-retail.md  pantalan-wms.md  bilis-express.md
```

Shared types (defined in the task that first needs them):

```ts
// src/sim/config.ts (Task 1)
export interface SimConfig {
  enabled: boolean;          // SIM_ENABLED, default true
  speed: number;             // SIM_SPEED, default 1
  generator: 'on' | 'off';   // SIM_GENERATOR, default 'on'
  daloyBaseUrl: string;      // DALOY_BASE_URL, default http://localhost:8030 — where simulators send webhooks
  publicBaseUrl: string;     // PUBLIC_BASE_URL, default http://localhost:8030 — base of /sim/* URLs Daloy calls
}

// src/sim/chaos.ts (Task 2)
export type SimSystem = 'shopify' | 'palengke' | 'retailer' | 'wms' | 'carrier';
export interface ChaosSettings {
  latencyMs?: number;              // added to every response
  errorRate?: number;              // 0–1, respond 500
  rateLimitStorm?: boolean;        // every request 429, Retry-After: 5
  timeoutRate?: number;            // 0–1, hold the response 30 s then 504
  malformedRate?: number;          // 0–1, respond 200 with a truncated JSON body
  duplicateWebhookRate?: number;   // 0–1, send a webhook twice
  outOfOrderWebhooks?: boolean;    // deliver due webhooks in random order with jitter
  expiredTokens?: boolean;         // auth fails 401 token_expired (palengke, shopify)
  partialShipmentRate?: number;    // wms: 0–1, pack only part of the lines
  rejectSkus?: string[];           // wms: these SKUs are "unknown" (422)
  cancelAfterPacking?: boolean;    // channel sims: cancel the next order the WMS packs
}
```

---

### Task 1: Simulator schema, seed, config; CI action versions

**Files:**
- Create: `api/migrations/0004_simulators.sql`, `api/src/sim/config.ts`, `api/src/sim/seed.ts`, `api/src/sim/signing.ts`
- Modify: `api/src/db/schema.ts` (add `sim.*` tables to `DB`), `api/src/db/seed.ts` (call `seedSimulators` after tenants), `.github/workflows/ci.yml` and `deploy.yml` (`actions/checkout@v5`, `actions/setup-node@v5`)
- Test: `api/test/sim/seed.test.ts`, `api/test/unit/signing.test.ts`

**Interfaces:**
- Produces: `loadSimConfig(env): SimConfig`; `seedSimulators(db: Kysely<DB>): Promise<void>` (idempotent); `hmacBase64(secret, body): string`, `hmacHex(secret, data): string`, `simSignatureHeaders(secret, body, now = new Date()): Record<'x-sim-signature' | 'x-sim-timestamp', string>`, `safeEqual(a: string, b: string): boolean` (timing-safe).

**0004 contents** (schema `sim`; no RLS: simulators are "other companies", reached only by the simulator routes, which run under `{ kind: 'system' }`; grants to `daloy_app`):
- `sim.accounts(id uuid pk, system text check in SimSystem, tenant_slug text null, name text, credentials jsonb not null, webhook_url text null, created_at)`; unique `(system, tenant_slug)` with nulls not distinct.
  Credentials by system — shopify `{ shopDomain, accessToken, webhookSecret }`; palengke `{ partnerId, partnerKey, shopId, accessToken, accessTokenExpiresAt, refreshToken }`; retailer `{ username, password, webhookSecret }`; wms `{ apiKey, webhookSecret }`; carrier `{ apiKey, webhookSecret }`. All secrets random at seed (`randomBytes(24).toString('base64url')`).
- `sim.products(id bigint identity pk, tenant_slug text, channel_sku text, warehouse_sku text, title text, price_minor int, currency text)`; unique `(tenant_slug, channel_sku)`. Channel SKUs deliberately differ from warehouse SKUs (`KT-ARABICA-250` vs `KAPE-0001`) so Plan 4 needs a mapping.
- `sim.inventory(client_code text, warehouse_sku text, on_hand int not null, primary key (client_code, warehouse_sku))`.
- `sim.orders(id uuid pk, account_id uuid references sim.accounts, external_id text, number text, status text, payload jsonb, created_at, updated_at)`; unique `(account_id, external_id)`.
- `sim.wms_orders(id uuid pk, client_code text, external_ref text, lines jsonb, ship_to jsonb, status text check in ('accepted','picking','packed','labelled','shipped','cancelled'), packed jsonb, label jsonb, next_step_at timestamptz, created_at, updated_at)`; unique `(client_code, external_ref)`.
- `sim.shipments(tracking_number text pk, client_code text, service text, parcel jsonb, ship_to jsonb, status text check in ('label_created','picked_up','in_transit','out_for_delivery','delivered','voided'), events jsonb default '[]', next_step_at timestamptz, created_at)`.
- `sim.chaos(id bigint identity pk, system text, account_id uuid null references sim.accounts, settings jsonb not null, expires_at timestamptz not null, created_at)`; one active row per `(system, account_id)` (newer replaces older).
- `sim.scenario_runs(id bigint identity pk, scenario text, started_by uuid, started_at, ends_at)`.
- `sim.webhook_deliveries(id bigint identity pk, account_id uuid, system text, topic text, url text, headers jsonb, body text, status text check in ('pending','delivered','failed'), attempts int default 0, next_attempt_at timestamptz, last_status int, last_error text, created_at)`; index `(status, next_attempt_at)`.
- `sim.generator_state(id int pk check (id = 1), last_heartbeat_at timestamptz, last_order_at timestamptz)`.

**Seed values:** tenants `kape-tayo`, `banig-home`, `lakad` each get a `shopify`, `palengke` and `retailer` account (shop domains `kape-tayo.myshopify.test` etc.); one `wms` and one `carrier` account with `tenant_slug` null; client codes `KAPE`, `BANIG`, `LAKAD`; 4 products per tenant (prices in PHP minor units); `on_hand` 40–120 per SKU; webhook URLs `${daloyBaseUrl}/hooks/<system>/<accountId>` (Plan 4 implements them).

- [ ] **Step 1: Write the failing tests**
  - `seedSimulators twice leaves 11 accounts, 12 products, 12 inventory rows` (3 tenants × 3 channels + wms + carrier).
  - `channel SKUs differ from warehouse SKUs for every product`.
  - `wms and carrier accounts have no tenant`.
  - `hmacBase64 matches a known Shopify example` (fixed secret/body → fixed digest computed once and pinned).
  - `safeEqual is false for different lengths and true for equal strings`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(sim): simulator schema, seed and signing helpers`

---

### Task 2: Chaos engine and admin API

**Files:**
- Create: `api/src/sim/chaos.ts`, `api/src/sim/admin-routes.ts` (chaos part)
- Test: `api/test/sim/chaos.test.ts`

**Interfaces:**
- Produces:
  - `getChaos(db, system: SimSystem, accountId: string | null, now?: Date): Promise<ChaosSettings>` — the active, unexpired row, or `{}`. Cached for 1 s per key.
  - `setChaos(db, system, accountId, settings: ChaosSettings, ttlSeconds: number): Promise<void>` — `ttlSeconds` 1–3600 (default 600); replaces any active row.
  - `clearChaos(db, system?, accountId?): Promise<void>`
  - `chaosHook(system, resolveAccountId: (req) => string | null): onRequestHookHandler + onSendHookHandler` — applies latency, error (500 `{"error":"internal_error"}`), storm (429, `Retry-After: 5`, `{"error":"rate_limited"}`), timeout (wait 30 s × 1/SIM_SPEED, then 504), malformed (truncate the JSON body at half its length). A random source is injectable for tests: `chaosHook(system, resolve, { random })`.
  - Admin routes (`requireRole('admin', 'engineer')`): `GET /api/sim/chaos` (all active rows), `PUT /api/sim/chaos` body `{ system, accountId?, settings, ttlSeconds? }`, `DELETE /api/sim/chaos` (clear all). Every change is audited (`sim.chaos_set`, `sim.chaos_cleared`).

- [ ] **Step 1: Write the failing tests**
  - `no chaos row → {}`; `set then get returns the settings`; `expired row → {}` (now = expires_at + 1 ms).
  - `newer setting replaces the older one for the same system/account`.
  - `ttlSeconds 0 or 3601 → 400` through the API.
  - Hook on a dummy route with `random: () => 0`: `errorRate 1 → 500`; `rateLimitStorm → 429 with Retry-After 5`; `malformedRate 1 → body is not valid JSON`; `latencyMs 200 → response takes ≥ 200 ms`.
  - `support role gets 403 on PUT /api/sim/chaos`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Commit** — `feat(sim): chaos settings with expiry, request hook and admin API`

---

### Task 3: Simulator webhook dispatcher

**Files:**
- Create: `api/src/sim/webhooks.ts`
- Test: `api/test/sim/webhooks.test.ts` (a local `http.createServer` receiver on port 0)

**Interfaces:**
- Produces:
  - `enqueueWebhook(db, d: { accountId: string | null; system: SimSystem; topic: string; url: string; body: string; headers: Record<string, string> }): Promise<void>`
  - `dispatchDue(db, now: Date, opts?: { fetchImpl?: typeof fetch; random?: () => number; limit?: number /* 20 */ }): Promise<{ delivered: number; failed: number; retried: number }>`
- **Rules:** due rows (`status='pending' and next_attempt_at <= now`, `for update skip locked`); POST with a 5 s timeout; 2xx → `delivered`; anything else → `attempts + 1`, retry after **10 s, 1 min, 5 min, 30 min** (÷ SIM_SPEED), `failed` after the 5th attempt; `last_status` / `last_error` recorded. Requests in a batch run concurrently (`Promise.allSettled`), so one slow target never blocks the others. Chaos for the row's system/account: `duplicateWebhookRate` sends the same body twice (same webhook id header); `outOfOrderWebhooks` shuffles the batch and adds 0–2 s jitter.

- [ ] **Step 1: Write the failing tests**
  - `delivers a due webhook with its headers and body`.
  - `a 500 is retried after 10 s, then delivered` (two `dispatchDue` calls with `now` advanced).
  - `5 failures → failed with last_status`.
  - `a target that never answers times out without delaying other deliveries` (one hanging receiver, one normal; the normal one is delivered within 1 s).
  - `duplicateWebhookRate 1 → the receiver gets the same webhook id twice`.
  - `rows not yet due are not sent`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Commit** — `feat(sim): webhook dispatcher with retries, duplicates and reordering`

---

### Task 4: Shopify and Palengke simulators

**Files:**
- Create: `api/src/sim/rate-limit.ts`, `api/src/sim/shopify/{routes,store}.ts`, `api/src/sim/palengke/{routes,store}.ts`, `docs/partners/shopify.md`, `docs/partners/palengke.md`
- Test: `api/test/sim/shopify.test.ts`, `api/test/sim/palengke.test.ts`

**Interfaces:**
- `tokenBucket(key: string, ratePerSec: number, burst: number): boolean` (in memory).
- `createChannelOrder(db, accountId: string, input: { lines: { channelSku: string; qty: number }[]; customer: SimCustomer }): Promise<SimOrder>` — used by the generator; for Shopify it also enqueues `orders/create`.
- `cancelChannelOrder(db, accountId, externalId): Promise<void>` — sets status `cancelled`; Shopify enqueues `orders/cancelled`.
- `type SimCustomer = { name: string; phone: string; email: string; address: { line1: string; city: string; province: string; postalCode: string; country: 'PH' } }` (synthetic only).

**Shopify simulator** (`/sim/shopify/:shopDomain/admin/api/2026-01/graphql.json`, POST):
- Auth `X-Shopify-Access-Token`; wrong → 401 `{"errors":"[API] Invalid API key or access token"}`; `expiredTokens` chaos → 401.
- Requests are `{ operationName, variables, query }`. The simulator dispatches on **`operationName`** and ignores `query` (documented in `docs/partners/shopify.md` as a simulator limitation). Operations:
  - `OrdersSince { updatedAtMin, after }` → `{ data: { orders: { nodes: [Order], pageInfo: { hasNextPage, endCursor } } } }` (page size 25)
  - `OrderCancelState { id }` → order with `cancelledAt`
  - `FulfillmentCreate { orderId, trackingNumber, trackingCompany, lineItems }` → `{ data: { fulfillmentCreate: { fulfillment: { id, status }, userErrors: [] } } }`; a cancelled order → `userErrors: [{ field: ['orderId'], message: 'Order is cancelled' }]`
  - `InventorySet { sku, available }` → `{ data: { inventorySetQuantities: { userErrors: [] } } }`; unknown SKU → userError
  - unknown operation → 200 `{ errors: [{ message: 'Unknown operation' }] }` (as GraphQL does)
- Throttle: bucket 2/s, burst 40 → 429 `{"errors":"Throttled"}` with `Retry-After: 1`.
- Webhooks: topics `orders/create`, `orders/cancelled`; headers `X-Shopify-Topic`, `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id` (uuid), `X-Shopify-Hmac-Sha256`.
- Money as strings with currency (`{ amount: "450.00", currencyCode: "PHP" }`), ids as `gid://shopify/Order/<n>`.

**Palengke Marketplace simulator** (`/sim/palengke/api/v2/...`):
- Every request carries query `partner_id`, `timestamp` (unix s), `access_token`, `shop_id`, `sign` = hex HMAC-SHA256(partnerKey, `${partnerId}${path}${timestamp}${accessToken}${shopId}`). Timestamp older than 300 s → 403 `invalid_timestamp`; bad sign → 403 `invalid_sign`; expired token → 401 `token_expired`.
- `POST /auth/access_token/refresh { refresh_token }` (signed without access_token) → new `access_token` valid **4 hours** and a rotated `refresh_token`; the old refresh token stops working.
- `GET /order/get_order_list?time_from&time_to&cursor&page_size≤100` → `{ response: { order_list: [{ order_sn, order_status, update_time }], more, next_cursor } }`; `time_to - time_from` > 15 days → 400 `invalid_time_range`.
- `GET /order/get_order_detail?order_sn_list=a,b` (≤ 50) → full orders (items with `model_sku`, `buyer_username`, `recipient_address`).
- `POST /logistics/ship_order { order_sn, tracking_number }` → 200 `{}`; already shipped → 400 `order_already_shipped`; cancelled → 400 `order_cancelled`.
- `POST /product/update_stock { item_sku, stock }`.
- Rate limit 10/s per shop → 429 `too_many_requests`.
- Order status flow: `READY_TO_SHIP` → `SHIPPED` (after ship_order) or `CANCELLED`.

- [ ] **Step 1: Write the failing tests** (Fastify `inject` against an app with simulators registered and seeded)
  - Shopify: `wrong token → 401`; `OrdersSince pages 30 orders as 25 + 5 with the cursor`; `FulfillmentCreate on a cancelled order returns a userError, not an HTTP error`; `createChannelOrder enqueues orders/create whose HMAC verifies with the webhook secret`; `41 rapid requests → at least one 429 with Retry-After`; `non-JSON body → 400`.
  - Palengke: `valid signature → 200`; `bad sign → 403 invalid_sign`; `timestamp 301 s old → 403`; `refresh rotates tokens and the old refresh token fails`; `expired access token → 401 token_expired`; `ship_order twice → second is 400 order_already_shipped`; `16-day range → 400`.
- [ ] **Step 2–4:** fail, implement, pass. Both route plugins use `chaosHook`.
- [ ] **Step 5: Commit** — `feat(sim): Shopify and Palengke Marketplace simulators`

---

### Task 5: Sari Retail (SOAP) and Bilis Express simulators

**Files:**
- Create: `api/src/sim/retailer/{routes,store}.ts`, `api/src/sim/carrier/{routes,store,tick}.ts`, `docs/partners/sari-retail.md`, `docs/partners/bilis-express.md`
- Test: `api/test/sim/retailer.test.ts`, `api/test/sim/carrier.test.ts`

**Sari Retail Group** (B2B, SOAP 1.1):
- **Outbound POs:** `createPurchaseOrder(db, accountId, lines)` enqueues a SOAP request (via the Task 3 dispatcher, topic `PurchaseOrder`) to the account's `webhook_url`: envelope `soap:Envelope/soap:Body/sari:SubmitPurchaseOrder` with `PONumber` (`SRG-PO-<6 digits>`), `OrderDate`, `ShipTo` (store branch address), `Lines/Line` (`LineNo`, `BuyerItemCode` = channel SKU, `Qty`, `UnitCost`). Headers `Content-Type: text/xml; charset=utf-8`, `SOAPAction: "urn:sari:SubmitPurchaseOrder"`, plus `X-Sim-Signature`.
- **Inbound ship notices:** `POST /sim/retailer/soap` with HTTP Basic auth (account username/password), `SOAPAction: "urn:sari:SubmitShipNotice"`, body `sari:SubmitShipNotice` (`PONumber`, `ShipDate`, `Carrier`, `TrackingNumber`, `Lines/Line` `LineNo` + `QtyShipped`). Response `sari:SubmitShipNoticeResponse/Accepted = true`.
- Errors are **SOAP faults** (HTTP 500, `soap:Fault` with `faultcode` `soap:Client` / `soap:Server` and `faultstring`): bad auth → `soap:Client` "Authentication failed" (HTTP 401 is *not* used; many legacy partners fault instead); body not XML → `soap:Client` "Malformed XML"; unknown PO → `soap:Client` "Unknown PONumber"; quantity above ordered → `soap:Client` "QtyShipped exceeds ordered quantity".

**Bilis Express** (REST, `/sim/bilis/v1`, header `Authorization: Bearer <apiKey>`, body `clientCode` on every call):
- `POST /rates { clientCode, parcel: { weightGrams, lengthCm, widthCm, heightCm }, shipTo }` → `{ rates: [{ service: 'STANDARD', amountMinor, currency: 'PHP', etaDays: 3 }, { service: 'EXPRESS', …, etaDays: 1 }] }`; price = base + per-500 g step (values in the store file; Metro Manila postal codes `1000–1999` cheaper).
- `POST /shipments { clientCode, service, parcel, shipTo, reference }` → `201 { trackingNumber: 'BX' + 10 digits, labelUrl, status: 'label_created' }`; idempotent on `(clientCode, reference)` → same shipment.
- `POST /shipments/:tn/void` → 200; after `picked_up` → 409 `already_picked_up`.
- `GET /shipments/:tn` → shipment with events.
- **Tick** `carrierTick(db, now)`: `label_created` → `picked_up` (after 2 min ÷ speed, only if the WMS order is `shipped` — the carrier store reads `sim.wms_orders` by reference) → `in_transit` (+5 min) → `out_for_delivery` (+10 min) → `delivered` (+5 min); each step appends an event and enqueues webhook `tracking.updated` to the carrier account's `webhook_url` (`X-Sim-Signature`).

- [ ] **Step 1: Write the failing tests**
  - Retailer: `createPurchaseOrder enqueues a SOAP envelope that parses and carries the PO lines`; `ship notice with good auth → Accepted`; `bad auth → soap:Client fault`; `non-XML body → soap:Client Malformed XML`; `QtyShipped above ordered → fault`.
  - Carrier: `rates: EXPRESS costs more than STANDARD; Metro Manila cheaper than Cebu`; `buying twice with one reference returns one tracking number`; `void after pickup → 409`; `tick moves a shipment through every status and enqueues one webhook per step` (advance `now`); `wrong api key → 401`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Commit** — `feat(sim): Sari Retail SOAP and Bilis Express simulators`

---

### Task 6: Pantalan WMS simulator

**Files:**
- Create: `api/src/sim/wms/{routes,store,tick}.ts`, `docs/partners/pantalan-wms.md`
- Test: `api/test/sim/wms.test.ts`

**API** (`/sim/wms/v1`, header `X-Api-Key`):
- `POST /orders { clientCode, externalRef, lines: [{ sku, qty }], shipTo }` → `201 { id, status: 'accepted' }`. Unknown SKU (not in `sim.inventory` for that client, or in chaos `rejectSkus`) → `422 { error: 'unknown_sku', skus: [...] }`. Not enough stock → `422 { error: 'insufficient_stock', skus }`. Same `(clientCode, externalRef)` again → `200` with the existing order (idempotent). Missing fields → 400.
- `POST /orders/:id/cancel` → 200 `{ status: 'cancelled' }` from `accepted`/`picking`/`packed`/`labelled`; from `shipped` → `409 { error: 'already_shipped' }`; already cancelled → 200 (idempotent). Cancelling releases stock.
- `POST /orders/:id/label { trackingNumber, labelUrl }` → allowed only in `packed` → status `labelled`; otherwise 409 `invalid_state`.
- `GET /orders/:id`, `GET /inventory?clientCode=` → `[{ sku, onHand, reserved, available }]`.

**Tick** `wmsTick(db, now)` (all transitions are `update … where id = $1 and status = $expected`, so a concurrent cancel wins or loses cleanly):
- `accepted` → `picking` after 1 min ÷ speed; stock is reserved at accept.
- `picking` → `packed` after 2 min: computes `packed = { weightGrams, dims, lines }`; with `partialShipmentRate` chaos, packs only part of the first line and records the rest as `backordered`. Webhook `order.packed`. If the order's channel account has `cancelAfterPacking` chaos, the channel simulator cancels the channel order now (Shopify enqueues `orders/cancelled`).
- `labelled` → `shipped` after 1 min: stock leaves; webhook `order.shipped` with tracking number.
- Webhooks go to the WMS account's `webhook_url` with `X-Sim-Signature`; body `{ event, orderId, externalRef, clientCode, at, data }`.

- [ ] **Step 1: Write the failing tests**
  - `unknown SKU → 422 with the SKU list`; `rejectSkus chaos makes a known SKU unknown`.
  - `same externalRef twice → one order`.
  - `tick: accepted → picking → packed (webhook) ; label → labelled → shipped (webhook)`.
  - `cancel after shipped → 409; cancel while picking → cancelled and stock released`.
  - `a cancel racing the tick that ships: exactly one wins` (run `wmsTick` and the cancel request concurrently on a `labelled` order whose step is due; final status is `shipped` with cancel 409, or `cancelled` with no `order.shipped` webhook).
  - `partialShipmentRate 1 → packed lines total less than ordered and backordered is set`.
  - `bad X-Api-Key → 401`; `non-JSON → 400`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Commit** — `feat(sim): Pantalan WMS simulator with async progress and webhooks`

---

### Task 7: Scenarios, demo generator, clock, wiring and docs

**Files:**
- Create: `api/src/sim/scenarios.ts`, `api/src/sim/generator.ts`, `api/src/sim/clock.ts`, `api/src/sim/index.ts`; finish `api/src/sim/admin-routes.ts`
- Modify: `api/src/app.ts` (register simulators when `simConfig.enabled`), `api/src/main.ts` (start the sim clock; stop it first on shutdown), `README.md` (simulators section), `.env.example` (SIM_* vars)
- Test: `api/test/sim/scenarios.test.ts`, `api/test/sim/generator.test.ts`, `api/test/sim/clock.test.ts`

**Interfaces:**
- `SCENARIOS: Record<ScenarioName, { title: string; description: string; apply(db, ctx): Promise<void>; durationSeconds: number }>` with `ScenarioName = 'carrier-429-storm' | 'shopify-outage' | 'wms-unknown-sku' | 'cancel-after-packing'`:
  - `carrier-429-storm`: carrier `rateLimitStorm` for **120 s**.
  - `shopify-outage`: Kape Tayo's Shopify account `errorRate 1` for **600 s**.
  - `wms-unknown-sku`: WMS `rejectSkus` = one SKU from the next generated order, for 300 s; the generator's next order uses that SKU.
  - `cancel-after-packing`: Kape Tayo's Shopify account `cancelAfterPacking` for 300 s.
- `runScenario(db, name, by: SessionUser): Promise<{ endsAt: string }>` — records `sim.scenario_runs`, audits `sim.scenario_started`.
- `generateOrder(db, now, random): Promise<{ system; accountId; externalId } | null>` — picks a tenant and channel (Shopify 50 %, Palengke 35 %, Sari Retail 15 %), 1–3 lines from that tenant's catalogue, a synthetic Filipino customer from fixed name/city lists.
- `generatorTick(db, now, cfg, random)` — places one order if `cfg.generator === 'on'`, the last order was ≥ 20 s ÷ speed ago, and a heartbeat arrived within 15 minutes.
- `startSimClock(db, cfg, { intervalMs = 1000 }): { stop(): Promise<void> }` — each interval runs `wmsTick`, `carrierTick`, `dispatchDue`, `generatorTick` in that order; an error in one is logged and doesn't stop the others.
- Admin routes: `GET /api/sim/scenarios` (list with titles), `POST /api/sim/scenarios/:name` (admin, engineer, **support** may run scenarios — they're for demos), `POST /api/sim/heartbeat` (any signed-in user), `GET /api/sim/status` (generator on/off, last order, pending webhooks, active chaos).
- `registerSimulators(app, { db, simConfig })` mounts all simulator routes and the admin routes.

- [ ] **Step 1: Write the failing tests**
  - `each scenario sets chaos that expires at its duration`; `unknown scenario → 404`; `client role → 403`.
  - `generator places nothing without a heartbeat in the last 15 minutes`; `with a heartbeat, one order per 20 s`; `SIM_GENERATOR=off → none`; `generated Shopify order enqueues orders/create`.
  - `clock: an error in wmsTick does not stop dispatchDue from running`.
  - `the app without SIM_ENABLED has no /sim routes (404)`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Run the whole suite, typecheck and lint** — `cd api && npm run lint && npm run typecheck && npm test` → all PASS. Batch verification point.
- [ ] **Step 6: Commit** — `feat(sim): scenarios, demo generator, simulator clock; docs`
