# Daloy: design

*2026-12-05. Status: approved by the owner (2026-12-05). Approach (A) and partner systems (C) chosen by the owner.*

Daloy ("flow") is the integration hub of a fictional third-party logistics company (3PL). Orders
from several client brands' sales channels flow through Daloy to one warehouse and a carrier,
and shipping and tracking updates flow back to each channel. Every message is either delivered or
held for a person to fix and replay. Nothing is silently lost.

The people using it are the 3PL's support and integration staff. Each client brand also gets
a read-only view of its own orders.

---

## 1. Why it exists

### 1.1 The owner's goal

Daloy is a portfolio project with a **₱0 running budget**. It was chosen after the owner
compared four job postings (2026-12-05). Integration work appeared in three of them:

| Posting | What it asks for | Where Daloy shows it |
|---|---|---|
| **ShipCalm**, Software Engineer (Integrations) | channel and carrier connections, workflows and scheduled jobs, connector failures with a workaround first, SQL fixes, internal tools, docs for support, TypeScript/Node | the whole product: connectors, fulfillment workflow, inventory sync, dead-letter queue and replay, runbooks |
| **That Agency**, Senior Integration Developer (Azure) | event-driven architecture, enterprise messaging patterns, REST/SOAP/GraphQL, OpenAPI and versioning, JSON/XML/XSLT, CI/CD, monitoring, AI in integrations | RabbitMQ topics/retries/dead-lettering, the outbox, the SOAP/XML retailer feed with XSLT, the versioned public API, AI failure triage. Concepts map one-to-one onto Azure Service Bus (§4.3) |
| **Everstrong**, Full Stack (AI-Assisted) | Shopify/Shopee/Lazada/TikTok integrations, LLM features in workflows, tested and reviewed code | the Shopify and Shopee connectors, AI triage, the PR-and-CI workflow. Its website half is the optional add-on (§12) |
| **Ryvo**, Senior Full-Stack | a full app from scratch, including auth and permissions | tenants, roles, the client portal. Ryvo is already covered by other projects, so it doesn't drive this design |

### 1.2 How it differs from Kita

Kita (personal/kita) already shows *inbound* integration: a connector framework that pulls
data with cursors, retries and idempotent upserts, a Postgres job queue, a sync-health page and
an AI column mapper. Daloy must not repeat that. Daloy is about *outbound* and *multi-system*
work:

- pushing work out to other systems and getting their asynchronous answers back
- multi-step workflows with timeouts and undo steps (compensation)
- a real message broker with topics, so one event reaches several subscribers
- a dead-letter queue where a person inspects, edits and replays messages
- TypeScript/Node instead of Python; logistics operations instead of seller finance

Daloy has no AI column mapper, no text-to-SQL, no MCP server, no marketplace report imports and
no money reconciliation. It does use RAG and an agent (added by the owner 2026-12-05), but over
different knowledge and for a different job: Kita's AI answers a seller's questions about their
own money; Daloy's AI helps support staff fix failed integrations, grounded in the 3PL's runbooks,
partner API docs and its own history of resolved incidents (§9).

---

## 2. Goals, non-goals, anti-goals

### Goals

1. A public demo that tells the story in about two minutes (§10): orders flow, a partner
   fails, retries back off, a message lands in the dead-letter queue, AI explains it, a person
   approves the fix and replays it, and the order ships and is tracked back to the store.
2. Simulated partner systems with a **chaos panel**: failures can be triggered on demand, so
   the demo shows the unhappy paths.
3. One **real** connector: a Shopify development store (webhooks plus a backup poll), to prove
   it works against a live API.
4. Correct, demonstrable delivery guarantees: at-least-once delivery, idempotent consumers,
   ordered state changes per order, and no message lost (§5).
5. Code and decisions the owner can explain in an interview: an engineering log with one
   short decision record per major choice.
6. ₱0 to run.

### Non-goals

- **EDI X12** in v1. The transform layer is pluggable, so an 850/856/810 plug-in can come later
  if the owner applies to more US logistics roles.
