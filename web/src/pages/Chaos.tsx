import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, del, post, put } from "../api/client";
import type { ChaosSettings, Scenario, SimAccount, SimStatus, System } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ENGINEERS, can } from "../auth/roles";
import { ErrorNote, Json, Loading, PageHeader } from "../components/ui";
import { ago, label, when } from "../lib/format";

const SYSTEMS: { system: System; name: string }[] = [
  { system: "shopify", name: "Shopify (per store)" },
  { system: "palengke", name: "Palengke (per shop)" },
  { system: "retailer", name: "Sari Retail (per supplier)" },
  { system: "wms", name: "Warehouse (shared)" },
  { system: "carrier", name: "Bilis Express (shared)" },
];
const SHARED: System[] = ["wms", "carrier"];

const RATES: { key: keyof ChaosSettings; name: string }[] = [
  { key: "errorRate", name: "500 errors" },
  { key: "timeoutRate", name: "Timeouts" },
  { key: "malformedRate", name: "Malformed responses" },
  { key: "duplicateWebhookRate", name: "Duplicate webhooks" },
  { key: "partialShipmentRate", name: "Partial shipments (warehouse)" },
];
const FLAGS: { key: keyof ChaosSettings; name: string }[] = [
  { key: "rateLimitStorm", name: "429 on every call" },
  { key: "outOfOrderWebhooks", name: "Webhooks out of order" },
  { key: "expiredTokens", name: "Expired tokens (Palengke)" },
  { key: "cancelAfterPacking", name: "Customer cancels after packing" },
];

