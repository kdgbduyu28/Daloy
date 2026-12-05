import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, query } from "../api/client";
import type { DeadLetterSummary } from "../api/types";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { when } from "../lib/format";

export function DeadLetters() {
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "open";
  const { data, error, isLoading } = useQuery({
    queryKey: ["dead-letters", status],
    queryFn: () => api<{ items: DeadLetterSummary[] }>(`/dead-letters${query({ status: status === "all" ? undefined : status, limit: 100 })}`),
    refetchInterval: 15_000,
  });
  const items = data?.items ?? [];

  return (
    <>
      <PageHeader title="Dead letters">
        <select className="input" aria-label="Status" value={status} onChange={(e) => setParams({ status: e.target.value }, { replace: true })}>
          <option value="open">Open</option>
          <option value="replayed">Replayed</option>
          <option value="discarded">Discarded</option>
          <option value="all">All</option>
        </select>
      </PageHeader>
      <p className="muted mb-3 text-sm">Messages that failed every retry, or failed in a way retrying cannot fix. Open one to replay or discard it.</p>
      <ErrorNote error={error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap>
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Parked</th>
                <th>Message</th>
                <th>Error</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id} className="hover:bg-slate-50">
                  <td>
                    <Link to={`/dead-letters/${d.id}`} className="font-medium text-daloy-700 hover:underline">
                      {d.id}
                    </Link>
                  </td>
                  <td className="whitespace-nowrap">{when(d.parkedAt)}</td>
                  <td>
                    <span className="font-mono text-xs">{d.type ?? "unparseable"}</span>
                    <span className="muted block font-mono text-xs">{d.queue}</span>
                  </td>
                  <td className="max-w-md text-xs text-red-700">{d.error}</td>
                  <td>
                    <Badge status={d.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>{status === "open" ? "Nothing parked. Every message went through." : "None."}</Empty>}
        </TableWrap>
      )}
    </>
  );
}
