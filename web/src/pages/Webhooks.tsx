import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, post, query } from "../api/client";
import type { WebhookAttempt, WebhookDelivery, WebhookSubscription } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, when } from "../lib/format";

const TONE = { delivered: "good", pending: "warn", failed: "bad" } as const;

function Attempts({ id }: { id: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ["webhook-delivery", id],
    queryFn: () => api<{ attempts: WebhookAttempt[]; url: string }>(`/webhook-deliveries/${id}`),
  });
  if (isLoading) return <Loading />;
  if (!data?.attempts.length) return <p className="text-sm text-slate-500">Not sent yet.</p>;
  return (
    <ul className="space-y-1 text-xs">
      {data.attempts.map((a, i) => (
        <li key={i} className="font-mono">
          {when(a.at)} · {a.statusCode ?? "no response"} · {a.durationMs} ms{a.error ? ` · ${a.error}` : ""}
          {a.responseExcerpt ? <span className="block truncate text-slate-500">{a.responseExcerpt}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function Deliveries({ sub }: { sub: WebhookSubscription }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const { data, error, isLoading } = useQuery({
    queryKey: ["webhook-deliveries", sub.id, status],
    queryFn: () => api<{ items: WebhookDelivery[] }>(`/webhooks/${sub.id}/deliveries${query({ status: status || undefined, limit: 100 })}`),
    refetchInterval: 10_000,
  });
  const resend = useMutation({
    mutationFn: (id: string) => post(`/webhook-deliveries/${id}/resend`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["webhook-deliveries", sub.id] });
      void qc.invalidateQueries({ queryKey: ["webhooks"] });
    },
  });
  return (
    <div className="mt-3">
      <div className="mb-2 flex items-center gap-2 text-sm">
        <label>
          Status{" "}
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Delivery status">
            <option value="">All</option>
            <option value="pending">Pending</option>
            <option value="delivered">Delivered</option>
            <option value="failed">Failed</option>
          </select>
        </label>
      </div>
      <ErrorNote error={error ?? resend.error} />
      {isLoading ? (
        <Loading />
      ) : !data?.items.length ? (
        <Empty>No deliveries.</Empty>
      ) : (
        <TableWrap label="Deliveries">
          <table className="table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Last response</th>
                <th>Next attempt</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((d) => (
                <tr key={d.id} className="align-top">
                  <td>
                    <button className="text-left text-daloy-700 hover:underline" aria-expanded={open === d.id} onClick={() => setOpen(open === d.id ? null : d.id)}>
                      {d.eventType}
                    </button>
                    {d.orderId && (
                      <Link to={`/orders/${d.orderId}`} className="block text-xs text-slate-500 hover:underline">
                        Order
                      </Link>
                    )}
                    {open === d.id && <Attempts id={d.id} />}
                  </td>
                  <td>
                    <Badge status={d.status} tone={TONE[d.status]} />
                  </td>
                  <td>{d.attempts}</td>
                  <td>{d.lastStatusCode ?? (d.lastError ? label(d.lastError) : "—")}</td>
                  <td className="whitespace-nowrap">{d.status === "pending" ? when(d.nextAttemptAt) : "—"}</td>
                  <td>
                    <button className="btn-ghost" disabled={!sub.enabled || resend.isPending} onClick={() => resend.mutate(d.id)}>
                      Resend
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </div>
  );
}

/** Brands' webhook subscriptions and every delivery to them (staff: all brands; a client: its own). */
export function Webhooks() {
  const { me } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const { data, error, isLoading } = useQuery({ queryKey: ["webhooks"], queryFn: () => api<{ items: WebhookSubscription[] }>("/webhooks"), refetchInterval: 15_000 });
  const enable = useMutation({ mutationFn: (id: string) => post(`/webhooks/${id}/enable`), onSuccess: () => void qc.invalidateQueries({ queryKey: ["webhooks"] }) });
  const engineer = can(me?.role, ENGINEERS);

  return (
    <>
      <PageHeader title="Webhooks" />
      <ErrorNote error={error ?? enable.error} />
      {isLoading ? (
        <Loading />
      ) : !data?.items.length ? (
        <Empty>No webhook subscriptions. Brands add them with POST /v1/webhooks.</Empty>
      ) : (
        <div className="space-y-4">
          {data.items.map((s) => (
            <section key={s.id} className="rounded-lg border border-slate-200 p-4 dark:border-slate-700">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm text-slate-500">{s.tenantName}</p>
                  <p className="break-all font-mono text-sm">{s.url}</p>
                  <p className="mt-1 text-xs text-slate-500">{s.events.join(", ")}</p>
                  {!s.enabled && <p className="mt-1 text-sm text-red-700 dark:text-red-400">Off: {s.disabledReason ?? "disabled"}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {s.enabled ? <Badge status="on" tone="good" /> : <Badge status="off" tone="bad" />}
                  <span className="text-xs text-slate-500">
                    24 h: {s.last24h.delivered} delivered · {s.last24h.pending} pending · {s.last24h.failed} failed
                  </span>
                  {!s.enabled && engineer && (
                    <button className="btn-ghost" disabled={enable.isPending} onClick={() => enable.mutate(s.id)}>
                      Enable
                    </button>
                  )}
                  <button className="btn-ghost" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                    {open === s.id ? "Hide deliveries" : "Deliveries"}
                  </button>
                </div>
              </div>
              {open === s.id && <Deliveries sub={s} />}
            </section>
          ))}
        </div>
      )}
    </>
  );
}
