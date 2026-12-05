# Daloy Plan 1: Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A running Node service with tenants, roles and row-level security, session sign-in, and the complete messaging backbone: outbox, RabbitMQ topology, idempotent consumers, tiered retries, parking, and a dead-letter API with replay and discard.

**Architecture:** One Fastify process. State changes and outgoing messages are written in one Postgres transaction (outbox); a relay publishes them to RabbitMQ with publisher confirms. A consumer wrapper gives every handler at-least-once delivery with dedupe, retries through four TTL tier queues, and parking. Parked messages are copied into Postgres, where the API lists, replays and discards them.

**Tech Stack:** Node 24 LTS, TypeScript (ESM), Fastify 5 + TypeBox + `@fastify/swagger`, Kysely + `pg`, plain SQL migrations, `amqplib`, `@node-rs/argon2`, `@fastify/cookie`, pino, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-05-daloy-design.md` (§5 Architecture, §8.1 Tenancy and roles, §11 Engineering, §12 phase 1).

**Later plans** (one per spec phase, written when reached): 2 simulators and chaos · 3 workflow engine and fulfillment saga · 4 connectors · 5 dashboard · 6 public API and partner webhooks · 7 AI for support staff · 8 real Shopify and deploy · 9 optional Shopify add-on.

## Global Constraints

- ₱0 running cost; no paid services.
- Node 24 LTS; TypeScript strict; ESM (`"type": "module"`).
- API port **8030**; dashboard origin **http://localhost:5190**. Never use 4321, 4399, 5173, 5180, 8000, 8010, 8060, 8081, 8091–8101, 8787.
- Local Postgres: the existing Postgres.app 17 server on port **5435** (Kita's; start it with `personal/kita/scripts/pg.sh up`), databases `daloy` and `daloy_test`, roles `daloy_owner` (migrations) and `daloy_app` (runtime, no BYPASSRLS). Local RabbitMQ from Homebrew (`brew install rabbitmq`). No Docker.
- At-least-once delivery with idempotent handling. Never claim exactly-once.
- Retry delays **30 s, 2 min, 10 min, 1 h**; at most **5** attempts (1 + 4 retries); permanent errors park immediately.
- Fictional names only: Pantalan Logistics; tenants Kape Tayo, Banig Home, Lakad. Demo emails use the `.test` domain. No real customer data. No Byppo code, schema or name.
- Secrets only in environment variables; `.env` is git-ignored; `.env.example` holds placeholders.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Owner's preference:** write tests and code without running builds, typechecks or tests while tasks are in progress. The "Run" steps are executed in one batch at the end of the plan, or earlier when the owner asks. Commit after each task anyway.

## Review Focus

- **The broker connection drops** (CloudAMQP restarts, network blip): the relay and consumers reconnect on their own and nothing is lost. Test in Task 4.
- **A query runs without a scope** (a code path forgets `withScope`): row-level security returns nothing and writes fail. It must never return every tenant's rows. Test in Task 2.
- **A message body that isn't valid JSON or isn't an envelope**: parked with error `unparseable`, never retried in a loop or crashing the consumer. Test in Task 6.
- **Replay or discard clicked twice**, or a replay of a discarded dead letter: the second request gets 409 and nothing is published twice. Test in Task 7.
- **Two relays running at once** (Render overlaps the old and new process during a deploy): each outbox row is published once. Test in Task 5.

---

## File structure

```
daloy/
  README.md
  .github/workflows/ci.yml
  scripts/dev-setup.sh
  api/
    package.json  tsconfig.json  vitest.config.ts  eslint.config.js  .env.example
    migrations/
      0001_tenancy_auth.sql      tenants, users, sessions, audit_log, RLS helpers + policies
      0002_messaging.sql         outbox, processed_messages, message_events
      0003_dead_letters.sql      dead_letters
    src/
      config.ts                  env parsing → Config
      context.ts                 AsyncLocalStorage request/message context
      app.ts                     buildApp(deps) → Fastify instance
      main.ts                    process wiring and graceful shutdown
      audit.ts                   audit(tx, entry)
      db/  client.ts  schema.ts  scope.ts  migrate.ts  seed.ts
      auth/  passwords.ts  sessions.ts  guard.ts  routes.ts
      messaging/  envelope.ts  errors.ts  broker.ts  amqp-broker.ts  topology.ts
                  outbox.ts  relay.ts  events-log.ts  consumer.ts  parking.ts
      dead-letters/  service.ts  routes.ts
    test/
      global-setup.ts            migrate daloy_test once
      helpers/  db.ts  broker.ts  app.ts
      unit/  …                   no Postgres or RabbitMQ needed
      integration/  …            needs TEST_DATABASE_URL and TEST_AMQP_URL
