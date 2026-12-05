# Daloy Plan 3: Workflow Engine and Fulfillment Saga Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A typed workflow engine and the order-fulfillment saga: canonical orders, SKU mapping, a stock ledger, an orchestrator that advances runs from events and sends commands through the outbox, timeouts, cancellation with compensation in reverse, and partial shipments.

**Architecture:** One orchestrator consumer (queue `<prefix>.orchestrator`, bound to the events exchange) runs every event through `handleWorkflowEvent(tx, deps, env)` inside the idempotent consumer's transaction. The run row is locked (`for update`), the definition decides what the event means, and resulting commands go to the outbox in the same transaction. A scheduler turns passed deadlines into `workflow.timeout` events. Workers that execute commands against partners are **Plan 4**. Here the tests play those workers, and the contract they will implement is fixed in `src/workflows/contract.ts`.

**Tech Stack:** as Plans 1–2.

**Spec:** `docs/superpowers/specs/2026-12-05-daloy-design.md` §5.1 (ordering), §5.3 (engine), §6.1 (saga), §11 (tests), §12 phase 3. `main` at `77073f7`.

## Global Constraints

- Everything in Plans 1–2's constraints applies.
- Daloy code never imports from `src/sim/`. The demo catalogue both sides seed from moves to `src/demo/catalogue.ts`.
- Every new tenant table has forced RLS: clients see their own tenant (`daloy_can_see(tenant_id)`), and only internal scopes write.
- Only publish to routing keys some queue is bound to: the relay dead-letters unroutable messages. So `order.received` and `workflow.failed` fan-out waits for Plan 4/6 consumers. Plan 3 declares the command queues (`wms.submit`, `wms.cancel`, `wms.label`, `carrier.label`, `carrier.void`, `channel.fulfill`, `channel.cancel`) so commands queue up for Plan 4's workers.
- Event routing key: `<event type>.<tenant id>` (spec §5.2: keys carry the tenant). The orchestrator binds `wms.#`, `carrier.#`, `channel.#`, `workflow.#` and `order.#`.

## Review Focus

