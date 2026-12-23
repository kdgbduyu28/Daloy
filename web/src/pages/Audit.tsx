import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, query } from "../api/client";
import type { AuditRow } from "../api/types";
import { Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { when } from "../lib/format";

const PAGE = 50;

export function Audit() {
  const [before, setBefore] = useState<number[]>([]);
  const cursor = before[before.length - 1];
  const { data, error, isLoading } = useQuery({
    queryKey: ["audit", cursor],
    queryFn: () => api<{ items: AuditRow[] }>(`/audit${query({ limit: PAGE, before: cursor })}`),
  });
  const items = data?.items ?? [];
  return (
    <>
      <PageHeader title="Audit log" />
      <p className="muted mb-3 text-sm">Every sign-in, replay, discard, credential change, mapping edit and chaos setting, with who did it.</p>
      <ErrorNote error={error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Audit log">
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Action</th>
                <th>Target</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td className="whitespace-nowrap">{when(a.at)}</td>
                  <td>{a.actor ?? "system"}</td>
                  <td className="font-mono text-xs">{a.action}</td>
                  <td className="font-mono text-xs">
                    {a.targetType}
                    {a.targetId ? `:${a.targetId}` : ""}
                  </td>
                  <td className="max-w-sm break-all font-mono text-xs text-slate-600">
                    {a.detail && Object.keys(a.detail).length > 0 ? JSON.stringify(a.detail) : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>Nothing yet.</Empty>}
        </TableWrap>
      )}
      <div className="mt-3 flex gap-2">
        <button className="btn-ghost" disabled={before.length === 0} onClick={() => setBefore((b) => b.slice(0, -1))}>
          Newer
        </button>
        <button className="btn-ghost" disabled={items.length < PAGE} onClick={() => setBefore((b) => [...b, items[items.length - 1]!.id])}>
          Older
        </button>
      </div>
    </>
  );
}
