# Daloy

Daloy ("flow") is the integration hub of a fictional third-party logistics company,
**Pantalan Logistics**. Orders from several client brands' sales channels flow through Daloy to
one warehouse and a carrier, and shipping and tracking updates flow back to each channel. Every
message is either delivered or held for a person to fix and replay. Nothing is silently lost.

The people using it are the 3PL's support and integration staff. Each client brand also gets a
read-only view of its own orders. All data is synthetic; partner systems are simulated, plus one
real Shopify development store.

> Status: **Plan 1 (foundation)**: tenancy and roles, sign-in, and the messaging backbone
> (outbox, RabbitMQ topology, idempotent consumers, tiered retries, dead letters with replay).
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

## Local setup (no Docker)

Needs Postgres.app 17 on port 5435 and Homebrew RabbitMQ.

```bash
./scripts/dev-setup.sh          # roles, databases, api/.env
cd api
npm install
npm run migrate
npm run seed                    # demo tenants and users (password: SEED_PASSWORD in api/.env)
npm run dev                     # http://localhost:8030/health
```

Demo users: `admin@pantalan.test`, `engineer@pantalan.test`, `support@pantalan.test`,
`client@kapetayo.test`, `client@banighome.test`, `client@lakad.test`.

## Tests

```bash
cd api
npm run test:unit               # no services needed
npm test                        # needs TEST_* URLs in api/.env (Postgres + RabbitMQ)
npm run lint && npm run typecheck
```
