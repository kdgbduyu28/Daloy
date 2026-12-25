import { sql, type Kysely } from 'kysely';
import { audit } from '../audit.js';
import type { SessionUser } from '../auth/sessions.js';
import type { Tx } from '../db/client.js';
import type { DB, SimSystem, TriageAiOutcome } from '../db/schema.js';
import { withScope, type Scope } from '../db/scope.js';
import type { Failure } from '../messaging/envelope.js';
import { isShared } from '../messaging/partner.js';
import type { Cause } from './causes.js';
import { classify } from './classify.js';
import { explain, type Suggestion } from './explain.js';
import { factsOf, fingerprint, statusOf, type Facts } from './facts.js';
import { buildPrompt, checkAnswer, costMicros, ModelError, worstCaseMicros, type Answer, type TriageModel } from './model.js';
import type { Runbook } from './runbooks.js';
import { findIncidents, findRunbooks, type PastIncident } from './search.js';

export type Target = { kind: 'dead_letter'; id: number } | { kind: 'connection'; id: string };

export interface AiSummary extends Answer {
  provider: string;
  model: string;
  at: string;
}
export type AiProblem = 'over_budget' | 'timeout' | 'provider_error' | 'invalid_answer';
export interface Feedback {
  cause: Cause;
  note: string;
  recordedAt: string;
  /** Whether each suggestion named the real cause. Null: there was no AI summary. */
  rulesRight: boolean;
  aiRight: boolean | null;
}
export interface Triage {
  /** Always from the rules. */
  suggestion: Suggestion;
  runbooks: Runbook[];
  incidents: PastIncident[];
  /** Only when a person asked for it, and only if it passed every check. */
  ai: AiSummary | null;
  feedback: Feedback | null;
}
export interface AiLimits {
  timeoutMs: number;
  dailyUsd: number;
  dailyCalls: number;
}

export class TriageError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_failing' | 'ai_off',
    readonly status: 404 | 409,
  ) {
    super(code);
  }
}

interface Loaded extends Triage {
  tenantId: string | null;
  facts: Facts;
}

async function recentCalls(tx: Tx, partner: SimSystem, tenantId: string | null): Promise<Facts['recent']> {
  let q = tx
    .selectFrom('message_events')
    .select([
      sql<number>`count(*)::int`.as('attempts'),
      sql<number>`(count(*) filter (where event <> 'consumed'))::int`.as('failures'),
      sql<number>`(count(distinct message_id) filter (where event <> 'consumed'))::int`.as('failingMessages'),
    ])
    .where('partner', '=', partner)
    // Incoming webhooks say nothing about whether the partner answers Daloy.
    .where('type', '<>', 'partner.webhook')
    .where('event', 'in', ['consumed', 'retried', 'parked'])
    .where('at', '>', sql<Date>`now() - interval '30 minutes'`);
  if (!isShared(partner)) q = q.where('tenant_id', 'is not distinct from', tenantId);
  return q.executeTakeFirstOrThrow();
}

async function othersOpen(tx: Tx, partner: SimSystem, tenantId: string | null, exceptId: number | null): Promise<number> {
  let q = tx.selectFrom('dead_letters').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'open').where('partner', '=', partner);
  if (!isShared(partner)) q = q.where('tenant_id', 'is not distinct from', tenantId);
  if (exceptId !== null) q = q.where('id', '<>', exceptId);
  return (await q.executeTakeFirstOrThrow()).n;
}

async function deadLetterFailure(tx: Tx, id: number): Promise<{ error: string; facts: Facts; tenantId: string | null }> {
  const d = await tx.selectFrom('dead_letters').selectAll().where('id', '=', id).executeTakeFirst();
  if (!d) throw new TriageError('not_found', 404);
  const failures = d.failures as Failure[];
  const last = failures.at(-1);
  let answeredSince: boolean | null = null;
  if (d.partner) {
    let q = tx.selectFrom('connections').select('last_success_at').where('system', '=', d.partner);
    q = isShared(d.partner) ? q.where('tenant_id', 'is', null) : q.where('tenant_id', 'is not distinct from', d.tenant_id);
    const c = await q.executeTakeFirst();
    if (c?.last_success_at) answeredSince = c.last_success_at > d.parked_at;
  }
  const facts = factsOf(d.error, {
    subject: 'dead_letter',
    partner: d.partner,
    type: d.type,
    // Without failures it never was a readable message.
    permanent: last?.permanent ?? true,
    attempts: d.attempt ?? 1,
    earlierStatuses: failures.slice(0, -1).map((f) => statusOf(String(f.error))).filter((s) => s !== null),
    recent: d.partner && (await recentCalls(tx, d.partner, d.tenant_id)),
    answeredSince,
    othersOpen: d.partner ? await othersOpen(tx, d.partner, d.tenant_id, d.id) : 0,
  });
  return { error: d.error, facts, tenantId: d.tenant_id };
}

