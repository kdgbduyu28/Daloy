import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, post, query } from "../api/client";
import type { Alert } from "../api/types";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, when } from "../lib/format";

function target(a: Alert) {
  const d = a.detail as { orderId?: string; deadLetterId?: number };
  if (d.deadLetterId) return <Link to={`/dead-letters/${d.deadLetterId}`} className="text-daloy-700 hover:underline">Dead letter {d.deadLetterId}</Link>;
  if (d.orderId) return <Link to={`/orders/${d.orderId}`} className="text-daloy-700 hover:underline">Order</Link>;
  return null;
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
      <ErrorNote error={error ?? ack.error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap>
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Severity</th>
                <th>What</th>
                <th />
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
