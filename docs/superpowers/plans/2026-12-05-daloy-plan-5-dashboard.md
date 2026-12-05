# Daloy Plan 5: dashboard

> Executed inline (superpowers:executing-plans). Spec: `docs/superpowers/specs/2026-12-05-daloy-design.md` §8.1, §8.2, §10, §11.

**Goal:** the support dashboard and client portal: sign in (with demo buttons per role), overview,
orders and the order timeline, dead letters (inspect, edit, replay, discard), connections (health,
test, write-only credentials, retailer XSLT), SKU mappings, chaos panel and scenarios, alerts,
audit log, users. Clients see only their brand's orders and stock.

**Architecture:** `web/` is a Vite + React 19 + TypeScript app with TanStack Router and Query and
Tailwind 3 (same stack and look as the owner's Kita dashboard), deployed to Cloudflare Pages. A
Pages Function forwards `/api/*` to the Render API, so the session cookie is first-party (the
Plan 1 deferral). Vite proxies `/api` in dev. While open, the dashboard sends the simulator
heartbeat and shows a "waking up" screen during a Render cold start.

## Global constraints

- ₱0; Cloudflare Pages free; no new paid services.
- Credentials are write-only in the UI; no secret ever comes back from the API.
- Roles as in spec §8.1: engineer/admin edit and replay with edits; support views, replays unedited,
  discards with a reason; client reads its own brand only.
- Mobile-friendly: tables scroll, navigation wraps.

## Tasks

1. **API for the dashboard.** `GET /api/overview` (24 h throughput by hour, failure rate, open dead
   letters and alerts, queue depths through the broker, connection health); order detail gains
   message events by correlation id and tracking, with internal detail hidden from clients;
   `GET/PUT/DELETE /api/mappings`; `GET/PUT /api/connections/:id/xslt` (validated on a sample PO);
   `POST /api/connections/:id/test`; `PUT /api/connections/:id/secrets` (write-only, audited);
   `GET /api/audit`, `GET /api/users`, `GET /api/tenants`, `GET /api/inventory`, `GET /api/sim/accounts`.
   Tests: roles, RLS, no secrets returned, XSLT validation.
2. **Web scaffold.** Vite app, API client with typed errors, auth context, router with role guards,
   app shell, Pages proxy function, wrangler.toml, CI job (typecheck, test, build).
3. **Pages.** Login, Overview, Orders, Order timeline, Dead letters (+ detail), Connections, Mappings,
   Chaos, Alerts, Audit, Users, Stock (client). Component tests for role gating and the dead-letter
   actions.

## Review focus

- A client reaching internal pages or data by URL (must be blocked by the API, not only the UI).
- An edited replay sent by support (API refuses; UI hides).
- Secrets echoed back after a credential update.
- A bad XSLT saved and breaking every Sari order.
- Cold start: the first request fails while Render wakes.

## Rulings

- AI triage panel and bulk replay by filter wait for Plan 7 (clustering); API keys for Plan 6.
- Queue depths come from `checkQueue` on the existing AMQP connection, not the management API
  (no extra credentials; CloudAMQP's management API needs another login).
- Users page lists users only; creating users stays a seed/admin task until asked.
