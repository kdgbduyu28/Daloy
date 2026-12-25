import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, post } from "../api/client";
import type { DeadLetter } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { TriagePanel } from "../components/TriagePanel";
import { Badge, ErrorNote, Json, Loading, PageHeader } from "../components/ui";
import { when } from "../lib/format";

type Mode = "view" | "edit" | "discard";

export function DeadLetterDetail() {
  const { id = "" } = useParams();
  const { me } = useAuth();
  // Support replays as is; only engineers and admins may change what gets replayed (the API checks too).
  const canEdit = can(me?.role, ENGINEERS);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState("");
  const [reason, setReason] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);

  const { data: d, error, isLoading } = useQuery({ queryKey: ["dead-letter", id], queryFn: () => api<DeadLetter>(`/dead-letters/${id}`) });
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["dead-letters"] });
    navigate("/dead-letters");
  };
  const replay = useMutation({
    mutationFn: (payload?: unknown) => post<{ messageId: string }>(`/dead-letters/${id}/replay`, payload === undefined ? {} : { payload }),
    onSuccess: done,
  });
  const discard = useMutation({ mutationFn: () => post(`/dead-letters/${id}/discard`, { reason: reason.trim() }), onSuccess: done });

  if (isLoading) return <Loading />;
  if (!d) return <ErrorNote error={error} />;
  const open = d.status === "open";
  const busy = replay.isPending || discard.isPending;

  const startEdit = () => {
    setDraft(JSON.stringify(d.envelope?.payload ?? null, null, 2));
    setParseError(null);
    setMode("edit");
  };
  const replayEdited = () => {
    let payload: unknown;
    try {
      payload = JSON.parse(draft);
    } catch (e) {
      setParseError(`Not valid JSON: ${(e as Error).message}`);
      return;
    }
    replay.mutate(payload);
  };

  return (
    <>
      <p className="mb-2 text-sm">
        <Link to="/dead-letters" className="text-daloy-700 hover:underline">
          ← Dead letters
        </Link>
      </p>
      <PageHeader title={`Dead letter ${d.id}`}>
        <Badge status={d.status} />
      </PageHeader>

      <div className="grid gap-4 lg:grid-cols-3">
        <section className="card flex flex-col gap-3 lg:col-span-1">
          <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="muted">Parked</dt>
            <dd>{when(d.parkedAt)}</dd>
            <dt className="muted">Type</dt>
            <dd className="font-mono text-xs">{d.type ?? "unparseable"}</dd>
            <dt className="muted">Queue</dt>
            <dd className="break-all font-mono text-xs">{d.queue}</dd>
            <dt className="muted">Attempt</dt>
            <dd>{d.attempt ?? "—"}</dd>
            {d.correlationId && (
              <>
                <dt className="muted">Order</dt>
                <dd>
                  <Link to={`/orders/${d.correlationId}`} className="text-daloy-700 hover:underline">
                    Open order
                  </Link>
                </dd>
              </>
            )}
            {d.resolvedAt && (
              <>
                <dt className="muted">Resolved</dt>
                <dd>{when(d.resolvedAt)}</dd>
              </>
            )}
          </dl>
          <p className="rounded-md bg-red-50 p-2 text-sm text-red-800 ring-1 ring-red-200">{d.error}</p>

          {open && mode === "view" && (
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" disabled={busy || !d.envelope} onClick={() => replay.mutate(undefined)}>
                Replay
              </button>
              {canEdit && d.envelope && (
                <button className="btn-ghost" disabled={busy} onClick={startEdit}>
                  Edit payload
                </button>
              )}
              <button className="btn-danger" disabled={busy} onClick={() => setMode("discard")}>
                Discard
              </button>
            </div>
          )}

          {open && mode === "discard" && (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                discard.mutate();
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                Why discard it? (kept in the audit log)
                <textarea className="input" rows={3} required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <div className="flex gap-2">
                <button className="btn-danger" disabled={busy || !reason.trim()}>
                  Discard
                </button>
                <button type="button" className="btn-ghost" onClick={() => setMode("view")}>
                  Back
                </button>
              </div>
            </form>
          )}
          <ErrorNote error={replay.error ?? discard.error} />
          {d.resolution && <Json value={d.resolution} />}
        </section>

        <section className="flex flex-col gap-4 lg:col-span-2">
          <TriagePanel kind="dead-letters" id={d.id} />
          {mode === "edit" ? (
            <div className="card flex flex-col gap-2">
              <label htmlFor="payload" className="h2">
                Payload to replay (a new message id is assigned; the original stays in the record)
              </label>
              <textarea id="payload" className="input font-mono text-xs" rows={16} spellCheck={false} value={draft} onChange={(e) => setDraft(e.target.value)} />
              {parseError && <p role="alert" className="text-sm text-red-700">{parseError}</p>}
              <div className="flex gap-2">
                <button className="btn-primary" disabled={busy} onClick={replayEdited}>
                  Replay edited
                </button>
                <button className="btn-ghost" onClick={() => setMode("view")}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div>
              <h2 className="h2 mb-2">Message</h2>
              <Json value={d.envelope ?? d.rawBody ?? "(empty)"} />
            </div>
          )}
          {d.failures.length > 0 && (
            <div>
              <h2 className="h2 mb-2">Attempts</h2>
              <ol className="card space-y-2 text-sm">
                {d.failures.map((f, i) => (
                  <li key={i}>
                    <span className="muted text-xs">
                      {when(f.at)} · attempt {f.attempt}
                      {f.permanent ? " · permanent" : ""}
                    </span>
                    <span className="block text-red-700">{f.error}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
