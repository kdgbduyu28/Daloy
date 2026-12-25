import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, post, put } from "../api/client";
import type { ConnectionRow } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { FieldMappingEditor } from "../components/FieldMappingEditor";
import { TriagePanel } from "../components/TriagePanel";
import { Badge, ErrorNote, Json, Loading, PageHeader } from "../components/ui";
import { ago, label } from "../lib/format";

/** Write-only: fields start empty, blank ones are left alone, and nothing is ever read back. */
function CredentialsForm({ c, onDone }: { c: ConnectionRow; onDone: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (secrets: Record<string, string>) => put<{ updated: string[] }>(`/connections/${c.id}/secrets`, { secrets }),
    onSuccess: () => {
      setValues({});
      onDone();
    },
  });
  const filled = Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim()));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(filled);
  };
  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3">
      <p className="muted text-xs">Stored encrypted. Current values are never shown; leave a field blank to keep it.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {c.secretFields.map((f) => (
          <label key={f} className="flex flex-col gap-1 text-sm">
            {f}
            <input
              className="input font-mono"
              type="password"
              autoComplete="off"
              placeholder="unchanged"
              value={values[f] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))}
            />
          </label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <button className="btn-primary" disabled={save.isPending || Object.keys(filled).length === 0}>
          Save credentials
        </button>
        {save.isSuccess && <span role="status" className="text-sm text-emerald-700">Saved {save.data.updated.join(", ")}.</span>}
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}

function XsltEditor({ c }: { c: ConnectionRow }) {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["xslt", c.id], queryFn: () => api<{ xslt: string; isDefault: boolean }>(`/connections/${c.id}/xslt`) });
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (xslt: string | null) => put<{ isDefault: boolean; preview: unknown }>(`/connections/${c.id}/xslt`, { xslt }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["xslt", c.id] });
    },
  });
  if (!data) return <ErrorNote error={error} />;
  const text = draft ?? data.xslt;
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3">
      <p className="text-sm">
        Purchase-order mapping (XSLT) {data.isDefault ? <Badge status="default" /> : <Badge status="customised" tone="info" />}
      </p>
      <p className="muted text-xs">Checked against a sample purchase order before it is saved, so a broken stylesheet cannot reach live orders.</p>
      <textarea
        aria-label="XSLT stylesheet"
        className="input font-mono text-xs"
        rows={14}
        spellCheck={false}
        value={text}
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <button className="btn-primary" disabled={save.isPending || draft === null} onClick={() => save.mutate(text)}>
          Validate and save
        </button>
        {!data.isDefault && (
          <button className="btn-ghost" disabled={save.isPending} onClick={() => save.mutate(null)}>
            Reset to default
          </button>
        )}
      </div>
      <ErrorNote error={save.error} />
      {save.data?.preview != null && (
        <details open>
          <summary className="cursor-pointer text-sm text-emerald-700">Saved. Sample purchase order maps to:</summary>
          <Json value={save.data.preview} />
        </details>
      )}
    </div>
  );
}

function ConnectionCard({ c, engineer }: { c: ConnectionRow; engineer: boolean }) {
  const qc = useQueryClient();
  const [panel, setPanel] = useState<"none" | "credentials" | "xslt" | "fields">("none");
  const [why, setWhy] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["connections"] });
  const test = useMutation({
    mutationFn: () => post<{ ok: boolean | null; message: string }>(`/connections/${c.id}/test`),
    onSettled: refresh,
  });
  const failing = !!c.last_error_at && (!c.last_success_at || c.last_error_at > c.last_success_at);

  return (
    <li className="card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{c.name}</p>
          <p className="muted text-xs">
            {label(c.system)}
            {c.tenant_name ? ` · ${c.tenant_name}` : " · shared"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!c.enabled && <Badge status="disabled" />}
          {failing ? <Badge status="failing" tone="bad" /> : c.last_success_at ? <Badge status="healthy" tone="good" /> : <Badge status="no calls yet" />}
        </div>
      </div>
      <p className="mt-2 text-sm">
        Last success {ago(c.last_success_at)}
        {c.last_error_at && (
          <span className="block text-xs text-red-700">
            {ago(c.last_error_at)}: {c.last_error}
          </span>
        )}
      </p>
      {failing && (
        <div className="mt-3 flex flex-col items-start gap-3">
          <button className="btn-ghost" aria-expanded={why} onClick={() => setWhy((w) => !w)}>
            Why is it failing?
          </button>
          {why && <TriagePanel kind="connections" id={c.id} />}
        </div>
      )}
      {engineer && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn-ghost" disabled={test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? "Testing…" : "Test connection"}
          </button>
          <button className="btn-ghost" aria-expanded={panel === "credentials"} onClick={() => setPanel((p) => (p === "credentials" ? "none" : "credentials"))}>
            Update credentials
          </button>
          {c.system === "retailer" && (
            <button className="btn-ghost" aria-expanded={panel === "xslt"} onClick={() => setPanel((p) => (p === "xslt" ? "none" : "xslt"))}>
              Edit mapping
            </button>
          )}
          {(c.system === "shopify" || c.system === "palengke") && (
            <button className="btn-ghost" aria-expanded={panel === "fields"} onClick={() => setPanel((p) => (p === "fields" ? "none" : "fields"))}>
              Edit field mapping
            </button>
          )}
          {test.data && (
            <span className={`text-sm ${test.data.ok ? "text-emerald-700" : test.data.ok === false ? "text-red-700" : "text-slate-600"}`}>{test.data.message}</span>
          )}
        </div>
      )}
      <ErrorNote error={test.error} />
      {panel === "credentials" && <CredentialsForm c={c} onDone={refresh} />}
      {panel === "xslt" && <XsltEditor c={c} />}
      {panel === "fields" && <FieldMappingEditor connectionId={c.id} />}
    </li>
  );
}

export function Connections() {
  const { me } = useAuth();
  const engineer = can(me?.role, ENGINEERS);
  const { data, error, isLoading } = useQuery({ queryKey: ["connections"], queryFn: () => api<{ items: ConnectionRow[] }>("/connections"), refetchInterval: 30_000 });
  return (
    <>
      <PageHeader title="Connections" />
      <ErrorNote error={error} />
      {isLoading ? (
        <Loading />
      ) : (
        <ul className="grid gap-3 lg:grid-cols-2">
          {data?.items.map((c) => <ConnectionCard key={c.id} c={c} engineer={engineer} />)}
        </ul>
      )}
    </>
  );
}