```

Shared types used across tasks (defined where noted):

```ts
// src/messaging/envelope.ts (Task 4)
export interface Failure { at: string; attempt: number; error: string; permanent: boolean }
export interface Envelope<P = unknown> {
  messageId: string;        // uuid v4, new for every publish incl. replays
  type: string;             // e.g. 'order.received', 'wms.submit'
  correlationId: string;    // one per business flow (order), kept across replays
  tenantId: string | null;
  occurredAt: string;       // ISO 8601
  attempt: number;          // 1-based
  replayOf?: string;        // messageId of the dead-lettered message
  failures: Failure[];
  payload: P;
}

// src/db/scope.ts (Task 2)
export type Scope =
  | { kind: 'system' }                       // workers, relay, auth lookups
  | { kind: 'staff'; userId: string }        // admin, engineer, support
  | { kind: 'client'; userId: string; tenantId: string };

// src/auth/guard.ts (Task 3)
export type Role = 'admin' | 'engineer' | 'support' | 'client';
```

---

### Task 1: Project scaffold, config, request context, health

**Files:**
- Create: `api/package.json`, `api/tsconfig.json`, `api/vitest.config.ts`, `api/eslint.config.js`, `api/.env.example`, `.gitignore`, `api/src/config.ts`, `api/src/context.ts`, `api/src/app.ts`
- Test: `api/test/unit/config.test.ts`, `api/test/unit/app.test.ts`

**Interfaces:**
- Produces:
  - `interface Config { port: number; databaseUrl: string; migrationDatabaseUrl: string; amqpUrl: string; amqpPrefix: string; sessionSecret: string; webOrigin: string; retryDelaysMs: number[]; demoMode: boolean; commit: string }`
  - `loadConfig(env: NodeJS.ProcessEnv): Config`. Defaults: `PORT` 8030, `AMQP_PREFIX` `daloy`, `WEB_ORIGIN` `http://localhost:5190`, `RETRY_DELAYS_MS` `30000,120000,600000,3600000`, `DEMO_MODE` false, `COMMIT` `dev`.
  - `runWithContext<T>(ctx: { correlationId: string; tenantId?: string | null }, fn: () => T): T` and `currentContext(): { correlationId: string; tenantId?: string | null } | undefined`
  - `buildApp(deps: AppDeps): Promise<FastifyInstance>` where `AppDeps = { config: Config; db?: Kysely<DB> }` (later tasks add fields to `AppDeps`)

- [ ] **Step 1: Write the failing tests**

```ts
// test/unit/config.test.ts
const base = { DATABASE_URL: 'postgres://a', MIGRATION_DATABASE_URL: 'postgres://b',
  AMQP_URL: 'amqp://c', SESSION_SECRET: 'x'.repeat(32) };
test('defaults', () => {
  const c = loadConfig(base);
  expect(c.port).toBe(8030);
  expect(c.retryDelaysMs).toEqual([30000, 120000, 600000, 3600000]);
  expect(c.amqpPrefix).toBe('daloy');
});
test('short session secret fails with a clear message', () => {
  expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' }))
    .toThrow('SESSION_SECRET must be at least 32 characters');
});
test('missing DATABASE_URL names the variable', () => {
  const { DATABASE_URL, ...rest } = base;
  expect(() => loadConfig(rest)).toThrow('DATABASE_URL is required');
});

// test/unit/app.test.ts
test('GET /health', async () => {
  const app = await buildApp({ config: testConfig() });
  const r = await app.inject({ url: '/health' });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({ ok: true, commit: 'dev' });
});
test('echoes x-correlation-id, or generates a uuid', async () => {
  const app = await buildApp({ config: testConfig() });
  const a = await app.inject({ url: '/health', headers: { 'x-correlation-id': 'abc' } });
  expect(a.headers['x-correlation-id']).toBe('abc');
  const b = await app.inject({ url: '/health' });
  expect(b.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
});
```

`testConfig()` lives in `test/helpers/app.ts` and returns `loadConfig` over `base` plus `TEST_*` URLs when present.

- [ ] **Step 2: Run them and see them fail** — `cd api && npx vitest run test/unit` → FAIL (modules not found).
- [ ] **Step 3: Implement** `config.ts`, `context.ts` (AsyncLocalStorage), and `app.ts`: Fastify with pino; an `onRequest` hook reads or creates the correlation id, wraps the request in `runWithContext`, and sets the response header; logger `mixin` adds `correlationId` from `currentContext()`; register `@fastify/swagger` (OpenAPI 3.1, title "Daloy API") and `GET /health`. Scripts in `package.json`: `dev` (`tsx watch src/main.ts`), `test`, `test:unit`, `test:integration`, `typecheck`, `lint`, `migrate`, `seed`.
- [ ] **Step 4: Run them and see them pass** — `npx vitest run test/unit` → PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(api): scaffold, config, correlation context, health"`

