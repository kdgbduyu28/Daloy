# Daloy Plan 4: connectors

> Executed inline (superpowers:executing-plans). Spec: `docs/superpowers/specs/2026-12-05-daloy-design.md` §5.1, §6, §7, §12 phase 4.

**Goal:** the saga from Plan 3 talks to the real (simulated) partners over HTTP: orders come in from
Shopify webhooks, Palengke polling and Sari SOAP purchase orders; workers carry out the saga's
commands against the WMS, the courier and the channels; stock is synced from the WMS and pushed to
channels; failures raise alerts.

**Architecture:** partner credentials live in `connections` (secrets sealed with AES-256-GCM). The
connection id is the webhook path id (`/hooks/:system/:id`), matching the simulator seed. Inbound
webhooks are verified, stored raw in `inbound_messages` (dedupe by provider id or body hash),
answered at once and processed by the `partner.webhook` worker. Command workers consume one queue
per command, call the partner, and answer with events through the outbox in the same transaction.

## Global constraints

- ₱0: no new paid services. New dependency: `xslt-processor` (spec §11).
- Daloy reaches simulators only over HTTP, never by function call (spec §5).
- 4xx other than 408/429 → PermanentError (parked); 408/429/5xx/timeouts/malformed bodies → retried.
- Only publish to routing keys a queue is bound to.

## Tasks

1. **Connections, secrets, inbound store, alerts (migration 0006).** `connections`, `inbound_messages`,
   `tracking`, `inventory_pushes`, `alerts`; `SECRETS_KEY`; seed connections from the simulator
   accounts. Tests: seal/open round trip and tamper detection; clients cannot read connections.
2. **Partner clients.** `connectors/http.ts` (timeout, error classes), WMS, Bilis, Shopify GraphQL,
   Palengke (signing; token refresh under a row lock), Sari SOAP. Tests: contract tests against
   the simulators over real HTTP, incl. 429 → transient, 422 → permanent, token refresh.
3. **Command workers.** wms.submit/label/cancel, carrier.label (rate-shop: cheapest)/void,
   channel.fulfill (Shopify, Palengke, Sari ship notice), channel.cancel (no channel API: alert +
   answer), channel.inventory. Tests: each command against the simulators; idempotent retries.
4. **Inbound.** `/hooks/:system/:id` with signature checks; Shopify create/cancel (REST shape),
   WMS packed/shipped, Bilis tracking (never backwards), Sari PO via XSLT; Palengke poll and
   Shopify backup poll. Tests: bad signature 401, duplicate stored once, each mapping.
5. **Inventory sync, alerts, jobs, wiring.** WMS stock → ledger, changed availability pushed per
   channel; alerts from dead letters, failed runs and manual cancels; optional Slack; jobs
   loop; `POST /api/inventory/sync`, `GET /api/alerts`. End-to-end test: Shopify sim order →
   shipped, fulfilled in the Shopify sim, stock pushed.

## Review focus

- A worker retried after the partner already acted (duplicate label, duplicate WMS order).
- Webhooks duplicated, out of order, or for an order Daloy has not seen yet.
- Palengke token refresh racing itself (refresh token is single-use).
- A cancel arriving by webhook before the create.
- Secrets never returned by any API or written to logs.

## Rulings

- HTTP calls run inside the consumer's transaction (simple, and the dedupe record commits with the
  effect). Partners are idempotent by externalRef/reference, so a retry after a lost commit is safe.
  Cost if wrong: long-held DB connections under slow partners; Render free pool is small.
- `Retry-After` is not honoured per message; 429 goes to the 30 s retry tier, which is longer.
- `inventory.changed` and `tracking.updated` events are not published yet (no consumer until Plan 6
  partner webhooks); tracking is stored and shown on the timeline.
- The simulated channels have no cancel API, so `channel.cancel` raises an alert for staff to cancel
  in the channel by hand, then answers `channel.cancelled`.
- Jobs are guarded in-process (one process per deploy, spec §5); polls are idempotent anyway.
- `SECRETS_KEY` falls back to a key derived from `SESSION_SECRET` when unset (demo only).
- Shopify "Order is already fulfilled" counts as fulfilled: it is what a retry after a lost commit
  gets, and what the simulated shop (whole-order fulfilment) answers for a second parcel.
- A cancel for an order Daloy has not seen yet creates it already cancelled (no run work), so a late
  `orders/create` starts nothing. Found in self-review; test written first.
- Sari ship notices have no idempotency key: a retry after a lost commit would be refused as
  over-shipping and park. Left as is (rare; staff see the dead letter and the order times out to
  needs attention). Cost if wrong: one manual check per occurrence.
- Self-review instead of a fresh reviewer (no subagents unless the owner asks).
