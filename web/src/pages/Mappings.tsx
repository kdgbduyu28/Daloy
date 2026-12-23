import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, del, put } from "../api/client";
import type { Mapping, Tenant } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { Empty, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { label } from "../lib/format";

const CHANNELS = ["*", "shopify", "palengke", "retailer", "api"] as const;

export function Mappings() {
  const { me } = useAuth();
  const engineer = can(me?.role, ENGINEERS);
  const qc = useQueryClient();
  const tenants = useQuery({ queryKey: ["tenants"], queryFn: () => api<{ items: Tenant[] }>("/tenants") });
  const [tenant, setTenant] = useState("");
  const mappings = useQuery({ queryKey: ["mappings"], queryFn: () => api<{ items: Mapping[] }>("/mappings") });
  const [form, setForm] = useState({ channel: "*" as Mapping["channel"], channelSku: "", warehouseSku: "" });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["mappings"] });
  const save = useMutation({
    mutationFn: (m: Mapping) => put("/mappings", m),
    onSuccess: () => {
      setForm((f) => ({ ...f, channelSku: "", warehouseSku: "" }));
      refresh();
    },
  });
  const remove = useMutation({ mutationFn: (m: Omit<Mapping, "warehouseSku">) => del("/mappings", m), onSuccess: refresh });
  const names = new Map(tenants.data?.items.map((t) => [t.id, t.name]));
  const items = (mappings.data?.items ?? []).filter((m) => !tenant || m.tenantId === tenant);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!tenant) return;
    save.mutate({ tenantId: tenant, channel: form.channel, channelSku: form.channelSku.trim(), warehouseSku: form.warehouseSku.trim() });
  };

  return (
    <>
      <PageHeader title="SKU mappings">
        <select className="input" aria-label="Brand" value={tenant} onChange={(e) => setTenant(e.target.value)}>
          <option value="">All brands</option>
          {tenants.data?.items.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </PageHeader>
      <p className="muted mb-3 text-sm">
        A channel SKU maps to the warehouse SKU it ships as. "Every channel" applies unless a channel has its own row. Orders with an unmapped SKU are held.
      </p>
      {engineer && (
        <form onSubmit={submit} className="card mb-3 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-sm">
            Channel
            <select className="input" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value as Mapping["channel"] })}>
              {CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {c === "*" ? "Every channel" : label(c)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Channel SKU
            <input className="input font-mono" required maxLength={100} value={form.channelSku} onChange={(e) => setForm({ ...form, channelSku: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Warehouse SKU
            <input className="input font-mono" required maxLength={100} value={form.warehouseSku} onChange={(e) => setForm({ ...form, warehouseSku: e.target.value })} />
          </label>
          <button className="btn-primary" disabled={!tenant || save.isPending} title={tenant ? undefined : "Pick a brand first"}>
            Save mapping
          </button>
          {!tenant && <span className="muted text-xs">Pick a brand above to add one.</span>}
        </form>
      )}
      <ErrorNote error={save.error ?? remove.error ?? mappings.error} />
      {mappings.isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="SKU mappings">
          <table className="table">
            <thead>
              <tr>
                <th>Brand</th>
                <th>Channel</th>
                <th>Channel SKU</th>
                <th>Warehouse SKU</th>
                {engineer && (
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={`${m.tenantId}|${m.channel}|${m.channelSku}`}>
                  <td>{names.get(m.tenantId) ?? m.tenantId.slice(0, 8)}</td>
                  <td>{m.channel === "*" ? "Every channel" : label(m.channel)}</td>
                  <td className="font-mono text-xs">{m.channelSku}</td>
                  <td className="font-mono text-xs">{m.warehouseSku}</td>
                  {engineer && (
                    <td className="text-right">
                      <button
                        className="text-xs text-red-700 hover:underline"
                        aria-label={`Delete ${m.channelSku}`}
                        disabled={remove.isPending}
                        onClick={() => remove.mutate({ tenantId: m.tenantId, channel: m.channel, channelSku: m.channelSku })}
                      >
                        Delete
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <Empty>No mappings.</Empty>}
        </TableWrap>
      )}
    </>
  );
}
