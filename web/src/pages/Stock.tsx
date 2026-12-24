import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, post, query } from "../api/client";
import type { StockRow, Tenant } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { when } from "../lib/format";

export function Stock() {
  const { me } = useAuth();
  const client = me?.role === "client";
  const engineer = can(me?.role, ENGINEERS);
  const [tenant, setTenant] = useState("");
  const tenants = useQuery({ queryKey: ["tenants"], queryFn: () => api<{ items: Tenant[] }>("/tenants"), enabled: !client });
  const stock = useQuery({
    queryKey: ["stock", tenant],
    queryFn: () => api<{ items: StockRow[] }>(`/inventory${query({ tenant })}`),
    refetchInterval: 30_000,
  });
  const sync = useMutation({ mutationFn: () => post<{ pushed: number }>("/inventory/sync", tenant ? { tenantId: tenant } : {}) });
  const names = new Map(tenants.data?.items.map((t) => [t.id, t.name]));
  const items = stock.data?.items ?? [];

  return (
    <>
      <PageHeader title={client ? "Your stock at Pantalan" : "Stock"}>
        {!client && (
          <select className="input" aria-label="Brand" value={tenant} onChange={(e) => setTenant(e.target.value)}>
            <option value="">All brands</option>
            {tenants.data?.items.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        {engineer && (
          <button className="btn-ghost" disabled={sync.isPending} onClick={() => sync.mutate()}>
            Push stock to channels now
          </button>
        )}
      </PageHeader>
      <p className="muted mb-3 text-sm">Available is what the sales channels are told: on hand, less reserved for open orders, less the safety buffer.</p>
      {sync.isSuccess && <p role="status" className="mb-2 text-sm text-emerald-700">Stock sync queued.</p>}
      <ErrorNote error={stock.error ?? sync.error} />
      {stock.isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Stock">
          <table className="table">
            <thead>
              <tr>
                {!client && <th>Brand</th>}
                <th>Warehouse SKU</th>
                <th className="text-right">On hand</th>
                <th className="text-right">Reserved</th>
                <th className="text-right">Buffer</th>
                <th className="text-right">Available</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={`${s.tenantId}|${s.warehouseSku}`}>
                  {!client && <td>{names.get(s.tenantId) ?? s.tenantId.slice(0, 8)}</td>}
                  <td className="font-mono text-xs">{s.warehouseSku}</td>
                  <td className="text-right tabular-nums">{s.onHand}</td>
                  <td className="text-right tabular-nums">{s.reserved}</td>
                  <td className="text-right tabular-nums">{s.safetyBuffer}</td>
                  <td className={`text-right font-medium tabular-nums ${s.available === 0 ? "text-red-700" : ""}`}>{s.available}</td>
                  <td className="whitespace-nowrap">{when(s.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>No stock records yet.</Empty>}
        </TableWrap>
      )}
    </>
  );
}
