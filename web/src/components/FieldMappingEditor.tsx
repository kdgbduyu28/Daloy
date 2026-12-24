import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, post, put } from "../api/client";
import type { FieldMapping, FieldRules, MappedOrder } from "../api/types";
import { Badge, ErrorNote, Loading, TableWrap } from "./ui";

const SEPARATOR_NAMES: Record<string, string> = { " ": "a space", ", ": "a comma", " - ": "a dash" };

/** The value a target ends up with in the sample order. */
function valueOf(o: MappedOrder, key: string): string {
  const [group, field] = key.split(".") as [string, string];
  const v = group === "line" ? o.lines[0]?.title : (o as unknown as Record<string, Record<string, string> | undefined>)[group]?.[field];
  return v || "—";
}

/** Pick which of the shop's fields fill each order field. No paths, no code. */
export function FieldMappingEditor({ connectionId }: { connectionId: string }) {
  const qc = useQueryClient();
  const path = `/connections/${connectionId}/fields`;
  const { data, error } = useQuery({ queryKey: ["fields", connectionId], queryFn: () => api<FieldMapping>(path) });
  const [draft, setDraft] = useState<FieldRules | null>(null);
  const rules = draft ?? data?.rules ?? {};
  const preview = useQuery({
    queryKey: ["fields-preview", connectionId, draft],
    queryFn: () => post<{ preview: MappedOrder }>(`${path}/preview`, { rules: draft }),
    enabled: draft !== null,
    placeholderData: (prev) => prev,
  });
  const save = useMutation({
    mutationFn: (r: FieldRules) => put<{ rules: FieldRules }>(path, { rules: r }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["fields", connectionId] });
      setDraft(null);
    },
  });
  if (!data) return error ? <ErrorNote error={error} /> : <Loading />;
  const sample = (draft && preview.data?.preview) || data.preview;

  const setSources = (target: string, from: string[]) => {
    const next = { ...rules };
    if (from.length) next[target] = { from, separator: rules[target]?.separator ?? " " };
    else delete next[target];
    save.reset();
    setDraft(next);
  };
  const setSeparator = (target: string, separator: string) => {
    save.reset();
    setDraft({ ...rules, [target]: { from: rules[target]!.from, separator } });
  };

  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3">
      <p className="text-sm">
        Field mapping {Object.keys(data.rules).length ? <Badge status="customised" tone="info" /> : <Badge status="default" />}
      </p>
      <p className="muted text-xs">
        Choose which of the shop's fields fill each order field. If they are all blank on an order, Daloy uses its default. Saved changes apply to new orders.
      </p>
      <TableWrap label="Field mapping">
        <table className="table">
          <thead>
            <tr>
              <th>Order field</th>
              <th>Filled from</th>
              <th>Sample order</th>
            </tr>
          </thead>
          <tbody>
            {data.targets.map((t) => {
              const rule = rules[t.key];
              const from = rule?.from ?? [];
              const options = data.sources.filter((s) => s.scope === t.scope);
              const slots = from.length < data.maxSources ? from.length + 1 : from.length;
              return (
                <tr key={t.key}>
                  <td>{t.label}</td>
                  <td>
                    <div className="flex flex-wrap items-center gap-1">
                      {Array.from({ length: slots }, (_, i) => (
                        <select
                          key={i}
                          className="input text-xs"
                          aria-label={`${t.label}, ${i === 0 ? "source" : `source ${i + 1}`}`}
                          value={from[i] ?? ""}
                          onChange={(e) => setSources(t.key, e.target.value ? [...from.slice(0, i), e.target.value, ...from.slice(i + 1)] : from.filter((_, j) => j !== i))}
                        >
                          <option value="">{from[i] ? "Remove" : i === 0 ? "Default" : "+ add another"}</option>
                          {options.map((s) => (
                            <option key={s.key} value={s.key}>
                              {s.label}
                            </option>
                          ))}
                        </select>
                      ))}
                      {from.length > 1 && (
                        <label className="muted flex items-center gap-1 text-xs">
                          joined by
                          <select className="input text-xs" aria-label={`${t.label}, joined by`} value={rule!.separator} onChange={(e) => setSeparator(t.key, e.target.value)}>
                            {data.separators.map((s) => (
                              <option key={s} value={s}>
                                {SEPARATOR_NAMES[s] ?? s}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  </td>
                  <td className="text-xs">{valueOf(sample, t.key)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-primary" disabled={draft === null || save.isPending} onClick={() => save.mutate(rules)}>
          Save mapping
        </button>
        {draft !== null && (
          <button className="btn-ghost" onClick={() => setDraft(null)}>
            Discard changes
          </button>
        )}
        {draft === null && save.isSuccess && <span role="status" className="text-sm text-emerald-700">Saved. New orders use it.</span>}
      </div>
      <ErrorNote error={save.error ?? preview.error} />
    </div>
  );
}
