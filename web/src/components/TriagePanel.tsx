import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, post } from "../api/client";
import type { Triage, TriageCause } from "../api/types";
import { when } from "../lib/format";
import { Badge, ErrorNote, Loading } from "./ui";

const CAUSES: Record<TriageCause, string> = {
  auth_expired: "Credentials refused",
  rate_limited: "Too many requests",
  partner_down: "Partner down or slow",
  bad_mapping: "SKU or field mapping",
  bad_address: "Delivery address",
  duplicate: "Already done",
  order_state: "Order cancelled or moved on",
  bad_message: "Unusable message",
  setup_missing: "Something not set up",
  daloy_bug: "Fault in Daloy",
  unknown: "Not recognised",
};
const REAL_CAUSES = (Object.keys(CAUSES) as TriageCause[]).filter((c) => c !== "unknown");

const AI_PROBLEMS = {
  over_budget: "Today's limit for AI summaries is used up.",
  timeout: "The AI did not answer in time.",
  provider_error: "The AI service did not work.",
  invalid_answer: "The AI's answer did not pass Daloy's checks, so it is not shown.",
};

/** What a citation points at, by the title staff see. */
function citation(t: Triage, id: string): string {
  const runbook = t.runbooks.find((r) => r.id === id);
  return runbook ? `Runbook “${runbook.title}”` : `Past incident ${id.replace("incident:", "")}`;
}

function CauseForm({ t, saving, onSave }: { t: Triage; saving: boolean; onSave: (cause: TriageCause, note: string) => void }) {
  const [open, setOpen] = useState(false);
  const [cause, setCause] = useState<TriageCause | "">("");
  const [note, setNote] = useState("");
  const suggested = t.suggestion.cause;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (cause) onSave(cause, note.trim());
    setOpen(false);
  };
  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {!t.feedback && suggested !== "unknown" && (
          <button className="btn-ghost" disabled={saving} onClick={() => onSave(suggested, "")}>
            The rules are right
          </button>
        )}
        <button className="btn-ghost" disabled={saving} onClick={() => setOpen(true)}>
          {t.feedback ? "Change the cause" : "Record the real cause"}
        </button>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Real cause
        <select className="input" required value={cause} onChange={(e) => setCause(e.target.value as TriageCause)}>
          <option value="">Choose…</option>
          {REAL_CAUSES.map((c) => (
            <option key={c} value={c}>
              {CAUSES[c]}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm">
        What fixed it? (optional; no customer details or passwords)
        <textarea className="input" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="flex gap-2">
        <button className="btn-primary" disabled={saving || !cause}>
          Save cause
        </button>
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
    </form>
  );
}

/**
 * The likely cause of a failure and what to do about it. It only suggests: replaying, discarding
 * and fixing stay with the buttons staff already have.
 */
export function TriagePanel({ kind, id }: { kind: "dead-letters" | "connections"; id: string | number }) {
  const qc = useQueryClient();
  const headingId = useId();
  const path = `/triage/${kind}/${id}`;
  const key = ["triage", kind, String(id)];
  const { data: t, error } = useQuery({ queryKey: key, queryFn: () => api<Triage>(path) });
  const keep = (r: Triage) => qc.setQueryData(key, r);
  const ask = useMutation({ mutationFn: () => post<Triage>(`${path}/ai`), onSuccess: keep });
  const record = useMutation({ mutationFn: (b: { cause: TriageCause; note: string }) => post<Triage>(`${path}/cause`, b), onSuccess: keep });

  return (
    <section className="card flex flex-col gap-3 text-sm" aria-labelledby={headingId}>
      <h2 id={headingId} className="h2">
        Likely cause
      </h2>
      {!t ? (
        error ? <ErrorNote error={error} /> : <Loading />
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <p className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{CAUSES[t.suggestion.cause]}</span>
              <Badge status="from rules" />
              <Badge status={`${t.suggestion.confidence} confidence`} tone={t.suggestion.confidence === "high" ? "info" : "neutral"} />
            </p>
            <p>{t.suggestion.summary}</p>
            {t.suggestion.evidence.length > 0 && (
              <>
                <h3 className="font-medium">Evidence</h3>
                <ul className="list-disc pl-5">
                  {t.suggestion.evidence.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </>
            )}
            <h3 className="font-medium">Suggested next steps</h3>
            <ol className="list-decimal pl-5">
              {t.suggestion.steps.map((s) => (
                <li key={s.text}>
                  {s.text}{" "}
                  {s.to && (
                    <Link to={s.to} className="text-daloy-700 underline">
                      Open {s.to.slice(1).replace("-", " ")}
                    </Link>
                  )}
                </li>
              ))}
            </ol>
          </div>

          {t.ai && (
            <div className="flex flex-col gap-2 border-t border-slate-100 pt-3">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{CAUSES[t.ai.cause]}</span>
                <Badge status="written by AI" tone="warn" />
              </p>
              <p>{t.ai.explanation}</p>
              <ol className="list-decimal pl-5">
                {t.ai.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
              <p className="muted text-xs">
                Based on {t.ai.citations.map((c) => citation(t, c)).join(", ")}. {t.ai.model}, {when(t.ai.at)}. It can be wrong: check before acting.
              </p>
            </div>
          )}
          {t.aiAvailable && !t.ai && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
              <button className="btn-ghost" disabled={ask.isPending} onClick={() => ask.mutate()}>
                {ask.isPending ? "Asking…" : "Ask AI for a summary"}
              </button>
              <span className="muted text-xs">Sends a redacted outline of the failure and our runbooks. No customer details.</span>
            </div>
          )}
          {ask.data?.aiProblem && (
            <p role="status" className="text-amber-800">
              {AI_PROBLEMS[ask.data.aiProblem]} The suggestion from the rules still stands.
            </p>
          )}
          <ErrorNote error={ask.error} />

          {t.incidents.length > 0 && (
            <div className="border-t border-slate-100 pt-3">
              <h3 className="font-medium">Similar failures before</h3>
              <ul className="list-disc pl-5">
                {t.incidents.map((i) => (
                  <li key={i.id}>
                    {CAUSES[i.cause]}
                    {i.same ? " (the same failure)" : ""}, {when(i.recordedAt)}
                    {i.note && <span className="block text-slate-600">{i.note}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-col gap-1 border-t border-slate-100 pt-3">
            {t.runbooks.map((r) => (
              <details key={r.id}>
                <summary className="cursor-pointer">Runbook: {r.title}</summary>
                <p className="mt-1 whitespace-pre-line text-slate-600">{r.body}</p>
              </details>
            ))}
          </div>

          <div className="flex flex-col gap-2 border-t border-slate-100 pt-3">
            {t.feedback && (
              <p role="status">
                Real cause recorded: <span className="font-medium">{CAUSES[t.feedback.cause]}</span>. The rules were {t.feedback.rulesRight ? "right" : "wrong"}
                {t.feedback.aiRight === null ? "" : `, the AI was ${t.feedback.aiRight ? "right" : "wrong"}`}.
              </p>
            )}
            <CauseForm t={t} saving={record.isPending} onSave={(cause, note) => record.mutate({ cause, note })} />
            <ErrorNote error={record.error} />
          </div>
        </>
      )}
    </section>
  );
}
