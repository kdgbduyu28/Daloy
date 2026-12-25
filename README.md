# Daloy

Daloy ("flow") is the integration hub of a fictional third-party logistics company,
**Pantalan Logistics**. Orders from several client brands' sales channels flow through Daloy to
one warehouse and a carrier, and shipping and tracking updates flow back to each channel. Every
message is either delivered or held for a person to fix and replay. Nothing is silently lost.

The people using it are the 3PL's support and integration staff. Each client brand also gets a
read-only view of its own orders. All data is synthetic; partner systems are simulated, plus one
real Shopify development store.

> Status: **Plans 1–5**: foundation (tenancy, roles, outbox, retries, dead letters), simulated
> partners, the fulfillment workflow with compensation, real connectors, and the dashboard.
> Design: [`docs/superpowers/specs/2026-12-05-daloy-design.md`](docs/superpowers/specs/2026-12-05-daloy-design.md).

## Architecture

```
 channels (Shopify, Shopee-like, B2B SOAP) ─▶ Daloy API (Fastify) ─▶ Postgres (state + outbox)
                                                     ▲                     │ relay, publisher confirms
                                                     │                     ▼
                                   workers + orchestrator ◀──────── RabbitMQ
                                                                 events · commands · retry tiers · parking
                                                                           │
                                        warehouse and carrier (simulated) ◀┘
```

- **Outbox:** a state change and the messages it causes are written in one transaction; a relay
  publishes them with publisher confirms. A crash can cause a re-publish, never a loss.
- **Idempotent consumers:** each handler records `(consumer, messageId)` in its own transaction,
  so duplicate deliveries are skipped. Delivery is at-least-once, not exactly-once.
- **Retries:** one RabbitMQ queue per delay (30 s, 2 min, 10 min, 1 h). Expired retries return to
  their work queue through a headers exchange. Permanent errors and the 5th failure are parked.
- **Dead letters:** parked messages are copied into Postgres, where staff list, inspect, replay
  (engineers may edit the payload first) or discard them with a reason. Everything is audited.
- **Row-level security:** every table forces RLS; a query without a scope sees nothing.

Stack: Node 24, TypeScript, Fastify 5 + TypeBox (OpenAPI), Kysely + plain SQL migrations,
PostgreSQL, RabbitMQ (`amqplib`), argon2 sessions, Vitest.

## Simulated partners

Daloy talks to five partner systems, all simulated inside the same server under `/sim/*` with
their own data and credentials: Shopify (GraphQL + HMAC webhooks), Palengke Marketplace (a
Shopee-style signed REST API), Sari Retail Group (SOAP/XML), Pantalan WMS (REST + webhooks) and
Bilis Express (courier REST + tracking webhooks). Daloy reaches them only over HTTP. Their API
docs are in [docs/partners](docs/partners/README.md).

- **Chaos**: engineers can add latency, 500s, 429 storms, timeouts, truncated bodies, duplicate or
  out-of-order webhooks, expired tokens, partial shipments and unknown SKUs, each with an expiry
  (`PUT /api/sim/chaos`).
- **Scenarios** (`POST /api/sim/scenarios/:name`): carrier 429 storm, Shopify outage, WMS rejects
  an unknown SKU, customer cancels after packing.
- **Demo orders**: about one every 20 seconds, only while someone has the dashboard open (it sends
  `POST /api/sim/heartbeat`), so a sleeping free-tier server stays quiet.
- Settings: `SIM_ENABLED`, `SIM_SPEED` (speeds up warehouse and courier progress),
  `SIM_GENERATOR`, `DALOY_BASE_URL`, `PUBLIC_BASE_URL` (see `api/.env.example`).

## Fulfillment workflow

Every order runs as a saga on Daloy's own workflow engine (`api/src/workflows`): validate the
address and SKU mappings → reserve stock → submit to the warehouse → wait for packing → buy a
courier label → attach it in the warehouse → wait for the parcel to ship → tell the sales channel.
Units the warehouse backorders go out as a second shipment through the same steps.