---

### Task 2: Database, migrations, tenancy and row-level security

**Files:**
- Create: `api/migrations/0001_tenancy_auth.sql`, `api/src/db/client.ts`, `api/src/db/schema.ts`, `api/src/db/scope.ts`, `api/src/db/migrate.ts`, `api/src/db/seed.ts`, `api/test/global-setup.ts`, `api/test/helpers/db.ts`
- Test: `api/test/integration/rls.test.ts`, `api/test/integration/migrate.test.ts`

**Interfaces:**
- Consumes: `Config` (Task 1).
- Produces:
  - `createDb(url: string): Kysely<DB>`; `type Tx = Transaction<DB>`
  - `withScope<T>(db: Kysely<DB>, scope: Scope, fn: (tx: Tx) => Promise<T>): Promise<T>` — opens a transaction and runs `select set_config('daloy.scope', $kind, true), set_config('daloy.user_id', $userId or '', true), set_config('daloy.tenant_id', $tenantId or '', true)` first.
  - `migrate(url: string): Promise<string[]>` returns the file names it applied; tracks them in `schema_migrations(name text primary key, applied_at timestamptz)`; each file runs in its own transaction.
  - `seed(db: Kysely<DB>): Promise<void>` — idempotent (upserts by slug and email).

**0001 contents:**
- `create extension if not exists pgcrypto;`
- `tenants(id uuid pk default gen_random_uuid(), slug text unique not null, name text not null, created_at timestamptz default now())`
- `users(id uuid pk, email citext unique not null, password_hash text not null, role text not null check (role in ('admin','engineer','support','client')), tenant_id uuid references tenants, created_at timestamptz default now(), check ((role = 'client') = (tenant_id is not null)))` (create extension `citext` too)
- `sessions(id text pk /* sha-256 of the token */, user_id uuid not null references users on delete cascade, expires_at timestamptz not null, created_at timestamptz default now())`
- `audit_log(id bigint generated always as identity pk, at timestamptz default now(), actor_id uuid references users, tenant_id uuid references tenants, action text not null, target_type text, target_id text, detail jsonb not null default '{}')`
- Helper functions (`stable`, `security invoker`):
  - `daloy_scope() returns text` → `coalesce(nullif(current_setting('daloy.scope', true), ''), 'none')`
  - `daloy_is_internal() returns boolean` → `daloy_scope() in ('system','staff')`
  - `daloy_can_see(t uuid) returns boolean` → `daloy_is_internal() or (daloy_scope() = 'client' and t = nullif(current_setting('daloy.tenant_id', true), '')::uuid)`
- RLS enabled **and forced** on every table. Policies: `tenants` select `daloy_can_see(id)`; `users` select `daloy_can_see(tenant_id) or id = nullif(current_setting('daloy.user_id', true), '')::uuid`; `users` and `tenants` write only `daloy_is_internal()`; `sessions` all only `daloy_scope() = 'system'`; `audit_log` select `daloy_is_internal()`, insert `daloy_scope() <> 'none'`.
- `grant select, insert, update, delete on all tables in schema public to daloy_app; grant usage on all sequences in schema public to daloy_app;` and the same as default privileges for future tables.

**Seed:** tenants `kape-tayo` "Kape Tayo", `banig-home` "Banig Home", `lakad` "Lakad"; users `admin@pantalan.test` (admin), `engineer@pantalan.test`, `support@pantalan.test`, `client@kapetayo.test` (client, Kape Tayo), `client@banighome.test`, `client@lakad.test`. Password for all: the `SEED_PASSWORD` env var (no default; seed refuses to run without it).

- [ ] **Step 1: Write the failing tests**

```ts
// test/integration/rls.test.ts  (db = createDb(TEST_DATABASE_URL) as daloy_app; seeded in beforeAll)
test('client sees only its own tenant', async () => {
  const rows = await withScope(db, { kind: 'client', userId: kapeClientId, tenantId: kapeId },
    tx => tx.selectFrom('tenants').select('slug').execute());
  expect(rows.map(r => r.slug)).toEqual(['kape-tayo']);
});
test('staff sees all tenants', async () => {
  const rows = await withScope(db, { kind: 'staff', userId: adminId },
    tx => tx.selectFrom('tenants').select('slug').execute());
  expect(rows).toHaveLength(3);
});
test('no scope fails closed: reads return nothing, writes are rejected', async () => {
  const rows = await db.selectFrom('tenants').selectAll().execute();
  expect(rows).toEqual([]);
  await expect(db.insertInto('tenants').values({ slug: 'x', name: 'X' }).execute()).rejects.toThrow();
});
test('client cannot read audit_log', async () => {
  const rows = await withScope(db, { kind: 'client', userId: kapeClientId, tenantId: kapeId },
    tx => tx.selectFrom('audit_log').selectAll().execute());
  expect(rows).toEqual([]);
});

// test/integration/migrate.test.ts
test('migrate is idempotent', async () => {
  await migrate(TEST_MIGRATION_URL);
  expect(await migrate(TEST_MIGRATION_URL)).toEqual([]);
});
```