async function connectionFailure(tx: Tx, id: string): Promise<{ error: string; facts: Facts; tenantId: string | null }> {
  const c = await tx.selectFrom('connections').select(['system', 'tenant_id', 'last_error', 'last_error_at', 'last_success_at']).where('id', '=', id).executeTakeFirst();
  if (!c) throw new TriageError('not_found', 404);
  if (!c.last_error || !c.last_error_at || (c.last_success_at && c.last_success_at >= c.last_error_at)) throw new TriageError('not_failing', 409);
  const facts = factsOf(c.last_error, {
    subject: 'connection',
    partner: c.system,
    type: null,
    permanent: false,
    attempts: 1,
    earlierStatuses: [],
    recent: await recentCalls(tx, c.system, c.tenant_id),
    answeredSince: false,
    othersOpen: await othersOpen(tx, c.system, c.tenant_id, null),
  });
  return { error: c.last_error, facts, tenantId: c.tenant_id };
}

/** The columns that say what an incident or AI call is about. */
const about = (t: Target) => ({ dead_letter_id: t.kind === 'dead_letter' ? t.id : null, connection_id: t.kind === 'connection' ? t.id : null });

async function latestAi(tx: Tx, t: Target): Promise<AiSummary | null> {
  let q = tx.selectFrom('triage_ai_calls').select(['at', 'provider', 'model', 'answer']).where('outcome', '=', 'ok').orderBy('id', 'desc').limit(1);
  if (t.kind === 'dead_letter') q = q.where('dead_letter_id', '=', t.id);
  // A connection fails for new reasons over time; an old summary would mislead.
  else q = q.where('connection_id', '=', t.id).where('at', '>', sql<Date>`now() - interval '1 hour'`);
  const r = await q.executeTakeFirst();
  return r?.answer ? { ...(r.answer as Answer), provider: r.provider, model: r.model, at: r.at.toISOString() } : null;
}

async function latestFeedback(tx: Tx, t: Target): Promise<Feedback | null> {
  let q = tx.selectFrom('triage_incidents').select(['cause', 'note', 'recorded_at', 'rules_cause', 'ai_cause']).orderBy('id', 'desc').limit(1);
  if (t.kind === 'dead_letter') q = q.where('dead_letter_id', '=', t.id);
  else q = q.where('connection_id', '=', t.id).where('recorded_at', '>', sql<Date>`now() - interval '1 hour'`);
  const r = await q.executeTakeFirst();
  if (!r) return null;
  return {
    cause: r.cause as Cause,
    note: r.note,
    recordedAt: r.recorded_at.toISOString(),
    rulesRight: r.rules_cause === r.cause,
    aiRight: r.ai_cause === null ? null : r.ai_cause === r.cause,
  };
}

async function load(tx: Tx, t: Target): Promise<Loaded> {
  const { error, facts, tenantId } = t.kind === 'dead_letter' ? await deadLetterFailure(tx, t.id) : await connectionFailure(tx, t.id);
  const incidents = await findIncidents(tx, facts, tenantId, t.kind === 'dead_letter' ? { deadLetterId: t.id } : {});
  let verdict = classify(error, facts);
  // What the rules cannot name, staff may already have named for this very failure.
  const known = incidents.find((i) => i.same);
  if (verdict.cause === 'unknown' && known) verdict = { cause: known.cause, confidence: 'medium' };
  const suggestion = explain(verdict, facts);
  if (known) suggestion.evidence.push(`Staff recorded the cause of the same failure before (${known.id.replace(':', ' ')}).`);
  return {
    tenantId,
    facts,
    suggestion,
    runbooks: await findRunbooks(tx, facts, verdict.cause),
    incidents,
    ai: await latestAi(tx, t),
    feedback: await latestFeedback(tx, t),
  };
}

const visible = ({ suggestion, runbooks, incidents, ai, feedback }: Loaded): Triage => ({ suggestion, runbooks, incidents, ai, feedback });

/** The likely cause, its evidence and next steps. Reads only. */
export const triage = async (tx: Tx, t: Target): Promise<Triage> => visible(await load(tx, t));

/** Staff say what it really was. Kept once per dead letter (a correction replaces it), and searched from then on. */
export async function recordCause(tx: Tx, by: SessionUser, t: Target, a: { cause: Cause; note: string }): Promise<Triage> {
  const l = await load(tx, t);
  if (t.kind === 'connection') {
    // A correction replaces what was said about this same trouble, so a mistake is not searched later.
    await tx
      .deleteFrom('triage_incidents')
      .where('connection_id', '=', t.id)
      .where('fingerprint', '=', fingerprint(l.facts))
      .where('recorded_at', '>', sql<Date>`now() - interval '1 hour'`)
      .execute();
  }
  const said = { cause: a.cause, note: a.note, rules_cause: l.suggestion.cause, ai_cause: l.ai?.cause ?? null, recorded_by: by.id, recorded_at: new Date() };
  await tx
    .insertInto('triage_incidents')
    .values({
      ...about(t),
      ...said,
      tenant_id: l.tenantId,
      partner: l.facts.partner,
      message_type: l.facts.type,
      http_status: l.facts.status,
      error_code: l.facts.code,
      error_words: l.facts.words,
      fingerprint: fingerprint(l.facts),
    })
    .onConflict((oc) => oc.column('dead_letter_id').doUpdateSet(said))
    .execute();
  await audit(tx, {
    actorId: by.id,
    tenantId: l.tenantId,
    action: 'triage.cause_recorded',
    targetType: t.kind,
    targetId: String(t.id),
    detail: { cause: a.cause, rulesCause: said.rules_cause, aiCause: said.ai_cause },
  });
  return visible({ ...l, feedback: await latestFeedback(tx, t) });
}