- **Exactly-once effects on at-least-once messages**: each event is applied inside one Postgres
  transaction that locks the run row and checks its version; commands leave through the outbox.
  Duplicate and stale events are ignored, and an event that arrives early is retried later.
- **Timeouts**: a scheduler turns passed deadlines into `workflow.timeout` events. Commands are sent
  again up to 3 times, then the order is marked *needs attention*.
- **Holds**: bad addresses, unmapped SKUs, missing stock and warehouse rejections put the order on
  hold with a reason. Staff fix the cause and call `POST /api/orders/:id/resume`.
- **Cancellation**: waits for any command in flight, then undoes what was done in order (cancel at
  the warehouse, void the label, release stock, tell the channel). If the parcel ships before the
  warehouse cancel lands, the order finishes as *return expected* instead. If the warehouse or courier
  answers a slow retry after the order was cancelled, that is undone too.

## Connectors

Daloy talks to every partner over HTTP with credentials sealed in Postgres (AES-256-GCM, key from
`SECRETS_KEY`). Engineers see each connection's health at `GET /api/connections`, never its secrets.

- **Orders in**: Shopify webhooks (HMAC-checked, with a backup poll), Palengke polling with signed
  requests and single-use token refresh, and Sari Retail SOAP purchase orders mapped through an
  XSLT (`api/src/inbound/xslt`). Webhooks are stored raw, deduplicated and answered at once, then
  processed by a worker. A cancel that arrives before its order is kept, so a late create ships nothing.
