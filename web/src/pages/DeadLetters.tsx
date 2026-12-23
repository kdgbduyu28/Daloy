import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, post, query } from "../api/client";
import type { DeadLetterGroup, DeadLetterSummary } from "../api/types";
import { Badge, Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label, when } from "../lib/format";

const PARTNER_NAMES = { shopify: "Shopify", palengke: "Palengke", retailer: "Sari Retail", wms: "Warehouse", carrier: "Courier" } as const;
const groupName = (g: DeadLetterGroup) => (g.partner ? `${PARTNER_NAMES[g.partner]}${g.tenantName ? ` · ${g.tenantName}` : ""}` : "Daloy's own messages");

/** Open dead letters per partner, each with one button to send them all again. */
function Groups() {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["dead-letters", "groups"],
    queryFn: () => api<{ items: DeadLetterGroup[] }>("/dead-letters/groups"),
    refetchInterval: 15_000,
  });
  const replay = useMutation({
    mutationFn: (g: DeadLetterGroup) =>
      post<{ replayed: number; remaining: number }>("/dead-letters/replay-group", { partner: g.partner, tenantId: g.tenantId, upToId: g.newestId }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["dead-letters"] }),
  });
  const items = data?.items ?? [];
  if (items.length === 0 && !replay.data && !replay.error) return null;

  const ask = (g: DeadLetterGroup) => {
    const still = g.answering === false ? " Its latest call failed, so they may well fail again." : "";
    if (window.confirm(`Send ${g.replayable} ${groupName(g)} ${g.replayable === 1 ? "message" : "messages"} again, unchanged?${still}`)) replay.mutate(g);
  };

  return (
    <section className="mb-4" aria-label="By partner">
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((g) => (
          <li key={`${g.partner}|${g.tenantId}`} className="card flex flex-col gap-2">
            <div className="flex items-start justify-between gap-2">
              <p className="font-medium">{groupName(g)}</p>
              {g.answering === false ? <Badge status="still failing" tone="bad" /> : g.answering ? <Badge status="answering" tone="good" /> : null}
            </div>
            <p className="text-sm">{g.open} open</p>
            <p className="line-clamp-2 text-xs text-red-700">{label(g.lastError)}</p>
            <button className="btn-ghost mt-auto self-start" disabled={replay.isPending || g.replayable === 0} onClick={() => ask(g)}>
              {g.replayable === 0 ? "Nothing to replay" : `Replay all ${g.replayable}`}
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2">
        <ErrorNote error={replay.error} />
        {replay.data && (
          <p role="status" className="text-sm text-emerald-700">
            Sent {replay.data.replayed} again.{replay.data.remaining > 0 && ` ${replay.data.remaining} left: replay again for the next batch.`}
          </p>
        )}
      </div>
    </section>
  );
}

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
      {status === "open" && <Groups />}
      <ErrorNote error={error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Dead letters">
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
