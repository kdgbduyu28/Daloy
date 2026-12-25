import { sql } from 'kysely';
import type { Tx } from '../db/client.js';
import type { Cause } from './causes.js';
import { fingerprint, isDistinct, type Facts } from './facts.js';
import { RUNBOOKS, type Runbook } from './runbooks.js';

export interface PastIncident {
  /** "incident:12": what an answer cites. */
  id: string;
  cause: Cause;
  note: string;
  status: number | null;
  code: string | null;
  type: string | null;
  recordedAt: string;
  /** The very same failure, not just a similar one. */
  same: boolean;
}

/** In nearly every error, so they find nothing. */
const COMMON = new Set(['http', 'error', 'message', 'code', 'status', 'body', 'or', 'and', 'not', 'is', 'has', 'be', 'the', 'must', 'unknown']);

/** The failure's words as an "any of these" search. Only words from redact.ts and known codes get here. */
export function searchTerms(f: Facts, cause?: Cause): string {
  const words = [cause, f.code, f.words].flatMap((s) => (s ?? '').split(/[^a-z]+/)).filter((w) => w.length > 1 && !COMMON.has(w));
  return [...new Set(words)].join(' or ');
}

const LIMIT = 3;

/** The cause's own runbook first, then others that mention the same things. */
export async function findRunbooks(tx: Tx, f: Facts, cause: Cause): Promise<Runbook[]> {
  // A dozen short files: searched as they are, so there is no copy in the database to keep in step.
  const docs = JSON.stringify(RUNBOOKS.map(({ id, title, body }) => ({ id, title, body })));
  const { rows } = await sql<{ id: string }>`
    with doc as (
      select id, setweight(to_tsvector('english', title), 'A') || to_tsvector('english', body) as words
      from jsonb_to_recordset(${docs}::jsonb) as d(id text, title text, body text)
    )
    select id from doc, websearch_to_tsquery('english', ${searchTerms(f, cause)}::text) as q
    where words @@ q order by ts_rank(words, q) desc, id limit ${LIMIT + 1}`.execute(tx);
  const own = RUNBOOKS.filter((r) => r.cause === cause);
  const others = rows.map((r) => RUNBOOKS.find((b) => b.id === r.id)!).filter((r) => r.cause !== cause && r.cause !== 'unknown');
  return [...own, ...others].slice(0, LIMIT);
}

/**
 * Confirmed causes of earlier failures like this one: the same failure first, then similar wording.
 * A brand's incidents are only ever offered for that same brand. Those of a shared partner's
 * connection belong to no brand and are offered to all. A dead letter counts once it is resolved.
 */
export async function findIncidents(tx: Tx, f: Facts, tenantId: string | null, self: { deadLetterId?: number }): Promise<PastIncident[]> {
  const print = isDistinct(f) ? fingerprint(f) : '';
  const { rows } = await sql<{
    id: number; cause: Cause; note: string; http_status: number | null; error_code: string | null; message_type: string | null; recorded_at: Date; same: boolean;
  }>`
    select i.id, i.cause, i.note, i.http_status, i.error_code, i.message_type, i.recorded_at, i.fingerprint = ${print}::text as same
    from triage_incidents i
    left join dead_letters d on d.id = i.dead_letter_id
    cross join websearch_to_tsquery('english', ${searchTerms(f)}::text) as q
    where (i.tenant_id is null or i.tenant_id = ${tenantId}::uuid)
      and i.partner is not distinct from ${f.partner}::text
      and (i.dead_letter_id is null or d.status <> 'open')
      and i.dead_letter_id is distinct from ${self.deadLetterId ?? null}::bigint
      and (i.fingerprint = ${print}::text or i.search @@ q)
    order by same desc, ts_rank(i.search, q) desc, i.id desc
    limit ${LIMIT}`.execute(tx);
  return rows.map((r) => ({
    id: `incident:${r.id}`,
    cause: r.cause,
    note: r.note,
    status: r.http_status,
    code: r.error_code,
    type: r.message_type,
    recordedAt: r.recorded_at.toISOString(),
    same: r.same,
  }));
}
