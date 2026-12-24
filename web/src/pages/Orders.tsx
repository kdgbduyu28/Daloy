import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, query } from "../api/client";
import type { OrderStatus, OrderSummary, Tenant } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, money, when } from "../lib/format";

const STATUSES: OrderStatus[] = ["received", "on_hold", "processing", "partially_shipped", "shipped", "cancelling", "cancelled", "return_expected", "needs_attention"];
const CHANNELS = ["shopify", "palengke", "retailer", "api"];
/** Not shipped yet: the only ones that can still be late. */
const WAITING: OrderStatus[] = ["received", "on_hold", "processing", "needs_attention"];
const PAGE = 50;

export function Orders() {
  const { me } = useAuth();
  const client = me?.role === "client";
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const [before, setBefore] = useState<string[]>([]); // cursor stack for paging back
  const filters = { status: params.get("status"), tenant: params.get("tenant"), channel: params.get("channel"), q: params.get("q") };
  const cursor = before[before.length - 1];

  const tenants = useQuery({ queryKey: ["tenants"], queryFn: () => api<{ items: Tenant[] }>("/tenants"), enabled: !client });
  const orders = useQuery({
    queryKey: ["orders", filters, cursor],
    queryFn: () => api<{ items: OrderSummary[] }>(`/orders${query({ ...filters, limit: PAGE, before: cursor })}`),
    refetchInterval: cursor ? false : 15_000,
  });

  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
    setBefore([]);
  };
  const items = orders.data?.items ?? [];

  return (
    <>
      <PageHeader title={client ? "Your orders" : "Orders"} />
      <form
        className="mb-3 flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          set("q", search.trim());
        }}
      >
        <input className="input w-48" placeholder="Order number" aria-label="Search by order number" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="input" aria-label="Status" value={filters.status ?? ""} onChange={(e) => set("status", e.target.value)}>
          <option value="">All statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {label(s)}
            </option>
          ))}
        </select>
        <select className="input" aria-label="Channel" value={filters.channel ?? ""} onChange={(e) => set("channel", e.target.value)}>
          <option value="">All channels</option>
          {CHANNELS.map((c) => (
            <option key={c} value={c}>
              {label(c)}
            </option>
          ))}
        </select>
        {!client && (
          <select className="input" aria-label="Brand" value={filters.tenant ?? ""} onChange={(e) => set("tenant", e.target.value)}>
            <option value="">All brands</option>
            {tenants.data?.items.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        <button className="btn-ghost">Search</button>
      </form>

      <ErrorNote error={orders.error} />
      {orders.isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Orders">
          <table className="table">
            <thead>
              <tr>
                <th>Order</th>
                {!client && <th>Brand</th>}
                <th>Channel</th>
                <th>Status</th>
                <th className="text-right">Total</th>
                <th>Received</th>
                {!client && <th>Ship by</th>}
              </tr>
            </thead>
            <tbody>
              {items.map((o) => (
                <tr key={o.id} className="hover:bg-slate-50">
                  <td>
                    <Link to={`/orders/${o.id}`} className="font-medium text-daloy-700 hover:underline">
                      {o.channelOrderNumber ?? o.id.slice(0, 8)}
                    </Link>
                  </td>
                  {!client && <td>{o.tenantName}</td>}
                  <td>{label(o.channel)}</td>
                  <td>
                    <Badge status={o.status} />
                    {o.holdReason && <span className="muted block text-xs">{label(o.holdReason)}</span>}
                  </td>
                  <td className="text-right tabular-nums">{money(o.totalMinor)}</td>
                  <td className="whitespace-nowrap">{when(o.receivedAt)}</td>
                  {!client && (
                    <td className="whitespace-nowrap">
                      {when(o.shipBy)}
                      {WAITING.includes(o.status) && o.shipAlert && (
                        <span className="block">
                          <Badge status={o.shipAlert} tone={o.shipAlert === "late" ? "bad" : "warn"} />
                        </span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>No orders match.</Empty>}
        </TableWrap>
      )}
      <div className="mt-3 flex gap-2">
        <button className="btn-ghost" disabled={before.length === 0} onClick={() => setBefore((b) => b.slice(0, -1))}>
          Newer
        </button>
        <button className="btn-ghost" disabled={items.length < PAGE} onClick={() => setBefore((b) => [...b, items[items.length - 1]!.receivedAt])}>
          Older
        </button>
      </div>
    </>
  );
}