- [ ] **Step 2: Run and see them fail** — `npx vitest run test/integration/rls.test.ts test/integration/migrate.test.ts` → FAIL.
- [ ] **Step 3: Implement** the migration, `schema.ts` (Kysely `DB` interface matching the tables), `client.ts`, `scope.ts`, `migrate.ts` (reads `migrations/*.sql` in name order; CLI entry runs with `MIGRATION_DATABASE_URL`), `seed.ts`, and `test/global-setup.ts` (runs `migrate` on the test database once; helpers truncate tables between tests as `daloy_owner`).
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(api): tenants, users, sessions, audit log with forced row-level security`

---

### Task 3: Sign-in, sessions and role guard

**Files:**
- Create: `api/src/auth/passwords.ts`, `api/src/auth/sessions.ts`, `api/src/auth/guard.ts`, `api/src/auth/routes.ts`, `api/src/audit.ts`
- Modify: `api/src/app.ts` (register cookie plugin and auth routes; `AppDeps.db` becomes required)
- Test: `api/test/integration/auth.test.ts`

**Interfaces:**
- Consumes: `withScope`, `Tx`, `DB` (Task 2).
- Produces:
  - `hashPassword(p: string): Promise<string>`, `verifyPassword(hash: string, p: string): Promise<boolean>` (argon2id)
  - `createSession(tx: Tx, userId: string): Promise<string>` returns a random 32-byte base64url token; stores its SHA-256 as `sessions.id`; 12-hour expiry.
  - `resolveSession(db: Kysely<DB>, token: string): Promise<SessionUser | null>` where `SessionUser = { id: string; email: string; role: Role; tenantId: string | null }`
  - `requireRole(...roles: Role[]): preHandlerHookHandler` — 401 without a valid session, 403 with the wrong role; sets `request.user: SessionUser` and `request.scope: Scope` (client role → client scope; others → staff scope).
  - `audit(tx: Tx, e: { actorId: string | null; tenantId?: string | null; action: string; targetType?: string; targetId?: string; detail?: object }): Promise<void>`
  - Routes: `POST /api/auth/login {email, password}` → 200 `SessionUser` + `daloy_session` cookie (httpOnly, sameSite lax, secure when not localhost); `POST /api/auth/logout` → 204; `GET /api/auth/me` → `SessionUser`; `POST /api/auth/demo {role}` → signs in as that role's seeded user (Kape Tayo for client), only when `config.demoMode`, else 404.

- [ ] **Step 1: Write the failing tests**

```ts
test('login with the right password sets a session cookie; /me returns the user', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login',
    payload: { email: 'support@pantalan.test', password: SEED_PASSWORD } });
  expect(r.statusCode).toBe(200);
  const cookie = r.cookies.find(c => c.name === 'daloy_session')!;
  expect(cookie.httpOnly).toBe(true);
  const me = await app.inject({ url: '/api/auth/me', cookies: { daloy_session: cookie.value } });
  expect(me.json()).toMatchObject({ email: 'support@pantalan.test', role: 'support', tenantId: null });
});
test('wrong password and unknown email give the same 401', async () => {
  const a = await login('support@pantalan.test', 'wrong');
  const b = await login('nobody@pantalan.test', 'wrong');
  expect([a.statusCode, b.statusCode]).toEqual([401, 401]);
  expect(a.json()).toEqual(b.json());
});
test('logout ends the session', async () => { /* login, logout → 204, /me → 401 */ });
test('expired session is rejected', async () => { /* set expires_at in the past as owner → /me 401 */ });
test('demo login is 404 unless DEMO_MODE', async () => { /* app built with demoMode false */ });
test('login writes an audit entry', async () => { /* audit_log has action 'auth.login' for the user */ });
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Session lookups and login run under `{ kind: 'system' }` scope. Login always runs `verifyPassword` (against a fixed dummy hash when the email is unknown) so timing doesn't reveal which emails exist.
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(api): session sign-in, demo logins, role guard, audit`

---

### Task 4: Envelope, broker adapter and topology

**Files:**
- Create: `api/src/messaging/envelope.ts`, `api/src/messaging/errors.ts`, `api/src/messaging/broker.ts`, `api/src/messaging/amqp-broker.ts`, `api/src/messaging/topology.ts`, `api/test/helpers/broker.ts`
- Test: `api/test/unit/envelope.test.ts`, `api/test/integration/broker.test.ts`

**Interfaces:**
- Produces:
  - `Envelope`, `Failure` (shared types above); `newEnvelope<P>(type: string, payload: P, opts: { correlationId?: string; tenantId?: string | null; replayOf?: string }): Envelope<P>` (fresh uuid, attempt 1, empty failures; correlationId defaults to `currentContext()?.correlationId` or a new uuid); `parseEnvelope(buf: Buffer): Envelope` throws `UnparseableMessageError`.
  - `class PermanentError extends Error`; `class UnparseableMessageError extends PermanentError`
  - `interface Broker { publish(target: PublishTarget, env: Envelope, headers?: Record<string, string>): Promise<void>; consume(queue: string, onMessage: (raw: RawMessage) => Promise<void>, opts?: { prefetch?: number }): Promise<() => Promise<void>>; close(): Promise<void> }`
  - `type PublishTarget = { exchange: string; routingKey: string }` (`exchange: ''` means the default exchange, straight to the queue named by `routingKey`)
  - `interface RawMessage { body: Buffer; headers: Record<string, unknown>; ack(): void }`
  - `class AmqpBroker implements Broker` — `static connect(url: string, opts: { onReconnect?: () => Promise<void> }): Promise<AmqpBroker>`. One connection, one confirm channel for publishing, one channel per consumer. `publish` resolves only after the broker confirms. On connection close it reconnects with backoff (1 s doubling to 30 s), calls `onReconnect` (topology re-declare), and resumes every registered consumer. Body is the JSON envelope; AMQP `messageId`, `correlationId` and `type` properties mirror the envelope; `persistent: true`.
  - `interface TopologyNames { events: string; commands: string; returnX: string; parkingX: string; parkingQueue: string; tierQueues: string[] }`
  - `topologyNames(prefix: string, tiers: number): TopologyNames`
  - `declareTopology(ch: Channel, prefix: string, retryDelaysMs: number[], workQueues: WorkQueue[]): Promise<TopologyNames>` where `WorkQueue = { name: string; bindings: { exchange: 'events' | 'commands'; routingKey: string }[] }`

**Topology (exact):**
- `${p}.events` topic exchange, durable; `${p}.commands` direct exchange, durable.
- `${p}.retry.return` **headers** exchange. Each work queue is bound to it with `{ 'x-match': 'all', 'x-daloy-target': <queue name> }`.
- Tier queues `${p}.retry.0` … `${p}.retry.3`, durable, `x-message-ttl` = `retryDelaysMs[i]`, `x-dead-letter-exchange` = `${p}.retry.return`. Messages are published into them through the default exchange.
- `${p}.parking` fanout exchange → durable queue `${p}.parking`.
- Work queues: durable classic queues (not quorum queues, to stay simple on CloudAMQP's shared free broker), bound per `bindings`.
- Plan 1 declares no business work queues; Plans 3–4 pass theirs in. Queue budget: 4 tiers + 1 parking + work queues ≤ 100.

- [ ] **Step 1: Write the failing tests**

```ts
// unit
test('newEnvelope inherits correlation id from context', () => {
  runWithContext({ correlationId: 'c-1' }, () => {
    expect(newEnvelope('x', {}).correlationId).toBe('c-1');
  });
});
test('parseEnvelope rejects non-JSON and non-envelopes', () => {
  expect(() => parseEnvelope(Buffer.from('nope'))).toThrow(UnparseableMessageError);
  expect(() => parseEnvelope(Buffer.from('{"a":1}'))).toThrow(UnparseableMessageError);
});

