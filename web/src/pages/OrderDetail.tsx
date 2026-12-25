import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, post } from "../api/client";
import type { OrderDetail as Order } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { STAFF, can } from "../auth/roles";
import { Badge, ErrorNote, Json, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, money, when } from "../lib/format";

export function OrderDetail() {
  const { id = "" } = useParams();
  const { me } = useAuth();
  const staff = can(me?.role, STAFF);
  const qc = useQueryClient();
  const [showMessages, setShowMessages] = useState(false);
  const { data: o, error, isLoading } = useQuery({
    queryKey: ["order", id],
    queryFn: () => api<Order>(`/orders/${id}`),
    refetchInterval: 10_000,
  });
  const action = useMutation({
    mutationFn: (kind: "cancel" | "resume") => post(`/orders/${id}/${kind}`, kind === "cancel" ? { reason: "Cancelled from the dashboard" } : undefined),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  if (isLoading) return <Loading />;
  if (!o) return <ErrorNote error={error} />;
  const resumable = o.run && (o.run.state === "held" || o.run.state === "failed");
  const cancellable = !["shipped", "cancelled", "cancelling"].includes(o.status);

  return (
    <>
      <p className="mb-2 text-sm">
        <Link to="/orders" className="text-daloy-700 hover:underline">
          ← Orders
        </Link>
      </p>
      <PageHeader title={`Order ${o.channelOrderNumber ?? o.channelOrderId}`}>
        <Badge status={o.status} />
        {staff && resumable && (
          <button className="btn-primary" disabled={action.isPending} onClick={() => action.mutate("resume")}>
            Resume
          </button>
        )}
        {staff && cancellable && (
          <button
            className="btn-danger"
            disabled={action.isPending}
            onClick={() => window.confirm("Cancel this order? Daloy will undo what the warehouse and carrier have done so far.") && action.mutate("cancel")}
          >
            Cancel order
          </button>
        )}
      </PageHeader>
      <ErrorNote error={action.error} />
      {action.isSuccess && <p role="status" className="mb-3 text-sm text-emerald-700">Requested. The timeline updates as it happens.</p>}

      <div className="grid gap-4 lg:grid-cols-3">
        <section className="card lg:col-span-1">
          <h2 className="h2 mb-2">Details</h2>
          <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="muted">Channel</dt>
            <dd>{label(o.channel)}</dd>
            <dt className="muted">Placed</dt>
            <dd>{when(o.placedAt)}</dd>
            <dt className="muted">Received</dt>
            <dd>{when(o.receivedAt)}</dd>
            <dt className="muted">Total</dt>
            <dd>{money(o.totalMinor)}</dd>
            {o.shippingFeeMinor !== undefined && (
              <>
                <dt className="muted">Shipping</dt>
                <dd>{money(o.shippingFeeMinor)}</dd>
              </>
            )}
            {!!o.otherFeesMinor && (
              <>
                <dt className="muted">Other fees</dt>
                <dd>{money(o.otherFeesMinor)}</dd>
              </>
            )}
            {!!o.discountMinor && (
              <>
                <dt className="muted">Discount</dt>
                <dd>−{money(o.discountMinor)}</dd>
              </>
            )}
            {o.paymentMethod && (
              <>
                <dt className="muted">Payment</dt>
                <dd>{o.paymentMethod === "cod" ? `Cash on delivery: ${money(o.codAmountMinor)}` : "Prepaid"}</dd>
              </>
            )}
            {o.holdReason && (
              <>
                <dt className="muted">Hold</dt>
                <dd>{label(o.holdReason)}</dd>
              </>
            )}
            {o.run && (
              <>
                <dt className="muted">Workflow</dt>
                <dd>
                  {label(o.run.state)}
                  {o.run.currentStep && <span className="muted"> · {o.run.currentStep}</span>}
                </dd>
              </>
            )}
            {o.shipTo && (
              <>
                <dt className="muted">Ship to</dt>
                <dd>
                  {o.shipTo.name}
                  <br />
                  {o.shipTo.line1}, {o.shipTo.city}, {o.shipTo.province} {o.shipTo.postalCode}
                </dd>
              </>
            )}
            {o.deliveryNotes && (
              <>
                <dt className="muted">Delivery notes</dt>
                <dd className="whitespace-pre-wrap break-words">{o.deliveryNotes}</dd>
              </>
            )}
          </dl>
          <h3 className="h2 mb-1 mt-4">Lines</h3>
          <ul className="text-sm">
            {o.lines.map((l, i) => (
              <li key={i} className="flex justify-between gap-2 border-b border-slate-100 py-1">
                <span>
                  {l.title ?? l.channelSku}
                  <span className="muted block font-mono text-xs">{l.channelSku}</span>
                </span>
                <span className="tabular-nums">× {l.qty}</span>
              </li>
            ))}
          </ul>
          {o.tracking.length > 0 && (
            <>
              <h3 className="h2 mb-1 mt-4">Tracking</h3>
              <ul className="text-sm">
                {o.tracking.map((t) => (
                  <li key={t.trackingNumber} className="py-1">
                    <span className="font-mono">{t.trackingNumber}</span> <Badge status={t.status} />
                    {t.events.length > 0 && <span className="muted block text-xs">Last update {when(t.events[t.events.length - 1]!.at)}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="lg:col-span-2">
          <h2 className="h2 mb-2">Timeline</h2>
          <ol className="card relative space-y-3" aria-label="Timeline">
            {o.timeline.map((t, i) => (
              <li key={i} className="flex gap-3 text-sm">
                <span className="muted w-36 shrink-0 text-xs tabular-nums">{when(t.at)}</span>
                <span>
                  <span className="font-medium">{label(t.kind)}</span> <span className="text-slate-700">{t.message}</span>
                </span>
              </li>
            ))}
            {o.timeline.length === 0 && <li className="muted text-sm">Nothing yet.</li>}
          </ol>

          {staff && o.steps.length > 0 && (
            <>
              <h2 className="h2 mb-2 mt-4">Workflow steps</h2>
              <TableWrap label="Workflow steps">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Step</th>
                      <th>Status</th>
                      <th>Attempt</th>
                      <th>Started</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {o.steps.map((s, i) => (
                      <tr key={i}>
                        <td className="font-mono text-xs">
                          {s.step}
                          {s.kind === "compensation" && <span className="muted"> (undo)</span>}
                        </td>
                        <td>
                          <Badge status={s.status} />
                        </td>
                        <td className="tabular-nums">{s.attempt}</td>
                        <td className="whitespace-nowrap">{when(s.startedAt)}</td>
                        <td className="max-w-xs text-xs text-red-700">{s.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            </>
          )}

          {staff && o.messages.length > 0 && (
            <>
              <button className="btn-ghost mt-4" aria-expanded={showMessages} onClick={() => setShowMessages((s) => !s)}>
                {showMessages ? "Hide" : "Show"} {o.messages.length} messages
              </button>
              {showMessages && (
                <div className="mt-2">
                  <TableWrap label="Messages">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>At</th>
                          <th>Type</th>
                          <th>Event</th>
                          <th>Queue</th>
                          <th>Attempt</th>
                        </tr>
                      </thead>
                      <tbody>
                        {o.messages.map((m, i) => (
                          <tr key={i}>
                            <td className="whitespace-nowrap text-xs">{when(m.at)}</td>
                            <td className="font-mono text-xs">{m.type}</td>
                            <td>
                              <Badge status={m.event} tone={m.event === "parked" ? "bad" : m.event === "retried" ? "warn" : "neutral"} />
                            </td>
                            <td className="font-mono text-xs">{m.queue}</td>
                            <td className="tabular-nums">{m.attempt}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableWrap>
                </div>
              )}
            </>
          )}
          {staff && o.customer && (
            <details className="mt-4">
              <summary className="cursor-pointer text-sm text-slate-600">Customer record</summary>
              <div className="mt-2">
                <Json value={o.customer} />
              </div>
            </details>
          )}
        </section>
      </div>
    </>
  );
}