- **Duplicate and out-of-order events** (`wms.packed` before `wms.accepted`, the same `wms.shipped` twice): early events are retried later (thrown as a plain error, so the consumer's retry tiers hold them), and stale or duplicate ones are ignored. Test in Task 3.
- **Cancellation racing the warehouse**: cancel while the parcel ships. Exactly one outcome: either everything is undone (no label left, stock released) or the order counts as shipped with "return expected", never both. Task 4's table test runs cancel at every stop point.
- **Two events for one run at the same moment**: the run row is locked, so they apply one after the other; version increments. Test in Task 3.
- **A worker that never answers**: the scheduler re-sends a command up to its max attempts, then marks the run failed and the order "needs attention", never silently stuck. Test in Task 5.
- **Bad orders**: unknown SKU, bad address and no stock all hold the order with a reason and reserve nothing; resume after the fix continues from the held step. Tests in Tasks 2 and 4.

---

## File structure

```
api/migrations/0005_workflows.sql   orders, order_timeline, sku_mappings, inventory_levels,
                                    inventory_reservations, workflow_runs, workflow_steps (all RLS)
api/src/demo/catalogue.ts           moved from src/sim (both sides seed from it)
api/src/inventory/ledger.ts         reserve / consume / release
api/src/orders/canonical.ts         CanonicalOrder type + TypeBox schema
api/src/orders/intake.ts            receiveOrder(): order + run + first event, idempotent
api/src/orders/timeline.ts          addTimeline()
api/src/orders/routes.ts            GET list/detail, POST cancel/resume
api/src/workflows/contract.ts       command and event types + payloads (Plan 4 implements)
api/src/workflows/engine.ts         generic definitions + handleWorkflowEvent
api/src/workflows/fulfillment.ts    the saga definition
api/src/workflows/orchestrator.ts   startOrchestrator(), queue definitions
api/src/workflows/scheduler.ts      timeouts → workflow.timeout events
```

### Task 1: Schema, catalogue move, ledger, canonical order, intake

- `0005_workflows.sql`:
  - **orders**: `id`, `tenant_id`, `channel`, `channel_order_id`, `channel_order_number`, `status`, `hold_reason`, `customer`, `ship_to`, `lines` (jsonb), `currency`, `total_minor`, `placed_at`, `received_at`, `updated_at`; unique `(tenant_id, channel, channel_order_id)`. Status: `received | on_hold | processing | partially_shipped | shipped | cancelling | cancelled | return_expected | needs_attention`.
  - **order_timeline**: `id`, `tenant_id`, `order_id`, `at`, `kind`, `message`, `detail`.
  - **sku_mappings**: `tenant_id`, `channel` (`'*'` = all channels), `channel_sku`, `warehouse_sku`; pk `(tenant_id, channel, channel_sku)`.
  - **inventory_levels**: `tenant_id`, `warehouse_sku`, `on_hand`, `reserved`, `safety_buffer`, `updated_at`; checks keep `reserved` and `on_hand` ≥ 0.
  - **inventory_reservations**: `id`, `tenant_id`, `order_id`, `warehouse_sku`, `qty`, `consumed`, `status` (`held | consumed | released`); unique `(order_id, warehouse_sku)`.
  - **workflow_runs**: `id`, `tenant_id`, `type`, `subject_id`, `state` (`running | held | cancelling | completed | cancelled | failed`), `version`, `context`, `current_step`, `step_attempt`, `waiting` (bool), `deadline_at`, `hold_reason`, `comp_queue` (text[]), `created_at`, `updated_at`, `finished_at`; unique `(type, subject_id)`.
  - **workflow_steps**: `id`, `tenant_id`, `run_id`, `step`, `kind` (`forward | compensation`), `attempt`, `status` (`running | done | held | failed | ignored`), `started_at`, `finished_at`, `error`.
- Seed: a `'*'` mapping for every demo product, and `inventory_levels` equal to the demo stock.
- `reserve(tx, tenantId, orderId, lines: {warehouseSku, qty}[]): Promise<{ ok: true } | { ok: false; short: string[] }>`. Locks the level rows in SKU order, checks `on_hand − reserved − safety_buffer ≥ qty` for every line and reserves only if all fit. Idempotent per order.
- `consume(tx, orderId, lines)` takes shipped units out of `on_hand` and `reserved`. `release(tx, orderId)` returns whatever was not consumed.
- `receiveOrder(tx, names, tenantId, order: CanonicalOrder): Promise<{ orderId; runId; created }>`. Inserts the order, the run (`fulfillment`, state `running`, step `validate`), a timeline entry and a `workflow.advance` event. A second call with the same channel order id returns the existing ids and enqueues nothing.

Tests (`test/workflows/ledger.test.ts`, `intake.test.ts`):
- reserve all-or-nothing, so a short line reserves nothing and names the SKU
- reserving twice holds the stock once
- consuming part then releasing returns only the rest
- two concurrent orders for the last units: exactly one gets them
- intake twice → one order and one event
- a client sees only its own orders (RLS)

### Task 2–4: Engine, saga, cancellation (one unit: they are tested together)

**Engine** (`engine.ts`):

```ts
type StepResult<C> =
  | { kind: 'done'; ctx?: C; goto?: string | null }   // goto null = finish
  | { kind: 'hold'; reason: string; ctx?: C }
  | { kind: 'ignore' };                              // stale for this iteration
interface StepDef<C> {
  name: string;
  local?(x: Exec<C>): Promise<StepResult<C>>;        // runs in the orchestrator tx
  command?(c: C, run: RunRef): { type: CommandType; payload: object };
  on?: Partial<Record<EventType, (x: Exec<C>, payload: any) => Promise<StepResult<C>> | StepResult<C>>>;
  timeoutMs?: number; maxAttempts?: number;           // defaults 5 min, 3
}
interface Compensation<C> {
  name: string; needed(c: C): boolean;
  local?(x: Exec<C>): Promise<void>;
  command?(c: C, run: RunRef): { type; payload };
  on?: Partial<Record<EventType, (x, payload) => { outcome: 'done' | 'abort'; ctx?: C; note?: string }>>;
  timeoutMs?: number; maxAttempts?: number;
}
interface WorkflowDef<C> { type: string; steps: StepDef<C>[]; compensations: Compensation<C>[];
  onState(x: Exec<C>, state: RunState): Promise<void>; }   // keeps orders.status in step
```

`handleWorkflowEvent(tx, deps, env)` rules:
1. Find and lock the run (`payload.runId`, or `orderId` for `order.cancel_requested`). No run → `PermanentError`.
2. Terminal runs ignore everything, except a cancel on a completed run, which records "return expected".
3. `workflow.advance` / `workflow.resume` (resume only from `held` or `failed`; attempt resets) → drive.
4. `workflow.timeout {step, attempt, kind}`: only if it matches the waiting step and attempt. Below max → re-send the command as attempt + 1. At max → state `failed`, order `needs_attention`.
5. `order.cancel_requested`: a running, held or failed run becomes `cancelling`, and its needed compensations are queued in definition order. If the current step has a command in flight, wait for its answer first (its event is applied to the context and the pointer advances, without driving). Otherwise start compensating now.
6. Any other event:
   - Matches the current forward step's `on` → apply it, and drive if still running.
   - Matches the current compensation → apply it. `abort` means it was too late: the run goes back to `running` with "return expected" set, and drives on.
   - A later forward step handles it → throw `EarlyEventError` (a plain error, so the consumer retries it after 30 s).
   - Otherwise → stale; record it as an `ignored` step and return.
7. **Drive**: execute steps from `current_step`. A local step runs inline. A command step enqueues its command (target `commands`, routing key = command type) and waits with `deadline_at`. A wait-only step just waits with a deadline. Past the last step the run completes.

Every change bumps `version` and writes a `workflow_steps` row and a timeline entry.

**Saga** (`fulfillment.ts`):

| # | Step | Kind | Settles on |
|---|---|---|---|
| 1 | `validate` | local: address (line1, city, 4-digit postal code) and SKU mapping. Failure → hold `invalid_address` / `unmapped_sku` | — |
| 2 | `reserve` | local, via the ledger. Short → hold `insufficient_stock` | — |
| 3 | `submit` | command `wms.submit {externalRef: <orderId>-<n>}` | `wms.accepted` · `wms.rejected` → hold `wms_rejected` |
| 4 | `pack` | wait (2 h) | `wms.packed {packed}` (may carry `backordered`) |
| 5 | `label` | command `carrier.label` (parcel from packed) | `carrier.labelled` · `carrier.label_failed` → hold |
| 6 | `attach` | command `wms.label` | `wms.labelled` |
| 7 | `ship` | wait (2 h) | `wms.shipped` → consume the packed units |
| 8 | `fulfill` | command `channel.fulfill` | `channel.fulfilled` → backordered lines left? Add shipment *n+1* and go to `submit`; otherwise complete |

Every event payload carries `runId` and `shipment` (the iteration). An event for another shipment is ignored.

Compensations, in this order:
1. `wms_cancel`: current shipment submitted and not shipped. `wms.cancelled`, or `wms.cancel_failed {error: 'already_shipped'}` → **abort** (return expected).
2. `void_label`: label bought, not shipped. `carrier.voided`, or `carrier.void_failed` → done, with a note.
3. `release`: local, `release()`.
4. `notify_channel`: the cancel did not come from the channel. `channel.cancel` → `channel.cancelled`.

Order status follows the run: running → `processing` (`received` before submit), held → `on_hold`, cancelling, cancelled, failed → `needs_attention`, completed → `shipped`, and `partially_shipped` between shipments.

Tests (`test/workflows/saga.test.ts`; a `pump()` helper reads the outbox, marks rows sent, and answers commands as scripted fake workers):
- happy path ends `shipped`, with the commands in order and the stock consumed
- partial shipment → a second WMS order for the backordered lines, then `shipped`
- holds: unmapped SKU, bad address, no stock, WMS rejects; resume after adding a mapping continues
- duplicate `wms.shipped` is ignored
- early `wms.packed` throws `EarlyEventError`
- an event for an old shipment is ignored
- **table**: cancel at each stop point (held; submit in flight; accepted; packed; labelled; attached), each with its expected compensation commands, final status and stock; also cancel after shipped (return expected) and the race (`wms.cancel_failed already_shipped` → shipped and return expected, no void)
- cancel while `submit` is in flight waits for `wms.accepted`, then sends `wms.cancel`
- concurrent events on one run serialize (version +2)

### Task 5: Scheduler, orchestrator wiring, order API

- `scanDeadlines(db, names, now): Promise<number>` claims runs with `deadline_at ≤ now` (`skip locked`), enqueues `workflow.timeout {runId, step, attempt, kind}` and clears `deadline_at`. `startScheduler(db, names, {intervalMs: 5000})`.
- `startOrchestrator({db, broker, names, maxAttempts})` consumes `<prefix>.orchestrator`. `workQueues(prefix)` lists the orchestrator queue and the command queues; `main.ts` declares them and starts the orchestrator and scheduler.
- API (staff, plus clients reading their own via RLS):
  - `GET /api/orders?status=&limit=`
  - `GET /api/orders/:id` → order, run, steps, timeline
  - `POST /api/orders/:id/cancel {reason}` (support+) → `order.cancel_requested {source: 'staff'}`, audited, 202
  - `POST /api/orders/:id/resume` (support+), 202 or 409 when the run is not held or failed

Tests:
- a timeout re-sends with attempt 2, and after 3 attempts the run fails with the order `needs_attention`
- the scheduler claims each deadline once
- the API: list, detail, a client cannot read another tenant's order (404), cancel → event, resume only when held
- one broker test: intake → relay → orchestrator → command on the `wms.submit` queue

- [ ] **Verify:** `npm run lint && npm run typecheck && npm test`; commit; push; CI green.