// integration (random prefix per test file; queues and exchanges deleted afterAll)
test('declareTopology twice is harmless', async () => { /* declare, declare again, no throw */ });
test('publish → consume round trip with confirms', async () => {
  // declare with work queue {name: `${p}.test.work`, bindings: [{exchange:'commands', routingKey:'test.work'}]}
  // publish {exchange: names.commands, routingKey: 'test.work'} → consumer receives same messageId
});
test('a message in tier 0 returns to its work queue after the TTL', async () => {
  // retryDelaysMs [100, 200, 300, 400]; publish to {exchange:'', routingKey: names.tierQueues[0]}
  // with header x-daloy-target = work queue → arrives on the work queue within 2 s
});
test('reconnects after the connection drops and keeps consuming', async () => {
  // force-close the underlying connection (test hook `broker.__dropConnection()`),
  // publish after reconnect → consumer still receives it
});
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** `test/helpers/broker.ts` provides `testPrefix()` (random `t_xxxxxx`) and cleanup.
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(messaging): envelope, AMQP broker with confirms and reconnect, retry topology`

---

### Task 5: Outbox, relay and message events log

**Files:**
- Create: `api/migrations/0002_messaging.sql`, `api/src/messaging/outbox.ts`, `api/src/messaging/relay.ts`, `api/src/messaging/events-log.ts`
- Test: `api/test/integration/outbox.test.ts`

**Interfaces:**
- Consumes: `Tx`, `withScope` (Task 2); `Broker`, `Envelope`, `PublishTarget` (Task 4).
- Produces:
  - `enqueue(tx: Tx, target: PublishTarget, env: Envelope, headers?: Record<string, string>): Promise<void>`
  - `relayOnce(db: Kysely<DB>, broker: Broker, batchSize?: number /* 100 */): Promise<number>` returns how many it published
  - `startRelay(db, broker, opts: { intervalMs: number /* 500 */ }): { stop(): Promise<void> }`
  - `logEvent(tx: Tx, e: { env: Envelope; event: MessageEvent; queue?: string; detail?: object }): Promise<void>` where `type MessageEvent = 'published' | 'consumed' | 'skipped_duplicate' | 'retried' | 'parked' | 'replayed' | 'discarded'`

**0002 contents:**
- `outbox(id bigint identity pk, created_at timestamptz default now(), exchange text not null, routing_key text not null, headers jsonb not null default '{}', envelope jsonb not null, sent_at timestamptz)`; partial index on `(id) where sent_at is null`.
- `processed_messages(consumer text, message_id uuid, processed_at timestamptz default now(), primary key (consumer, message_id))`
- `message_events(id bigint identity pk, at timestamptz default now(), correlation_id text not null, message_id uuid not null, tenant_id uuid, type text not null, event text not null, queue text, attempt int not null, detail jsonb not null default '{}')`; index on `(correlation_id, at)`.
- RLS forced: `outbox` and `processed_messages` only `daloy_scope() = 'system'`; `message_events` select `daloy_can_see(tenant_id)` for staff/system (clients see their tenant's events, needed by the client portal later), insert `daloy_is_internal()`.

**Relay algorithm:** under system scope, in one transaction: `select … from outbox where sent_at is null order by id limit $n for update skip locked`; publish each in order and await its confirm; `update outbox set sent_at = now()` for those ids; `logEvent(… 'published')`. If a publish fails, stop the batch: catch the error, mark only the rows already confirmed as sent, let the transaction commit, and rethrow after the commit. The remaining rows stay unsent for the next run. A crash after a confirm but before the commit republishes those rows; consumer dedupe (Task 6) absorbs the duplicate.

- [ ] **Step 1: Write the failing tests**

```ts
test('rolled-back transaction publishes nothing', async () => {
  await expect(withScope(db, sys, async tx => {
    await enqueue(tx, target, newEnvelope('test.work', { n: 1 }));
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect(await relayOnce(db, broker)).toBe(0);
});
test('committed rows are published once, in order, and marked sent', async () => {
  // enqueue 3 → relayOnce → 3; consumer receives n = 1, 2, 3 in order; relayOnce again → 0
});
test('two relays at once publish each row exactly once', async () => {
  // enqueue 50 → Promise.all([relayOnce(db, broker), relayOnce(db2, broker2)]) → sum 50;
  // consumer receives 50 distinct messageIds
});
test('publish failure leaves remaining rows unsent', async () => {
  // fake Broker whose publish throws on the 2nd call → relayOnce rejects; row 1 sent, rows 2–3 unsent
});
test('published rows write a message_events row', async () => { /* event 'published' per messageId */ });
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(messaging): transactional outbox and relay`

---

### Task 6: Consumer wrapper: dedupe, retries, parking

**Files:**
- Create: `api/src/messaging/consumer.ts`
- Test: `api/test/integration/consumer.test.ts`

**Interfaces:**
- Consumes: `Broker`, `RawMessage`, `parseEnvelope`, `PermanentError`, `TopologyNames` (Task 4); `withScope`, `Tx` (Task 2); `logEvent` (Task 5).
- Produces:
  - `type Handler<P> = (tx: Tx, env: Envelope<P>) => Promise<void>`
  - `startConsumer<P>(deps: { db: Kysely<DB>; broker: Broker; names: TopologyNames; maxAttempts: number /* 5 */ }, queue: string, consumerName: string, handler: Handler<P>): Promise<() => Promise<void>>`

**Algorithm (the part the tests don't fully pin):**

```
on raw message:
  env = parseEnvelope(raw.body)
    on UnparseableMessageError → publish raw body to parking with headers
      {x-daloy-queue: queue, x-daloy-error: 'unparseable'}; ack; return
  try:
    runWithContext({correlationId, tenantId}) and withScope(system):
      insert processed_messages (consumerName, env.messageId) on conflict do nothing returning 1
      if no row → logEvent('skipped_duplicate'); commit; ack; return
      await handler(tx, env); logEvent('consumed')
    ack
  catch err:
    failure = {at: now, attempt: env.attempt, error: err.message, permanent: err instanceof PermanentError}
    next = {...env, failures: [...env.failures, failure]}
    if failure.permanent or env.attempt >= maxAttempts:
      publish next to parking with headers {x-daloy-queue: queue}; logEvent('parked')
    else:
      next.attempt = env.attempt + 1
      publish next to {exchange: '', routingKey: names.tierQueues[env.attempt - 1]}
        with headers {x-daloy-target: queue}; logEvent('retried')
    ack   // only after that publish is confirmed; if the publish itself fails, do not ack (redelivery)
```

The `logEvent` calls in the catch branch run in their own short system-scope transaction, since the handler's transaction rolled back.

- [ ] **Step 1: Write the failing tests** (delays `[100, 200, 300, 400]`, random prefix)

```ts
test('same messageId delivered twice runs the handler once', async () => {
  // publish the same envelope twice → handler call count 1; message_events has 'skipped_duplicate'
});
test('transient failure is retried with a higher attempt and succeeds', async () => {
  // handler throws on attempt 1, succeeds on attempt 2 → handler saw attempts [1, 2];
  // second envelope has failures.length 1
});
test('after 5 failed attempts the message is parked with all 5 failures', async () => {
  // handler always throws Error('boom') → parking queue receives envelope with attempt 5,
  // failures.map(f => f.attempt) = [1,2,3,4,5], header x-daloy-queue = work queue
});
test('PermanentError parks immediately', async () => {
  // handler throws PermanentError('bad sku') → parked with attempt 1, failures[0].permanent true
});
test('unparseable body is parked, not retried', async () => {
  // publish raw 'not json' to the work queue → parking receives it with x-daloy-error 'unparseable';
  // handler never called
});
test('handler side effects roll back on failure', async () => {
  // handler inserts an audit_log row then throws → no audit row from attempt 1
});
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(messaging): idempotent consumer with tiered retries and parking`

---

### Task 7: Dead letters: parking consumer, replay and discard API

**Files:**
- Create: `api/migrations/0003_dead_letters.sql`, `api/src/messaging/parking.ts`, `api/src/dead-letters/service.ts`, `api/src/dead-letters/routes.ts`
- Modify: `api/src/app.ts` (register routes)
- Test: `api/test/integration/dead-letters.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `startParkingConsumer(deps: { db; broker; names }): Promise<() => Promise<void>>`
  - `listDeadLetters(tx: Tx, f: { status?: DeadLetterStatus; queue?: string; tenantId?: string; limit?: number; before?: number }): Promise<DeadLetterSummary[]>`
  - `getDeadLetter(tx: Tx, id: number): Promise<DeadLetter | null>`
  - `replayDeadLetter(tx: Tx, id: number, by: SessionUser, editedPayload?: unknown): Promise<{ messageId: string }>`
  - `discardDeadLetter(tx: Tx, id: number, by: SessionUser, reason: string): Promise<void>`
  - `type DeadLetterStatus = 'open' | 'replayed' | 'discarded'`
  - Routes (staff only — `requireRole('admin', 'engineer', 'support')`):
    - `GET /api/dead-letters?status&queue&tenant&limit&before`
    - `GET /api/dead-letters/:id`
    - `POST /api/dead-letters/:id/replay` body `{ payload?: unknown }` → 202 `{ messageId }`
    - `POST /api/dead-letters/:id/discard` body `{ reason: string }` (1–500 chars) → 204

**0003 contents:** `dead_letters(id bigint identity pk, parked_at timestamptz default now(), queue text not null, message_id uuid, correlation_id text, tenant_id uuid, type text, attempt int, envelope jsonb, raw_body text /* only when unparseable */, error text not null, failures jsonb not null default '[]', status text not null default 'open' check (status in ('open','replayed','discarded')), resolved_by uuid references users, resolved_at timestamptz, resolution jsonb)`; unique `(message_id)` where not null (a redelivered parking message doesn't duplicate); index `(status, parked_at desc)`. RLS forced: select/update `daloy_is_internal()`; insert `daloy_scope() = 'system'`.

**Rules:**
- Replay builds `newEnvelope(env.type, payload, { correlationId: env.correlationId, tenantId: env.tenantId, replayOf: env.messageId })` and enqueues it to `{ exchange: '', routingKey: row.queue }` through the outbox, in the same transaction that sets `status = 'replayed'`. The status update is `where id = $1 and status = 'open'`; zero rows updated → 409 `{ error: 'already_resolved' }`.
- `support` may replay only without `payload` (403 `{ error: 'edit_requires_engineer' }`); `engineer` and `admin` may edit. An edited payload is validated as JSON only (per-type validation comes with the business types in Plans 3–4).
- Unparseable dead letters cannot be replayed (409 `{ error: 'unparseable' }`); they can be discarded.
- Replay, edit and discard each write `audit_log` (`dead_letter.replay`, `dead_letter.replay_edited` with the old and new payload, `dead_letter.discard` with the reason) and a `message_events` row (`replayed` / `discarded`).

- [ ] **Step 1: Write the failing tests**

```ts
test('parked message becomes an open dead letter with its failures', async () => {
  // drive a message to parking (handler always fails) → GET /api/dead-letters?status=open
  // contains it with attempt 5 and failures.length 5
});
test('replay publishes a new message with the same correlation id', async () => {
  // POST replay as support → 202; consumer receives env with new messageId,
  // same correlationId, replayOf = original messageId, attempt 1, failures []
});
test('second replay or discard after replay is 409', async () => { /* both 409 already_resolved */ });
test('support cannot edit the payload; engineer can', async () => {
  // support with payload → 403 edit_requires_engineer; engineer with payload → 202 and the
  // consumer receives the edited payload; audit_log has dead_letter.replay_edited
});
test('discard needs a reason', async () => { /* empty reason → 400; with reason → 204, status discarded */ });
test('client role gets 403 on every dead-letter route', async () => {});
test('unparseable dead letter can be discarded but not replayed', async () => {});
test('the same parked message delivered twice makes one dead letter', async () => {});
```

- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see them pass.**
- [ ] **Step 5: Commit** — `feat(api): dead letters with replay, edited replay and discard`

---

### Task 8: Process wiring, local setup, CI and README

**Files:**
- Create: `api/src/main.ts`, `scripts/dev-setup.sh`, `.github/workflows/ci.yml`, `README.md`
- Test: `api/test/integration/main.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `start(config: Config): Promise<{ app: FastifyInstance; stop(): Promise<void> }>` — creates the db and broker (`onReconnect` re-declares topology), declares topology, starts the relay and parking consumer, then listens on `config.port`. `stop()` closes the HTTP server, stops consumers and relay (letting in-flight work finish), closes the broker, then the pool. `main.ts` calls `start(loadConfig(process.env))` and wires `SIGTERM`/`SIGINT` to `stop()`.

**`scripts/dev-setup.sh`:** checks that Postgres.app answers on 5435 (otherwise prints the `kita/scripts/pg.sh up` hint and exits 1); creates roles `daloy_owner` (login) and `daloy_app` (login, `NOBYPASSRLS`) and databases `daloy`, `daloy_test` owned by `daloy_owner` if missing; checks `brew services list` for rabbitmq and prints the start command if it's stopped; writes `api/.env` from `.env.example` if it doesn't exist. Idempotent. Passwords come from the environment or are generated and written only into `api/.env`.

**CI (`ci.yml`):** on push and pull request; Node 24; services `postgres:17-alpine` (creates both roles in a setup step) and `rabbitmq:4-management-alpine`; steps: `npm ci`, `npm run lint`, `npm run typecheck`, `npm run migrate` against the test database, `npm test`.

**README:** what Daloy is (two paragraphs from the spec), the architecture diagram from spec §5, local setup (`scripts/dev-setup.sh`, `npm run migrate`, `SEED_PASSWORD=… npm run seed`, `npm run dev`), test commands, and a link to the spec.

- [ ] **Step 1: Write the failing test**

```ts
test('start serves /health and stop shuts down cleanly', async () => {
  const s = await start({ ...testConfig(), port: 0 });
  const r = await s.app.inject({ url: '/health' });
  expect(r.statusCode).toBe(200);
  await s.stop();   // resolves; no open handles (vitest --detectOpenHandles style check via hanging-process reporter)
});
```

- [ ] **Step 2: Run and see it fail.**
- [ ] **Step 3: Implement** `main.ts`, the script, CI and README.
- [ ] **Step 4: Run the whole suite** — `cd api && npm run lint && npm run typecheck && npm test` → all PASS. This is the batch verification point from Global Constraints.
- [ ] **Step 5: Commit** — `chore: process wiring, local setup script, CI, README`
