import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { Overview as OverviewData } from "../api/types";
import { ThroughputChart } from "../components/ThroughputChart";
import { Badge, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { ago, label, percent } from "../lib/format";

function Tile({ title, value, note, to }: { title: string; value: string | number; note?: string; to?: string }) {
  const body = (
    <>
      <p className="muted text-xs font-medium uppercase tracking-wide">{title}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {note && <p className="muted mt-0.5 text-xs">{note}</p>}
    </>
  );
  return to ? (
    <Link to={to} className="card block hover:ring-daloy-500">
      {body}
    </Link>
  ) : (
    <div className="card">{body}</div>
  );
}

export function Overview() {
  const { data, error, isLoading } = useQuery({
    queryKey: ["overview"],
    queryFn: () => api<OverviewData>("/overview"),
    refetchInterval: 15_000,
  });
  if (isLoading) return <Loading />;
  if (!data) return <ErrorNote error={error} />;

  const received = data.hours.reduce((s, h) => s + h.received, 0);
  const shipped = data.hours.reduce((s, h) => s + h.shipped, 0);
  const unhealthy = data.connections.filter((c) => c.lastErrorAt && (!c.lastSuccessAt || c.lastErrorAt > c.lastSuccessAt));

  return (
    <>
      <PageHeader title="Overview" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile title="Orders in (24 h)" value={received} />
        <Tile title="Shipped (24 h)" value={shipped} />
        <Tile
          title="Failure rate (24 h)"
          value={percent(data.failureRate)}
          note={`${data.messages24h.parked} parked of ${data.messages24h.consumed + data.messages24h.parked} · ${data.messages24h.retried} retries`}
        />
        <Tile title="Open dead letters" value={data.openDeadLetters} to="/dead-letters" />
        <Tile title="Open alerts" value={data.openAlerts} to="/alerts" />
      </div>

      <section className="card mt-4">
        <ThroughputChart hours={data.hours} />
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section>
          <h2 className="h2 mb-2">Connections {unhealthy.length > 0 && <Badge status={`${unhealthy.length} failing`} tone="bad" />}</h2>
          <TableWrap label="Connections">
            <table className="table">
              <thead>
                <tr>
                  <th>Connection</th>
                  <th>Health</th>
                  <th>Last success</th>
                </tr>
              </thead>
              <tbody>
                {data.connections.map((c) => {
                  const failing = unhealthy.includes(c);
                  return (
                    <tr key={c.id}>
                      <td>
                        <span className="font-medium">{c.name}</span>
                        <span className="muted block text-xs">
                          {label(c.system)}
                          {c.tenantName ? ` · ${c.tenantName}` : ""}
                        </span>
                      </td>
                      <td>
                        {failing ? <Badge status="failing" tone="bad" /> : c.lastSuccessAt ? <Badge status="healthy" tone="good" /> : <Badge status="no calls yet" />}
                        {failing && <span className="muted block max-w-xs truncate text-xs" title={c.lastError ?? ""}>{c.lastError}</span>}
                      </td>
                      <td className="whitespace-nowrap">{ago(c.lastSuccessAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableWrap>
        </section>

        <section className="flex flex-col gap-4">
          <div>
            <h2 className="h2 mb-2">Orders by status (7 days)</h2>
            <div className="card flex flex-wrap gap-2">
              {Object.entries(data.byStatus).length === 0 && <span className="muted text-sm">No orders yet.</span>}
              {Object.entries(data.byStatus).map(([status, n]) => (
                <Link key={status} to={`/orders?status=${status}`} className="flex items-center gap-1.5">
                  <Badge status={status} /> <span className="text-sm tabular-nums">{n}</span>
                </Link>
              ))}
            </div>
          </div>
          <div>
            <h2 className="h2 mb-2">Queues</h2>
            {data.queues ? (
              <TableWrap label="Queues">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Queue</th>
                      <th className="text-right">Waiting</th>
                      <th className="text-right">Consumers</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.queues.map((q) => (
                      <tr key={q.name}>
                        <td className="font-mono text-xs">{q.name}</td>
                        <td className="text-right tabular-nums">{q.messages}</td>
                        <td className="text-right tabular-nums">{q.consumers}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            ) : (
              <p className="card muted text-sm">Queue depths are unavailable (the broker did not answer).</p>
            )}
          </div>
        </section>
      </div>
    </>
  );
}
