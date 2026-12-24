import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, del, post } from "../api/client";
import type { ApiKeyRow, Tenant } from "../api/types";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { when } from "../lib/format";

/** Brands' keys for the public /v1 API. A new key is shown once, then only its prefix. */
export function ApiKeys() {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => api<{ items: ApiKeyRow[] }>("/api-keys") });
  const tenants = useQuery({ queryKey: ["tenants"], queryFn: () => api<{ items: Tenant[] }>("/tenants") });
  const [tenantId, setTenantId] = useState("");
  const [name, setName] = useState("");
  const [shown, setShown] = useState<{ key: string; tenant: string } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["api-keys"] });
  const create = useMutation({
    mutationFn: () => post<{ id: string; prefix: string; key: string }>("/api-keys", { tenantId, name }),
    onSuccess: (r) => {
      setShown({ key: r.key, tenant: tenants.data?.items.find((t) => t.id === tenantId)?.name ?? "" });
      setName("");
      refresh();
    },
  });
  const revoke = useMutation({ mutationFn: (id: string) => del(`/api-keys/${id}`), onSuccess: refresh });

  return (
    <>
      <PageHeader title="API keys" />
      <p className="mb-4 text-sm text-slate-600 dark:text-slate-400">
        Keys let a brand call the public <code>/v1</code> API (reference at <code>/docs</code> on the API server). Daloy stores only a hash.
      </p>
      <ErrorNote error={keys.error ?? create.error ?? revoke.error} />

      <form
        className="mb-6 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (tenantId && name.trim()) create.mutate();
        }}
      >
        <label className="text-sm">
          Brand
          <select className="input mt-1 block" value={tenantId} onChange={(e) => setTenantId(e.target.value)} aria-label="Brand">
            <option value="">Choose…</option>
            {tenants.data?.items.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Name
          <input className="input mt-1 block" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. ERP integration" aria-label="Key name" maxLength={100} />
        </label>
        <button className="btn-primary" type="submit" disabled={!tenantId || !name.trim() || create.isPending}>
          New key
        </button>
      </form>

      {shown && (
        <div role="dialog" aria-label="New API key" className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-700 dark:bg-amber-950">
          <p className="font-medium">New key for {shown.tenant}. Copy it now: you will not see it again.</p>
          <code className="mt-2 block break-all rounded bg-white p-2 font-mono text-xs dark:bg-slate-900">{shown.key}</code>
          <div className="mt-2 flex gap-2">
            <button className="btn-ghost" onClick={() => void navigator.clipboard?.writeText(shown.key)}>
              Copy
            </button>
            <button className="btn-ghost" onClick={() => setShown(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      {keys.isLoading ? (
        <Loading />
      ) : !keys.data?.items.length ? (
        <Empty>No API keys yet.</Empty>
      ) : (
        <TableWrap label="API keys">
          <table className="table">
            <thead>
              <tr>
                <th>Brand</th>
                <th>Name</th>
                <th>Key</th>
                <th>Created</th>
                <th>Last used</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {keys.data.items.map((k) => (
                <tr key={k.id}>
                  <td>{k.tenantName}</td>
                  <td>{k.name}</td>
                  <td className="font-mono text-xs">{k.prefix}…</td>
                  <td className="whitespace-nowrap">{when(k.createdAt)}</td>
                  <td className="whitespace-nowrap">{when(k.lastUsedAt)}</td>
                  <td>{k.revokedAt ? <Badge status="revoked" tone="neutral" /> : <Badge status="active" tone="good" />}</td>
                  <td>
                    {!k.revokedAt && (
                      <button
                        className="btn-danger"
                        disabled={revoke.isPending}
                        onClick={() => window.confirm(`Revoke ${k.prefix}…? Calls with it will fail at once.`) && revoke.mutate(k.id)}
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </>
  );
}