- Live APIs for Shopee, Lazada, TikTok Shop, a real WMS or a real carrier (simulated instead).
- A warehouse system itself (no pick/pack screens), billing, or a mobile app.
- Running on Azure. Adapters keep it possible later (§4.3).
- Exactly-once delivery. Daloy does at-least-once delivery with idempotent handling, and says so.
- High availability and multiple regions.

### Anti-goals (failure even if it "works")

- A message disappears without being processed or showing up in the dead-letter queue.
- The demo only works on the happy path.
- AI changes data or replays a message without a person approving it.
- It reads as a second Kita.
- Real customer data anywhere; any running cost.
- Byppo's code, schema or name (a client's private system).

---

## 3. Constraints

- **₱0:** Render free web service (sleeps after ~15 min idle; 750 instance-hours a month are
  shared with Kita's and Sukat's APIs, so Daloy must not be kept awake around the clock), Neon free
  project (Free plan: 100 projects, 100 CU-hours each, 1 GB each, per Neon's FAQ of 2026-11),
  CloudAMQP **Little Lemur** free RabbitMQ (1M messages/month, 20 connections, 100 queues,
  10,000 queued messages, no card), Cloudflare Pages for the dashboard. Check each provider's
  limits again before deploying.
- **Disk:** the internal disk has about 10 GB free and Docker isn't installed. Local Postgres
  uses the existing Postgres.app 17 server (Kita's, port 5435, data on the SSD) with its own
  `daloy` database and role. Local RabbitMQ comes from Homebrew. CI uses service containers.
- **Ports taken** by other projects: 4321, 4399, 5173, 5180, 8000, 8010, 8060, 8081, 8091–8101,
  8787. Daloy uses **API 8030** and **web 5190**.
- **AI:** as in Kita: Gemini free tier on synthetic data only, Ollama locally, or a
  bring-your-own Claude key that is never stored. Embeddings: Gemini `gemini-embedding-001`
  truncated to 768 dimensions, or Ollama `nomic-embed-text` (768) locally; pgvector on Neon.
- **Shopify:** the owner creates a free Partners development store and a custom app. Developers
  report that `orders/create` webhooks on development stores don't always fire for real test
  orders, so the backup poll (§6.3) is required, not optional. Shopify has been changing how
  custom apps are created; check the current way to get an Admin API token for a dev store at
  phase 8 rather than assuming the older "custom app in admin" route.
- **Owner's working preference:** while features are in progress, write code without running
  builds, typechecks or tests. Verify in batches when the owner asks.

---

## 4. Approaches

### 4.1 Considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Own workflow engine in Node/TS; RabbitMQ (CloudAMQP free) for commands and events; Postgres for workflow state, outbox and audit | Most code, but every mechanism (outbox, retries, dead-lettering, compensation) is visible in the repo and explainable. Matches That Agency's "enterprise messaging patterns" and maps onto Service Bus. Free Render sleeps, so messages wait until the app wakes |
| B | Cloudflare Workflows + Queues | Always on and free, but the platform hides the retry/dead-letter mechanics Daloy exists to show, and it isn't Node.js (ShipCalm asks for Node) |
| C | BullMQ on Redis | Familiar Node job queue, but not publish/subscribe (fan-out is awkward), and it polls Redis constantly, which would use up Upstash's free quota |
| — | Temporal; a Postgres queue | Dropped: Temporal has no free host and is heavy to run yourself; a Postgres queue repeats Kita |

The owner chose **A** (2026-12-05).

### 4.2 Partner systems

The owner chose **simulators for everything plus one real Shopify development store**
(option C, 2026-12-05). Simulators make failures reproducible; the real store proves the
connector works against a live API.

### 4.3 Azure mapping (for interviews, not built)

| Daloy | Azure equivalent |
|---|---|
| RabbitMQ topic exchange + per-subscriber queues | Service Bus topic + subscriptions |
| dead-letter exchange → parking queue | Service Bus dead-letter subqueue |
| TTL retry queues | scheduled messages / retry policy |
| workflow engine in Postgres | Durable Functions / Logic Apps |
| scheduler | timer-triggered Functions |
| Fastify API + OpenAPI | API Management in front of Functions |
| correlation ids + order timeline | Application Insights |

The broker sits behind a small `Broker` interface (publish, consume, ack, nack/dead-letter), so
a Service Bus adapter could be added later without touching workflow code.

---

## 5. Architecture

```
 Shopify dev store ─webhook/poll─┐
 Shopify sim ─────webhook────────┤                      ┌──────── Dashboard (React, CF Pages)
 Shopee sim ──────signed poll────┤   ┌──────────────┐   │          support · engineer · admin · client
 Retailer sim ────SOAP/XML───────┼──▶│  Daloy API   │◀──┘
                                 │   │  (Fastify)   │──▶ Public API /v1 + OpenAPI
                                 │   └──────┬───────┘
                                 │          │ same transaction
                                 │   ┌──────▼───────┐       ┌────────────────────────┐
                                 │   │  Postgres    │──────▶│ outbox relay           │
                                 │   │  (Neon)      │       └──────────┬─────────────┘
                                 │   └──────▲───────┘                  │ publish (confirms)
                                 │          │                ┌─────────▼──────────────┐
                                 │          └────────────────│  RabbitMQ (CloudAMQP)  │
                                 │      workers + orchestrator│  events · commands ·  │
                                 │                            │  retry · parking      │
                                 │                            └─────────┬──────────────┘
                                 │                                      │
        WMS sim ◀── submit / ship webhooks ──┐                          │
        Carrier sim ◀── rates, labels, tracking webhooks ───────────────┘
```

**One deployable:** the API, outbox relay, orchestrator, workers and scheduler run as one Node
process on Render free, started together. They are separate modules with separate entry points
so they could be split later. The simulators also run in this process under `/sim/*` with their
own data tables, so they behave like separate systems (own credentials, own rate limits, called
over HTTP, never by function call).

### 5.1 Delivery guarantees

- **Transactional outbox:** every state change and the messages it causes are written in one
  Postgres transaction (`outbox` table). The relay publishes with publisher confirms and marks
  rows sent. A crash between the two causes a re-publish, never a loss.
- **Idempotent consumers:** every message has a `message_id`. Each consumer records
  `(consumer, message_id)` in `processed_messages` in the same transaction as its effect, and
  skips duplicates.
- **Ordering per order:** workflow state uses a `version` column with optimistic concurrency.
  Out-of-order events are rejected as stale or held until the state allows them.
- **Retries:** a failed message is retried with growing delays through TTL retry queues (30 s,
  2 min, 10 min, 1 h). After the last attempt, or immediately for a permanent error such as
  validation failure or 4xx other than 408/429, it goes to the **parking** queue.
- **Dead letters in Postgres:** a parking consumer moves each parked message into the
  `dead_letters` table, with its headers, error history and correlation id, and acks it. The
  dashboard works from that table, and the 10,000-queued-message cap is never at risk.
- **Replay:** republishes the (optionally edited) payload with a new `message_id`, the same
  correlation id, and a `replay_of` link. Every replay, edit and discard is in the audit log.
- **Inbound webhooks:** verify the signature, store the raw body in `inbound_messages`, dedupe
  by the provider's id, answer 200 quickly, and process asynchronously.
- **While Render is asleep:** a real Shopify webhook wakes the service, but the cold start can
  outlast Shopify's 5-second timeout. Shopify then retries, and the backup poll (§6.3) catches
  anything still missing. The demo generator and simulators only run while the service is awake,
  so nothing else arrives while it sleeps.

### 5.2 RabbitMQ topology (stay under 100 queues)

- `daloy.events` (topic exchange): `order.received`, `order.cancelled`, `order.shipped`,
  `inventory.changed`, `tracking.updated`, `workflow.failed`. Routing keys carry the tenant.
- `daloy.commands` (direct exchange): one queue per worker, e.g. `wms.submit`,
  `wms.cancel`, `carrier.rate`, `carrier.label`, `carrier.void`, `channel.fulfill`,
  `channel.inventory`, `partner.webhook`.
- Retries use **one shared queue per delay tier** (30 s, 2 min, 10 min, 1 h), each with a
  queue-level TTL. Per-message expiry in a single queue would not work: RabbitMQ only expires
  messages at the head of a queue, so a 1-hour retry would block 30-second ones. When a retry
  expires it is dead-lettered to a headers exchange that routes it back to its original work
  queue by an `x-daloy-target` header. Parked messages go to one parking queue. The builder documents the exact layout in a topology file that sets up every
  exchange, queue and binding at startup.

### 5.3 Workflow engine

- Workflow definitions are typed TypeScript objects. Each step has a command to send, the
  events that complete or fail it, a timeout, and a compensating command.
- `workflow_runs` (id, tenant, type, state, version, context jsonb, deadline_at) and
  `workflow_steps` (run, step, status, attempts, timing, error) hold the state.
- The orchestrator consumes events, advances runs and emits commands through the outbox.
- The scheduler scans `deadline_at` and emits timeout events. It also runs the cron jobs
  (inventory sync, backup polls, demo reset).

---

## 6. Workflows

### 6.1 Order fulfillment (main saga)

1. **Receive:** a channel order arrives (webhook, poll, SOAP or the public API) and is
   normalized into Daloy's canonical order.
2. **Validate:** check the address and map channel SKUs to warehouse SKUs. Failure → hold the
   order with a clear reason.
3. **Reserve:** reserve stock in Daloy's inventory ledger.
4. **Submit to WMS:** send the order and wait for an ack (timeout → retry, then dead letter).
5. **Packed:** the WMS reports weight and dimensions. Shipments may be **partial**.
6. **Label:** rate-shop the carrier's services, buy a label, and send it to the WMS.
7. **Shipped:** the WMS confirms. Push fulfillment and tracking number to the origin channel.
8. **Tracking:** carrier tracking webhooks fan out (`tracking.updated`) to the channel and to any
   partner webhooks.

**Cancellation** can arrive at any point. Daloy undoes the completed steps in reverse: cancel
at the WMS if not yet shipped, void the label, release the reservation, and tell the channel.
After shipping, a cancellation becomes a "return expected" note, not an undo. This race is a
deliberate test target and demo moment.

### 6.2 Inventory sync (scheduled)

On a schedule (and on demand), pull stock from the WMS, compute available stock per channel
(on hand − reserved − safety buffer), publish `inventory.changed`, and push to each channel within
its rate limit. Push only changes since the last successful push.

### 6.3 Shopify backup poll

Every few minutes while awake, list recent Shopify orders and feed any not yet seen through
the same intake as webhooks. Dedupe makes this safe.

---

## 7. Connectors and simulators

| System | Direction | Protocol | Real/sim |
|---|---|---|---|
| Shopify | in: orders, cancellations; out: fulfillments, tracking, inventory | webhooks (HMAC) + Admin API (GraphQL) | **real dev store** + simulator |
| Shopee-like marketplace | in: orders by polling; out: shipping, inventory | REST with signed requests (HMAC of path + timestamp) and access-token refresh | simulator |
| B2B retailer | in: purchase orders; out: ship notices | **SOAP/XML**, XSLT to the canonical order | simulator |
| Warehouse (WMS) | out: orders, cancellations; in: packed/shipped webhooks, stock levels | REST + webhooks | simulator |
| Carrier ("Bilis Express") | out: rates, labels, voids; in: tracking webhooks | REST + webhooks | simulator |
| Alerts | out | Slack incoming webhook if the owner adds one; otherwise an in-app alert list | real/optional |

Each connector has a README runbook written for support staff: what it does, how it fails,
what to check, and how to replay.

**Who owns which simulator:** each client brand has its own channel accounts (its own simulated
Shopify and Shopee shops and retailer feed). The WMS and carrier belong to the 3PL and are shared,
with the brand identified by a client code on every call. Channel chaos is set per brand;
WMS and carrier chaos is global.

**Chaos panel** (per simulator): added latency, error rate, 429 storms with
`Retry-After`, timeouts, malformed payloads, duplicate and out-of-order webhooks, expired tokens,
partial shipments, unknown SKUs. **Scenario buttons** run a named sequence ("Carrier 429 storm",
"Shopify outage for 10 minutes", "WMS rejects an unknown SKU", "Customer cancels after
packing").

A **demo generator** places orders across tenants and channels at a gentle rate (about one
order every 20 seconds, only while the service is awake). At roughly 20 messages per order
including retries, that stays far below the 1M-messages-a-month free limit.

---

## 8. Product

### 8.1 Tenancy and roles

- Fictional 3PL: **Pantalan Logistics**. Fictional client brands, e.g. **Kape Tayo** (coffee),
  **Banig Home** (home goods), **Lakad** (footwear). All data synthetic. Kape Tayo's Shopify
  connection is the **real dev store**; every other channel account is simulated.
- Money is stored as integer minor units with a currency code; each channel has its own currency
  (the Shopee-like marketplace uses PHP, Shopify uses the dev store's currency).
- Roles: **admin** (users, API keys, everything), **engineer** (connections, mappings, chaos,
  replay with edit), **support** (view everything, replay unedited, discard with reason, request
  an edited replay), **client** (one brand's orders and statuses, read-only).
- Tenant isolation enforced in Postgres with row-level security, plus tests that try to cross
  tenants.
- Demo sign-in buttons per role. Real accounts use email and password; the library choice is
  the builder's.

### 8.2 Dashboard pages

- **Overview:** throughput, failure rate, queue depths (from the RabbitMQ management API),
  connector health per tenant, open dead letters.
- **Orders:** list and filters. **Order timeline** shows every inbound message, step, command,
  retry, event and outbound call for one order, joined by correlation id. This is the
  troubleshooting screen.
- **Dead letters:** inspect payload, headers and error history; edit; replay; discard with a
  reason; bulk replay by filter; AI triage panel (§9).
- **Connections:** per tenant and system: status, last success, test button, credentials
  (write-only).
- **Mappings:** SKU maps per channel; XSLT for the retailer.
- **Chaos:** the panel and scenario buttons (engineer/admin).
- **Audit log**, **API keys**, **Users**.
- **Client portal:** a brand's own orders and timelines, without internal detail.

### 8.3 Public API

- REST under `/v1`, OpenAPI generated from the same schemas the code validates with, Swagger UI.
- Endpoints for creating manual/B2B orders, reading orders and timelines, reading stock, and
  managing partner webhook subscriptions.
- API keys per tenant (stored hashed), `Idempotency-Key` required on POST, rate limits,
  versioning and deprecation rules written down.
- **Partner webhooks:** brands subscribe to events. Deliveries are HMAC-signed, retried with
  backoff, and logged with response codes, with a "resend" button. This is outbound fan-out
  that a client can see.

---

## 9. AI for support staff

Three pieces, added by the owner on 2026-12-05. All three share one rule: **the AI reads and
proposes; a person approves; only code changes data.** Personal data (names, addresses, phone
numbers, emails) is redacted before anything is sent to a model or embedded.

### 9.1 Incident memory (RAG)

- **Corpus:** the connector runbooks and partner API docs in the repo (the simulators' docs, and
  hand-written notes on the Shopify Admin API, never copied pages), plus a **resolution record**
  written whenever a person resolves a dead letter or incident: the failure signature, the cause
  they confirmed, what they did (patch, mapping, wait, code fix), and whether the replay worked.
- **Indexing:** documents are split by heading; each chunk and each resolution record is
  embedded (768 dimensions) into pgvector, with the model name stored so a model change triggers
  re-embedding.
- **Retrieval:** filter by connector and step, then combine an exact **error fingerprint** match
  (normalised error text, connector, step, HTTP status) with vector similarity. Return the top
  results with their sources.
- This is what makes the triage improve with use: a failure that was fixed once is recognised
  the next time, with the earlier fix cited.

### 9.2 Investigating agent (triage)

When a message is dead-lettered or a workflow fails, an agent investigates using **read-only
tools**: `get_dead_letter`, `get_order_timeline`, `get_connector_health`,
`get_partner_status` (the simulators' current chaos settings, standing in for a partner's status
page), `search_incident_memory` and `search_docs`. It is capped at 8 tool calls. The dashboard
shows each tool call and result, so staff can see what it checked. Its final answer is
structured:

- category: bad data, mapping gap, partner outage, auth, rate limit, or Daloy bug
- a plain-English explanation for support staff
- a suggested action: wait and replay, a JSON patch to the payload, a mapping to add, or
  escalate to an engineer
- a confidence score, and a short draft message to the client brand

Rules: the model never replays, edits or saves anything. A person reviews the suggestion,
sees the patch as a diff, and approves it, and only then does Daloy apply and replay.
Suggestions below a confidence threshold show as "needs an engineer".

Every answer cites the runbook sections and past resolutions it relied on.

### 9.3 Failure clustering

When many messages park in a short window (an outage), they are grouped into **incidents**:
first by error fingerprint, then by embedding similarity of the redacted error and context. Each
incident gets one investigation, one explanation and one proposed fix, which staff can approve
and **bulk replay**. Resolving an incident writes one resolution record to incident memory.

### 9.4 Evals

Fixed seeded cases, scored per provider and model:

- triage: category accuracy, valid patches, correct "needs an engineer" calls, tool calls used,
  time and cost per call
- retrieval: whether the right runbook section or past resolution is in the top 5
- clustering: whether a seeded flood with known causes is grouped into the right incidents

### 9.5 Not in Daloy

Text-to-SQL, an MCP server and an AI column mapper: Kita already shows them.

---

## 10. Demo script (about two minutes)

1. Sign in as support. Overview shows orders flowing for three brands.
2. Press **Carrier 429 storm**. Watch retries back off on the overview; the storm ends and orders
   catch up without loss.
3. Press **WMS rejects an unknown SKU**. One order lands in Dead letters. The agent shows what it
   checked, finds the runbook section and a past resolution for the same failure, says "mapping
   gap" and suggests the SKU mapping. Approve it, then replay. The order timeline shows it ship.
   During the 429 storm in step 2, the parked messages appear as **one incident**, not dozens.
4. Place an order in the **real Shopify dev store**. It appears, ships, and the Shopify admin
   shows it fulfilled with a tracking number.
5. Press **Customer cancels after packing**. The timeline shows the label voided, the WMS order
   cancelled and stock released.
6. Switch to the **client** view: Kape Tayo sees only its own orders.

---

## 11. Engineering

- **Stack (agreed 2026-12-05):**
  - Node 24 LTS, TypeScript (ESM)
  - API: Fastify 5 with TypeBox schemas; OpenAPI generated from them (`@fastify/swagger`)
  - Database: Postgres (Neon) with Kysely and plain SQL migrations; row-level security in SQL;
    pgvector
  - Messaging: RabbitMQ (CloudAMQP) with `amqplib`
  - Auth: own session cookies with argon2 password hashing (`@node-rs/argon2`)
  - Logging: pino with correlation ids through AsyncLocalStorage
  - Dashboard: React, Vite, TypeScript, TanStack Query and Router, Tailwind
  - XML: `fast-xml-parser` and `xslt-processor`
  - AI: Vercel AI SDK (Claude, Gemini, Ollama providers); pgvector for embeddings
  - Tests: Vitest; CI on GitHub Actions with Postgres and RabbitMQ service containers
- **Observability:** structured JSON logs with correlation ids on every log line, message and
  HTTP call; the order timeline in Postgres; metrics from the RabbitMQ management API.
  OpenTelemetry export is optional.
- **Secrets:** environment variables only; connector credentials encrypted at rest with a key
  from the environment; nothing secret in the repo or the dashboard.
- **Tests (Vitest):**
  - table-driven tests for every workflow transition, including cancellation in every state
  - consumer tests for duplicates, out-of-order events and poison messages
  - integration tests against real Postgres and RabbitMQ (CI service containers)
  - **chaos invariant tests:** run each scenario, then assert that no order shipped twice, no
    label exists for a cancelled order, and every message was processed or dead-lettered
  - connector contract tests against the simulators and recorded Shopify responses
  - tenant isolation tests
- **CI:** GitHub Actions: typecheck, lint, tests with Postgres and RabbitMQ services.
- **Workflow:** changes go through pull requests with CI and a short review checklist, even
  working alone, to show the review habit.
- **Docs:** README with architecture and setup; a runbook per connector; an engineering log
  with decision records (why RabbitMQ, why the outbox, why at-least-once, why dead letters are
  mirrored into Postgres, the Azure mapping).
- **Deploy:** API process on Render free (wakes on visit; a GitHub Actions cron calls a
  protected tick endpoint a few times a day for scheduled work and the nightly demo reset, without
  keeping it awake all month). Dashboard on Cloudflare Pages. Neon free project. CloudAMQP
  Little Lemur. The dashboard shows a "waking up" screen during a cold start.
- **Repo:** `personal/daloy`, later public on GitHub as the owner decides.

---

## 12. Phases

1. **Foundation:** repo, API skeleton, schema and migrations, tenancy, roles, RLS, auth, broker
   adapter, topology, outbox relay, idempotent consumer, retries, parking, dead letters,
   correlation ids, CI.
2. **Simulators and chaos:** Shopify, Shopee-like, retailer SOAP, WMS and carrier simulators;
   chaos settings; scenarios; demo generator.
3. **Workflow engine and fulfillment saga:** definitions, orchestrator, timeouts, compensation,
   cancellation, partial shipments.
4. **Connectors:** inbound Shopify (simulator), Shopee-like, SOAP/XSLT; outbound WMS, carrier,
   channel updates; inventory sync and fan-out; alerts.
5. **Dashboard:** overview, orders and timeline, dead letters with replay, connections, mappings,
   chaos panel, audit, client portal.
6. **Public API and partner webhooks:** `/v1`, OpenAPI, API keys, idempotency keys, signed
   deliveries.
7. **AI for support staff:** incident memory (RAG), the investigating agent, failure
   clustering with bulk replay, and evals (§9).
8. **Real Shopify and deploy:** dev store connector and backup poll, Render/Neon/CloudAMQP/Pages,
   tick cron, demo reset, runbooks, engineering log, portfolio page.
9. **Optional add-on (separate short design when reached):** a Shopify store-locator app with
   outlet pages (Liquid theme extension), an enquiry form sent to a CRM/WhatsApp simulator, and
   analytics events, for Everstrong.

---

## 13. Calls made in writing this (not yet confirmed by the owner)

- Fictional names: Pantalan Logistics, Kape Tayo, Banig Home, Lakad, Bilis Express.
- Four roles (admin, engineer, support, client) and what each may do (§8.1).
- Partner webhooks and a public `/v1` API are in scope (phase 6).
- Dead letters are mirrored into Postgres instead of browsed in RabbitMQ (§5.1).
- One Node process on Render for everything; the simulators live in it under `/sim/*`.
- Local setup without Docker: Postgres.app (Kita's server, separate database) and Homebrew
  RabbitMQ; ports 8030 and 5190.
- The Shopify store-locator add-on is optional, last, and gets its own short design.

## 14. Left to the builder

- Exact table columns; migration runner details.
- Exact retry delays and queue layout within §5.2's limits.
- Canonical order schema details; XSLT library (XSLT 1.0 is enough).
- Dashboard visual design (consistent with the owner's other dashboards; mobile-friendly).
- Chaos scenario details beyond the four named.

## 15. Needs the owner

- Create the Shopify Partners development store and custom app (phase 8).
- Create the CloudAMQP, Neon and Render resources, or approve doing it (phase 8).
- Optional: a Slack incoming webhook for alerts; a Gemini key for live AI triage.
- Whether and when to make the GitHub repo public.
