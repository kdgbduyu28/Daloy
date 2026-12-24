import { sql, type Selectable } from 'kysely';
import type { Tx } from '../db/client.js';
import type { RunState, WorkflowRunsTable } from '../db/schema.js';
import { newEnvelope, type Envelope } from '../messaging/envelope.js';
import { PermanentError } from '../messaging/errors.js';
import { enqueue } from '../messaging/outbox.js';
import type { TopologyNames } from '../messaging/topology.js';
import { addTimeline } from '../orders/timeline.js';
import type { CommandType, EventType } from './contract.js';

export type RunRow = Selectable<WorkflowRunsTable>;

/** What a step handler gets. Handlers change `ctx` in place; the engine saves it. */
export interface Exec<C> {
  tx: Tx;
  run: RunRow;
  ctx: C;
  now: Date;
  /** Exchange names, for steps that publish business events. */
  names: TopologyNames;
  note(kind: string, message: string, detail?: object): Promise<void>;
}

export type StepResult = { kind: 'done'; goto?: string | null } | { kind: 'hold'; reason: string } | { kind: 'ignore' };
export interface Command {
  type: CommandType;
  payload: Record<string, unknown>;
}

type Payload = Record<string, unknown>;

export interface StepDef<C> {
  name: string;
  /** Work done inside the orchestrator's transaction. */
  local?(x: Exec<C>): Promise<StepResult>;
  /** A command for a worker; the step then waits for one of its `on` events. */
  command?(x: Exec<C>): Command;
  on?: Partial<Record<EventType, (x: Exec<C>, payload: Payload) => Promise<StepResult> | StepResult>>;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface Compensation<C> {
  name: string;
  needed(ctx: C): boolean;
  local?(x: Exec<C>): Promise<void>;
  command?(x: Exec<C>): Command;
  on?: Partial<Record<EventType, (x: Exec<C>, payload: Payload) => Promise<'done' | 'abort'> | 'done' | 'abort'>>;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface WorkflowDef<C> {
  type: string;
  steps: StepDef<C>[];
  /** Undo work in this order when a run is cancelled; each runs only if needed(). */
  compensations: Compensation<C>[];
  /** False once undoing is impossible (goods left the warehouse): the run finishes instead. */
  cancellable?(ctx: C): boolean;
  /** An event for an earlier iteration (an old shipment) of the current step: ignore it. */
  isStale?(ctx: C, payload: Payload): boolean;
  /** Keep the subject (the order) in step with the run's state. */
  onState(x: Exec<C>, state: RunState): Promise<void>;
  /** The subject was cancelled after the run completed. */
  onCancelAfterCompletion?(x: Exec<C>): Promise<void>;
  /**
   * A worker's answer that came after the run gave up on it (cancelled, held or failed): a slow
   * retry, or a replayed dead letter. Save what it says was done, and return the commands that undo
   * it if the run is already cancelled. Null: nothing new.
   */
  onLateAnswer?(x: Exec<C>, type: EventType, payload: Payload): Promise<Command[] | null>;
}

export interface EngineDeps {
  names: TopologyNames;
  now?: () => Date;
}

export const DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

/** An event for a step the run has not reached yet. Thrown, so the consumer retries it later. */
export class EarlyEventError extends Error {
  override name = 'EarlyEventError';
}

interface EngineState {
  /** Compensation has started (otherwise a cancelling run waits for its in-flight step). */
  $comp?: boolean;
  cancel?: { source: string; reason?: string };
}

const TERMINAL: RunState[] = ['completed', 'cancelled'];

class Run<C extends EngineState> {
  readonly x: Exec<C>;
  changed = false;
  constructor(
    readonly def: WorkflowDef<C>,
    readonly deps: EngineDeps,
    tx: Tx,
    public row: RunRow,
    now: Date,
  ) {
    const ctx = row.context as unknown as C;
    this.x = {
      tx,
      run: row,
      ctx,
      now,
      names: deps.names,
      note: (kind, message, detail) => addTimeline(tx, { tenantId: row.tenant_id, orderId: row.subject_id, kind, message, detail }),
    };
  }

  get ctx() {
    return this.x.ctx;
  }
  step(name = this.row.current_step) {
    return this.def.steps.find((s) => s.name === name);
  }
  nextStepName(name: string): string | null {
    const i = this.def.steps.findIndex((s) => s.name === name);
    return this.def.steps[i + 1]?.name ?? null;
  }
  comp(name = this.row.comp_queue[0]) {
    return this.def.compensations.find((c) => c.name === name);
  }

  set(patch: Partial<RunRow>) {
    this.row = { ...this.row, ...patch };
    this.x.run = this.row;
    this.changed = true;
  }

  async setState(state: RunState, extra: Partial<RunRow> = {}) {
    const terminal = TERMINAL.includes(state) || state === 'failed';
    this.set({ state, ...extra, ...(terminal ? { finished_at: this.x.now, waiting: false, deadline_at: null } : {}) });
    await this.def.onState(this.x, state);
  }

  async stepRow(step: string, kind: 'forward' | 'compensation') {
    const open = await this.x.tx
      .selectFrom('workflow_steps')
      .select('id')
      .where('run_id', '=', this.row.id)
      .where('step', '=', step)
      .where('kind', '=', kind)
      .where('status', '=', 'running')
      .executeTakeFirst();
    if (open) {
      await this.x.tx.updateTable('workflow_steps').set({ attempt: this.row.step_attempt }).where('id', '=', open.id).execute();
      return;
    }
    await this.x.tx
      .insertInto('workflow_steps')
      .values({ tenant_id: this.row.tenant_id, run_id: this.row.id, step, kind, attempt: this.row.step_attempt, status: 'running', started_at: this.x.now })
      .execute();
  }

  async finishRow(step: string, kind: 'forward' | 'compensation', status: 'done' | 'held' | 'failed', error?: string) {
    await this.x.tx
      .updateTable('workflow_steps')
      .set({ status, finished_at: this.x.now, error: error ?? null })
      .where('run_id', '=', this.row.id)
      .where('step', '=', step)
      .where('kind', '=', kind)
      .where('status', '=', 'running')
      .execute();
  }

  async send(cmd: Command, step: string, kind: 'forward' | 'compensation', timeoutMs: number) {
    const payload = { ...cmd.payload, runId: this.row.id, step, attempt: this.row.step_attempt, kind };
    await enqueue(
      this.x.tx,
      { exchange: this.deps.names.commands, routingKey: cmd.type },
      newEnvelope(cmd.type, payload, { correlationId: this.row.subject_id, tenantId: this.row.tenant_id }),
    );
    this.set({ waiting: true, deadline_at: new Date(this.x.now.getTime() + timeoutMs) });
  }

  /** Move the forward pointer. `null` completes the run. */
  async moveTo(next: string | null) {
    this.set({ current_step: next, step_attempt: 1, waiting: false, deadline_at: null });
    if (next === null && this.row.state === 'running') await this.setState('completed');
  }

  /** Apply a forward step's result. While cancelling, only the pointer moves. */
  async applyForward(step: StepDef<C>, r: StepResult) {
    if (r.kind === 'ignore') return;
    if (r.kind === 'hold') {
      await this.finishRow(step.name, 'forward', 'held', r.reason);
      this.set({ waiting: false, deadline_at: null, hold_reason: r.reason });
      if (this.row.state === 'running') await this.setState('held');
      return;
    }
    await this.finishRow(step.name, 'forward', 'done');
    await this.moveTo(r.goto === undefined ? this.nextStepName(step.name) : r.goto);
  }

  /** Run forward steps until one has to wait. */
  async drive() {
    for (let guard = 0; guard < 50 && this.row.state === 'running' && !this.row.waiting; guard++) {
      const step = this.step();
      if (!step) {
        await this.moveTo(null);
        return;
      }
      await this.stepRow(step.name, 'forward');
      if (step.local) {
        await this.applyForward(step, await step.local(this.x));
        continue;
      }
      const timeout = step.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (step.command) await this.send(step.command(this.x), step.name, 'forward', timeout);
      else this.set({ waiting: true, deadline_at: new Date(this.x.now.getTime() + timeout) });
    }
  }

  neededCompensations(): string[] {
    return this.def.compensations.filter((c) => c.needed(this.ctx)).map((c) => c.name);
  }

  /**
   * A forward answer that came during compensation can be news of work the queue was built without
   * (a slow wms.accepted): undo that too.
   */
  queueNews(before: string[]) {
    if (!this.ctx.$comp) return;
    const added = this.neededCompensations().filter((n) => !before.includes(n) && !this.row.comp_queue.includes(n));
    if (added.length) this.set({ comp_queue: [...this.row.comp_queue, ...added] });
  }

  /** The run is not waiting for anything, so commands sent here have no deadline. */
  async lateAnswer(type: EventType, p: Payload): Promise<'applied' | 'ignored'> {
    const needed = this.neededCompensations();
    const commands = await this.def.onLateAnswer?.(this.x, type, p);
    if (!commands) return 'ignored';
    this.queueNews(needed);
    for (const cmd of commands) {
      await enqueue(
        this.x.tx,
        { exchange: this.deps.names.commands, routingKey: cmd.type },
        newEnvelope(cmd.type, { ...cmd.payload, runId: this.row.id, kind: 'compensation' }, { correlationId: this.row.subject_id, tenantId: this.row.tenant_id }),
      );
    }
    return 'applied';
  }

  inFlight(): boolean {
    return this.row.waiting && !!this.step()?.command;
  }

  async beginCompensation() {
    if (this.def.cancellable && !this.def.cancellable(this.ctx)) {
      await this.def.onCancelAfterCompletion?.(this.x);
      await this.setState('running');
      await this.drive();
      return;
    }
    const current = this.step();
    if (current && this.row.current_step) await this.finishRow(current.name, 'forward', 'failed', 'cancelled');
    this.ctx.$comp = true;
    this.set({ comp_queue: this.neededCompensations(), waiting: false, deadline_at: null, step_attempt: 1 });
    await this.driveCompensation();
  }

  async driveCompensation() {
    for (let guard = 0; guard < 20 && this.row.state === 'cancelling' && !this.row.waiting; guard++) {
      const c = this.comp();
      if (!c) {
        this.ctx.$comp = false;
        await this.setState('cancelled');
        return;
      }
      await this.stepRow(c.name, 'compensation');
      if (c.local) {
        await c.local(this.x);
        await this.finishComp(c);
        continue;
      }
      if (c.command) await this.send(c.command(this.x), c.name, 'compensation', c.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      else await this.finishComp(c);
    }
  }

  async finishComp(c: Compensation<C>) {
    await this.finishRow(c.name, 'compensation', 'done');
    this.set({ comp_queue: this.row.comp_queue.slice(1), waiting: false, deadline_at: null, step_attempt: 1 });
  }

  async save() {
    const r = await this.x.tx
      .updateTable('workflow_runs')
      .set({
        state: this.row.state,
        context: JSON.stringify(this.ctx),
        current_step: this.row.current_step,
        step_attempt: this.row.step_attempt,
        waiting: this.row.waiting,
        deadline_at: this.row.deadline_at,
        hold_reason: this.row.hold_reason,
        comp_queue: this.row.comp_queue,
        finished_at: this.row.finished_at,
        updated_at: this.x.now,
        version: sql`version + 1`,
      })
      .where('id', '=', this.row.id)
      .where('version', '=', this.row.version)
      .returning('version')
      .executeTakeFirst();
    if (!r) throw new Error(`workflow run ${this.row.id} changed underneath us`);
  }
}

async function lockRun(tx: Tx, type: string, env: Envelope): Promise<RunRow | undefined> {
  const p = (env.payload ?? {}) as Payload;
  let q = tx.selectFrom('workflow_runs').selectAll().forUpdate();
  if (env.type === 'order.cancel_requested' && typeof p.orderId === 'string') {
    q = q.where('type', '=', type).where('subject_id', '=', p.orderId);
  } else if (typeof p.runId === 'string') {
    q = q.where('id', '=', p.runId);
  } else {
    return undefined;
  }
  return q.executeTakeFirst();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Apply one event to its run, in the consumer's transaction. Commands caused by the event go to
 * the outbox in the same transaction. Returns what happened, for logs and tests.
 */
export async function handleWorkflowEvent<C extends EngineState>(
  tx: Tx,
  deps: EngineDeps,
  def: WorkflowDef<C>,
  env: Envelope,
): Promise<'applied' | 'ignored'> {
  const p = (env.payload ?? {}) as Payload;
  const id = env.type === 'order.cancel_requested' ? p.orderId : p.runId;
  if (typeof id !== 'string' || !UUID.test(id)) throw new PermanentError(`${env.type}: payload has no valid ${env.type === 'order.cancel_requested' ? 'orderId' : 'runId'}`);
  const row = await lockRun(tx, def.type, env);
  if (!row) throw new PermanentError(`${env.type}: no ${def.type} run for ${id}`);
  const run = new Run<C>(def, deps, tx, row, deps.now?.() ?? new Date());
  const result = await dispatch(run, env.type as EventType, p);
  if (result === 'applied') await run.save();
  return result;
}

async function dispatch<C extends EngineState>(run: Run<C>, type: EventType, p: Payload): Promise<'applied' | 'ignored'> {
  const state = run.row.state;

  if (type === 'order.cancel_requested') {
    if (state === 'completed') {
      await run.def.onCancelAfterCompletion?.(run.x);
      return 'applied';
    }
    if (state === 'cancelled' || state === 'cancelling') return 'ignored';
    run.ctx.cancel = { source: typeof p.source === 'string' ? p.source : 'channel', reason: typeof p.reason === 'string' ? p.reason : undefined };
    const wasInFlight = state === 'running' && run.inFlight();
    await run.setState('cancelling', { hold_reason: null });
    if (!wasInFlight) await run.beginCompensation();
    return 'applied';
  }

  if (state === 'cancelled') return run.lateAnswer(type, p);
  if (TERMINAL.includes(state)) return 'ignored';

  if (type === 'workflow.advance') {
    if (state !== 'running' || run.row.waiting) return 'ignored';
    await run.drive();
    return 'applied';
  }

  if (type === 'workflow.resume') {
    if (state !== 'held' && state !== 'failed') return 'ignored';
    run.set({ hold_reason: null, step_attempt: 1, waiting: false, deadline_at: null, finished_at: null });
    if (run.ctx.cancel) {
      // A cancellation failed part-way: finish undoing, never resume the forward steps.
      await run.setState('cancelling');
      if (run.ctx.$comp) await run.driveCompensation();
      else await run.beginCompensation();
      return 'applied';
    }
    await run.setState('running');
    await run.drive();
    return 'applied';
  }

  if (type === 'workflow.timeout') {
    if (!run.row.waiting || p.step === undefined || p.attempt !== run.row.step_attempt) return 'ignored';
    const comp = state === 'cancelling' && run.ctx.$comp;
    const name = comp ? run.row.comp_queue[0] : run.row.current_step;
    if (p.step !== name) return 'ignored';
    if (state === 'cancelling' && !comp) {
      // The forward step we were waiting on never answered; compensate what is known.
      await run.beginCompensation();
      return 'applied';
    }
    const def = comp ? run.comp() : run.step();
    if (!def) return 'ignored';
    const max = def.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (def.command && run.row.step_attempt < max) {
      run.set({ step_attempt: run.row.step_attempt + 1 });
      await run.stepRow(def.name, comp ? 'compensation' : 'forward');
      await run.x.note('retry', `${def.name}: no answer, sending again (attempt ${run.row.step_attempt} of ${max})`);
      await run.send(def.command(run.x), def.name, comp ? 'compensation' : 'forward', def.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      return 'applied';
    }
    await run.finishRow(def.name, comp ? 'compensation' : 'forward', 'failed', 'timed out');
    await run.x.note('failed', `${def.name} timed out after ${run.row.step_attempt} attempt(s)`);
    await run.setState('failed', { hold_reason: `${def.name}_timed_out` });
    return 'applied';
  }

  if (state === 'held' || state === 'failed') return run.lateAnswer(type, p);
  if (run.def.isStale?.(run.ctx, p)) return 'ignored';

  // A compensation's answer.
  if (state === 'cancelling' && run.ctx.$comp) {
    const c = run.comp();
    const handler = c?.on?.[type];
    if (c && handler && run.row.waiting) {
      const outcome = await handler(run.x, p);
      if (outcome === 'abort') {
        await run.finishRow(c.name, 'compensation', 'failed', 'too late to undo');
        run.ctx.$comp = false;
        run.set({ comp_queue: [], waiting: false, deadline_at: null, step_attempt: 1 });
        await run.setState('running');
        await run.drive();
      } else {
        await run.finishComp(c);
        await run.driveCompensation();
      }
      return 'applied';
    }
  }

  // A forward step's answer. While cancelling it is still applied, to learn what was done (a
  // parcel that shipped anyway), but only the forward pointer moves: while compensating, the
  // waiting/attempt fields belong to the compensation step.
  const step = run.step();
  const handler = step?.on?.[type];
  if (step && handler && (run.row.waiting || run.ctx.$comp)) {
    const needed = run.neededCompensations();
    const r = await handler(run.x, p);
    if (r.kind === 'ignore') return 'ignored';
    if (state === 'cancelling') {
      const next = r.kind === 'done' ? (r.goto === undefined ? run.nextStepName(step.name) : r.goto) : run.row.current_step;
      await run.finishRow(step.name, 'forward', r.kind === 'done' ? 'done' : 'held', r.kind === 'hold' ? r.reason : undefined);
      if (run.ctx.$comp) {
        run.set({ current_step: next });
        run.queueNews(needed);
      } else {
        run.set({ current_step: next, step_attempt: 1, waiting: false, deadline_at: null });
        await run.beginCompensation();
      }
      return 'applied';
    }
    await run.applyForward(step, r);
    await run.drive();
    return 'applied';
  }

  // Not for the current step: early (a later step handles it) or stale.
  const idx = run.def.steps.findIndex((s) => s.name === run.row.current_step);
  if (run.def.steps.slice(idx + 1).some((s) => s.on?.[type])) {
    throw new EarlyEventError(`${type} arrived before ${run.row.current_step} finished; retrying later`);
  }
  return 'ignored';
}