- **Commands out**: one worker per saga command against Pantalan WMS, Bilis Express (rate-shopped,
  cheapest service) and the channels. Every call is safe to repeat (partner references, "already
  done" answers treated as success). 408/429/5xx and broken bodies are retried; other 4xx park.
- **Inventory sync**: every 5 minutes (or `POST /api/inventory/sync`), stock from the WMS becomes
  the ledger's on-hand, and only changed availability is pushed to Shopify and Palengke.
- **Watching for trouble**: every order gets a ship-by time (24 hours after it arrives, adjustable
  per brand); Daloy warns when a quarter of it is left and again when it runs out. A partner whose
  calls start failing well above its usual rate raises one alert. Dead letters can be replayed a
  whole partner at a time once it answers again.
- **Failure triage**: a dead letter or a failing connection comes with a likely cause, the evidence and
  what to do, from fixed rules, short runbooks and causes staff confirmed before. An AI summary is
  optional and off by default. It only suggests. See [docs/triage.md](docs/triage.md).
- **Tracing** (off by default): one OpenTelemetry trace follows an order from the HTTP request through
  the outbox, RabbitMQ and the partner calls. See [docs/tracing.md](docs/tracing.md).
- **Alerts**: dead letters, orders needing attention and manual steps appear at `GET /api/alerts`,
  and in Slack when `SLACK_WEBHOOK_URL` is set.

## Dashboard

`web/` is a Vite + React 19 + TypeScript app (TanStack Query, React Router, Tailwind), served by
Cloudflare Pages. A Pages Function forwards `/api/*` to the API, so the session cookie is
first-party; in development Vite does the same.

- **Sign in** with a demo button per role (support, engineer, admin, a brand).
- **Overview**: orders in and shipped, failure rate, open dead letters and alerts, orders per hour
  over 24 hours, connection health and queue depths.
- **Orders** with filters, and each order's timeline, workflow steps and every message by
  correlation id. Staff can resume a held order or cancel one.
- **Dead letters**: inspect, replay as is, replay an edited payload (engineers and admins only;
  the API refuses support), or discard with a reason. Each shows its likely cause and next steps, and
  staff can say what it really was.
- **Connections**: health, test call, write-only credentials (current values are never sent back),
  and the Sari Retail purchase-order XSLT, checked against a sample order before it is saved.
- **Field mapping** on a Shopify or Palengke connection: choose which of the shop's fields fill each
  order field (say, address line 1 plus line 2), with a preview and no code
- **Mappings**, **Chaos** (break any simulated partner, or run a scenario), **Alerts**, **Audit**
  log and **Users**.
- **Brands** see only their own orders and stock; the API enforces it, not just the menu.

While the dashboard is open it sends a heartbeat, which keeps the demo order generator running.
When the free API is asleep, it shows a "waking up" screen and keeps trying.

## Public API and partner webhooks

Brands integrate without the dashboard through a versioned REST API under `/v1`
(guide: [docs/api.md](docs/api.md); interactive reference at `/docs` on the API):

- **Per-brand API keys** (`Authorization: Bearer dly_…`), stored hashed; every request runs under
  the brand's row-level-security scope, so a key cannot read another brand's data.
- **Create orders** (`POST /v1/orders`, `Idempotency-Key` required: retries and concurrent
  duplicates create one order), with optional shipping fee, cash on delivery and delivery notes that
  reach the courier; **read orders** with shipments and timelines; **read stock**; test a key
  (`GET /v1/me`).
- **Cancel orders** (`POST /v1/orders/:id/cancel`): decided under the workflow run's row lock, so the
  answer is true when it is given: cancelled, being stopped at the warehouse, or `409` once a parcel
  has left. Repeats are safe and `order.cancelled` is created once.
- **Rate limits** per key, one error shape, keyset pagination, OpenAPI 3.1 generated from the
  TypeBox schemas the server validates with.
- **Partner webhooks**: `order.received`, `order.shipped`, `order.cancelled`, `tracking.updated`
  and `inventory.changed` are written in the same transaction as the change that caused them,
  fanned out over RabbitMQ to one delivery per subscription, HMAC-signed
  (`Daloy-Signature: t=…,v1=…`), retried at 30 s, 2 min, 10 min, 1 h and 6 h, logged with response
  codes, and resendable. A brand's broken endpoint is switched off after 20 failed deliveries in a
  row instead of filling Daloy's dead letters. Subscription URLs on private addresses are refused
  (SSRF), on save and again before each delivery.
- The dashboard has **API keys** (admin) and **Webhooks** (deliveries, attempts, resend) pages.

## WooCommerce plugin

[`integrations/woocommerce`](integrations/woocommerce/readme.txt) is a PHP plugin that connects a
WooCommerce shop through the public API above. It sends an order when it reaches a chosen status
(Action Scheduler, a stable `Idempotency-Key`, bounded retries that respect `Retry-After`), verifies
`Daloy-Signature` on incoming webhooks, and saves tracking on the order. Cash on delivery, the
shipping fee and the customer's note go along to the courier, and cancelling an order in WooCommerce
cancels it in Daloy. It works with
High-Performance Order Storage. Its tests need PHP and Composer, but no WordPress install:

```bash
cd integrations/woocommerce
composer install
composer test && composer lint
```

## Local setup (no Docker)

Needs Postgres.app 17 on port 5435 and Homebrew RabbitMQ.

```bash
./scripts/dev-setup.sh          # roles, databases, api/.env
cd api
npm install
npm run migrate
npm run seed                    # demo tenants and users (password: SEED_PASSWORD in api/.env)
npm run dev                     # http://localhost:8030/health
cd ../web
npm install
npm run dev                     # http://localhost:5190 (forwards /api to :8030)
```

Demo users: `admin@pantalan.test`, `engineer@pantalan.test`, `support@pantalan.test`,
`client@kapetayo.test`, `client@banighome.test`, `client@lakad.test`.

## Tests

```bash
cd api
npm run test:unit               # no services needed
npm test                        # needs TEST_* URLs in api/.env (Postgres + RabbitMQ)
npm run lint && npm run typecheck
cd ../web
npm run typecheck && npm test && npm run build
npx playwright install chromium # once; downloads a browser
npm run e2e                     # needs the same TEST_* URLs
```

`npm run e2e` drives the real dashboard, API, simulators and RabbitMQ in a browser: sign-in,
overview, an order's timeline, replaying a dead letter, breaking the warehouse and mending it, and a
brand seeing only its own orders. It also checks every page against WCAG 2.1 A and AA with axe. It
starts its own servers on ports 8031 and 5191, with quick retries and a fast warehouse, against
the test database. CI runs it on every push.