function ChaosForm({ accounts }: { accounts: SimAccount[] }) {
  const qc = useQueryClient();
  const [system, setSystem] = useState<System>("carrier");
  const [accountId, setAccountId] = useState("");
  const [latency, setLatency] = useState("");
  const [rates, setRates] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState<Record<string, boolean>>({});
  const [rejectSkus, setRejectSkus] = useState("");
  const [minutes, setMinutes] = useState("10");
  const shared = SHARED.includes(system);
  const forSystem = accounts.filter((a) => a.system === system);

  const apply = useMutation({
    mutationFn: (body: unknown) => put("/sim/chaos", body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sim-status"] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const settings: ChaosSettings = {};
    if (latency) settings.latencyMs = Math.min(60_000, Math.max(0, Math.round(Number(latency))));
    for (const r of RATES) {
      const pct = Number(rates[r.key] ?? "");
      if (pct > 0) (settings as Record<string, number>)[r.key] = Math.min(100, pct) / 100;
    }
    for (const f of FLAGS) if (flags[f.key]) (settings as Record<string, boolean>)[f.key] = true;
    const skus = rejectSkus.split(/[\s,]+/).filter(Boolean);
    if (skus.length) settings.rejectSkus = skus;
    apply.mutate({ system, accountId: shared ? null : accountId || null, settings, ttlSeconds: Math.min(3600, Math.max(1, Math.round(Number(minutes) * 60))) });
  };

  return (
    <form onSubmit={submit} className="card flex flex-col gap-3">
      <h2 className="h2">Break something</h2>
      <div className="flex flex-wrap gap-2">
        <label className="flex flex-col gap-1 text-sm">
          System
          <select
            className="input"
            value={system}
            onChange={(e) => {
              setSystem(e.target.value as System);
              setAccountId("");
            }}
          >
            {SYSTEMS.map((s) => (
              <option key={s.system} value={s.system}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {!shared && (
          <label className="flex flex-col gap-1 text-sm">
            Account
            <select className="input" required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Choose…</option>
              {forSystem.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm">
          Extra latency (ms)
          <input className="input w-28" type="number" min={0} max={60000} value={latency} onChange={(e) => setLatency(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          For (minutes)
          <input className="input w-20" type="number" min={1} max={60} required value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        </label>
      </div>
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="mb-1 text-sm text-slate-700">Rates (% of calls)</legend>
        {RATES.map((r) => (
          <label key={r.key} className="flex items-center justify-between gap-2 text-sm">
            {r.name}
            <input
              className="input w-20"
              type="number"
              min={0}
              max={100}
              value={rates[r.key] ?? ""}
              onChange={(e) => setRates((v) => ({ ...v, [r.key]: e.target.value }))}
            />
          </label>
        ))}
      </fieldset>
      <fieldset className="grid gap-1 sm:grid-cols-2">
        <legend className="mb-1 text-sm text-slate-700">Switches</legend>
        {FLAGS.map((f) => (
          <label key={f.key} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={!!flags[f.key]} onChange={(e) => setFlags((v) => ({ ...v, [f.key]: e.target.checked }))} />
            {f.name}
          </label>
        ))}
      </fieldset>
      {system === "wms" && (
        <label className="flex flex-col gap-1 text-sm">
          Reject these warehouse SKUs (comma separated)
          <input className="input font-mono" value={rejectSkus} onChange={(e) => setRejectSkus(e.target.value)} />
        </label>
      )}
      <div className="flex items-center gap-2">
        <button className="btn-primary" disabled={apply.isPending}>
          Apply
        </button>
        {apply.isSuccess && <span role="status" className="text-sm text-emerald-700">Applied.</span>}
      </div>
      <ErrorNote error={apply.error} />
    </form>
  );
}

export function Chaos() {
  const { me } = useAuth();
  const engineer = can(me?.role, ENGINEERS);
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["sim-status"], queryFn: () => api<SimStatus>("/sim/status"), refetchInterval: 5_000 });
  const scenarios = useQuery({ queryKey: ["scenarios"], queryFn: () => api<{ items: Scenario[] }>("/sim/scenarios") });
  const accounts = useQuery({ queryKey: ["sim-accounts"], queryFn: () => api<{ items: SimAccount[] }>("/sim/accounts"), enabled: engineer });
  const run = useMutation({
    mutationFn: (name: string) => post<{ endsAt: string }>(`/sim/scenarios/${name}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sim-status"] }),
  });
  const clear = useMutation({ mutationFn: () => del("/sim/chaos"), onSuccess: () => void qc.invalidateQueries({ queryKey: ["sim-status"] }) });
  const accountName = (id: string | null) => (id ? (accounts.data?.items.find((a) => a.id === id)?.name ?? id.slice(0, 8)) : "all");

  return (
    <>
      <PageHeader title="Chaos and simulators" />
      <p className="muted mb-4 text-sm">
        Every partner here is a simulator. Break one and watch Daloy retry, hold, compensate or park the message, then fix it from the dashboard.
      </p>
      <ErrorNote error={status.error} />
      {status.data ? (
        <div className="mb-4 grid gap-3 sm:grid-cols-3">
          <div className="card text-sm">
            <p className="muted text-xs uppercase tracking-wide">Order generator</p>
            <p className="mt-1 font-medium">{status.data.generator === "on" ? `On, speed ×${status.data.speed}` : "Off"}</p>
            <p className="muted text-xs">Last order {ago(status.data.lastOrderAt)} · runs while someone has the dashboard open</p>
          </div>
          <div className="card text-sm">
            <p className="muted text-xs uppercase tracking-wide">Webhooks</p>
            <p className="mt-1 tabular-nums">
              {status.data.webhooks.delivered} delivered · {status.data.webhooks.pending} pending · {status.data.webhooks.failed} failed
            </p>
          </div>
          <div className="card text-sm">
            <p className="muted text-xs uppercase tracking-wide">Active chaos</p>
            {status.data.chaos.length === 0 ? (
              <p className="mt-1">None. Everything behaves.</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {status.data.chaos.map((c, i) => (
                  <li key={i}>
                    <span className="font-medium">{label(c.system)}</span> ({accountName(c.accountId)}) until {when(c.expiresAt)}
                    <details>
                      <summary className="cursor-pointer text-xs text-slate-600">settings</summary>
                      <Json value={c.settings} />
                    </details>
                  </li>
                ))}
              </ul>
            )}
            {engineer && status.data.chaos.length > 0 && (
              <button className="btn-ghost mt-2" disabled={clear.isPending} onClick={() => clear.mutate()}>
                Clear all chaos
              </button>
            )}
          </div>
        </div>
      ) : (
        <Loading />
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <section>
          <h2 className="h2 mb-2">Scenarios</h2>
          <ul className="flex flex-col gap-2">
            {scenarios.data?.items.map((s) => {
              const running = status.data?.scenarios.find((r) => r.scenario === s.name);
              return (
                <li key={s.name} className="card flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">{s.title}</p>
                    <p className="muted text-sm">{s.description}</p>
                    {running && <p className="mt-1 text-xs text-amber-700">Running until {when(running.endsAt)}</p>}
                  </div>
                  <button className="btn-ghost shrink-0" aria-label={`Run ${s.title}`} disabled={run.isPending || !!running} onClick={() => run.mutate(s.name)}>
                    Run
                  </button>
                </li>
              );
            })}
          </ul>
          <ErrorNote error={run.error ?? clear.error} />
        </section>
        <section>{engineer ? <ChaosForm accounts={accounts.data?.items ?? []} /> : <p className="card muted text-sm">Engineers and admins can set chaos by hand. Support can run the scenarios.</p>}</section>
      </div>
    </>
  );
}