const BUDGET_LOCK = 4_206_910; // any constant; one budget decision at a time
/** Asking again this soon gives the answer already paid for. */
const FRESH_MS = 10 * 60_000;

/**
 * Set aside the most the call can cost, or say no. Counted before the call and corrected after it,
 * so simultaneous requests cannot pass the cap together and a crash leaves it counted.
 */
async function reserve(tx: Tx, by: SessionUser, t: Target, m: TriageModel, micros: number, limits: AiLimits): Promise<number | null> {
  await sql`select pg_advisory_xact_lock(${BUDGET_LOCK})`.execute(tx);
  const used = await tx
    .selectFrom('triage_ai_calls')
    .select([sql<number>`count(*)::int`.as('calls'), sql<number>`coalesce(sum(cost_micros), 0)::bigint`.as('micros')])
    .where('at', '>', sql<Date>`now() - interval '24 hours'`)
    .executeTakeFirstOrThrow();
  if (used.calls >= limits.dailyCalls || used.micros + micros > limits.dailyUsd * 1_000_000) return null;
  const row = await tx
    .insertInto('triage_ai_calls')
    .values({ ...about(t), requested_by: by.id, provider: m.provider, model: m.model, cost_micros: micros })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Rejects when the time is up, even if the model ignores its signal. */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DOMException('no answer in time', 'TimeoutError'));
      ctl.abort();
    }, ms);
  });
  try {
    return await Promise.race([fn(ctl.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the model about one failure. Whatever goes wrong, the answer still has the rules' suggestion
 * and `aiProblem` says why there is no summary. No database connection is held during the call.
 */
export async function askAi(
  db: Kysely<DB>,
  scope: Scope,
  by: SessionUser,
  t: Target,
  model: TriageModel | null,
  limits: AiLimits,
): Promise<Triage & { aiProblem: AiProblem | null }> {
  if (!model) throw new TriageError('ai_off', 409);
  const l = await withScope(db, scope, (tx) => load(tx, t));
  if (l.ai && Date.now() - Date.parse(l.ai.at) < FRESH_MS) return { ...visible(l), aiProblem: null };

  const prompt = buildPrompt(l.facts, l.suggestion, l.runbooks, l.incidents);
  const most = worstCaseMicros(model, prompt);
  const callId = await withScope(db, scope, async (tx) => {
    const id = await reserve(tx, by, t, model, most, limits);
    if (id !== null) {
      await audit(tx, { actorId: by.id, tenantId: l.tenantId, action: 'triage.ai_asked', targetType: t.kind, targetId: String(t.id), detail: { provider: model.provider, model: model.model } });
    }
    return id;
  });
  if (callId === null) return { ...visible(l), aiProblem: 'over_budget' };

  let outcome: TriageAiOutcome = 'ok';
  let answer: Answer | null = null;
  let cost = most;
  let tokens: { input_tokens: number | null; output_tokens: number | null } = { input_tokens: null, output_tokens: null };
  try {
    const r = await withTimeout(limits.timeoutMs, (signal) => model.ask(prompt, signal));
    tokens = { input_tokens: r.inputTokens, output_tokens: r.outputTokens };
    if (r.inputTokens !== null && r.outputTokens !== null) cost = costMicros(model, r.inputTokens, r.outputTokens);
    answer = checkAnswer(r.text, [...l.runbooks, ...l.incidents].map((x) => x.id));
    if (!answer) outcome = 'invalid_answer';
  } catch (err) {
    outcome = (err as Error).name === 'TimeoutError' ? 'timeout' : 'provider_error';
    if (err instanceof ModelError && !err.billed) cost = 0;
  }
  const ai = await withScope(db, scope, async (tx) => {
    await tx
      .updateTable('triage_ai_calls')
      .set({ outcome, answer: answer && JSON.stringify(answer), cost_micros: cost, ...tokens })
      .where('id', '=', callId)
      .execute();
    return answer && latestAi(tx, t);
  });
  return { ...visible(l), ai: ai ?? l.ai, aiProblem: outcome === 'ok' || outcome === 'pending' ? null : outcome };
}
