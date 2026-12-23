import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, post, put, query } from "../api/client";
import type { Alert, Tenant } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, when } from "../lib/format";

function target(a: Alert) {
  const d = a.detail as { orderId?: string; deadLetterId?: number; partner?: string };
  if (d.deadLetterId) return <Link to={`/dead-letters/${d.deadLetterId}`} className="text-daloy-700 hover:underline">Dead letter {d.deadLetterId}</Link>;
  if (d.orderId) return <Link to={`/orders/${d.orderId}`} className="text-daloy-700 hover:underline">Order</Link>;
  if (d.partner) return <Link to="/connections" className="text-daloy-700 hover:underline">Connections</Link>;
  return null;
}

function ShipWithin({ t, editable }: { t: Tenant; editable: boolean }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (hours: number) => put(`/tenants/${t.id}/ship-within`, { hours }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["tenants"] });
      setDraft(null);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(Number(draft));
  };
  return (
    <li>
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex items-center gap-2">
          <span className="w-32">{t.name}</span>
          <input
            className="input w-20 text-right tabular-nums"
            type="number"
            min={1}
            max={720}
            required
            disabled={!editable}
            value={draft ?? t.shipWithinHours ?? ""}
            onChange={(e) => setDraft(e.target.value)}
          />
          hours
        </label>
        {draft !== null && draft !== String(t.shipWithinHours) && (
          <button className="btn-primary" disabled={save.isPending}>
            Save
          </button>
        )}
      </form>
      <ErrorNote error={save.error} />
    </li>
  );
}

/** How long each brand's orders have before they count as late. */
function ShipTimes() {
  const { me } = useAuth();
  const { data } = useQuery({ queryKey: ["tenants"], queryFn: () => api<{ items: Tenant[] }>("/tenants") });
  if (!data?.items.length) return null;
  return (
    <details className="card mb-4">
      <summary className="cursor-pointer font-medium">Ship-by times</summary>
      <p className="muted my-2 text-sm">
        How long an order has from arriving to shipping. Daloy warns when a quarter of the time is left, and again when it runs out. A change applies to new
        orders.
      </p>
      <ul className="flex flex-col gap-2">
        {data.items.map((t) => (
          <ShipWithin key={t.id} t={t} editable={can(me?.role, ENGINEERS)} />
        ))}
      </ul>
    </details>
  );
}

export function Alerts() {
  const qc = useQueryClient();
  const [openOnly, setOpenOnly] = useState(true);
  const { data, error, isLoading } = useQuery({
    queryKey: ["alerts", openOnly],
    queryFn: () => api<{ items: Alert[] }>(`/alerts${query({ open: openOnly ? "true" : undefined, limit: 100 })}`),
    refetchInterval: 15_000,
  });
  const ack = useMutation({ mutationFn: (id: number) => post(`/alerts/${id}/ack`), onSuccess: () => void qc.invalidateQueries({ queryKey: ["alerts"] }) });
  const items = data?.items ?? [];
  return (
    <>
      <PageHeader title="Alerts">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} /> Open only
        </label>
      </PageHeader>
      <ShipTimes />
      <ErrorNote error={error ?? ack.error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Alerts">
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Severity</th>
                <th>What</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td className="whitespace-nowrap">{when(a.created_at)}</td>
                  <td>
                    <Badge status={a.severity} />
                  </td>
                  <td>
                    <span className="font-medium">{label(a.kind)}</span>
                    <span className="block text-slate-700">{a.message}</span>
                    {target(a)}
                  </td>
                  <td className="text-right">
                    {a.acknowledged_at ? (
                      <span className="muted text-xs">Acknowledged {when(a.acknowledged_at)}</span>
                    ) : (
                      <button className="btn-ghost" disabled={ack.isPending} onClick={() => ack.mutate(a.id)}>
                        Acknowledge
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>No alerts.</Empty>}
        </TableWrap>
      )}
    </>
  );
}
