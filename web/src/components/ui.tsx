import type { ReactNode } from "react";
import { errorMessage } from "../api/client";
import { label } from "../lib/format";
import { useTitle } from "../lib/title";

const TONES = {
  good: "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200",
  warn: "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
  bad: "bg-red-50 text-red-800 ring-1 ring-red-200",
  info: "bg-daloy-50 text-daloy-700 ring-1 ring-daloy-100",
  neutral: "bg-slate-100 text-slate-700 ring-1 ring-slate-200",
} as const;
export type Tone = keyof typeof TONES;

const STATUS_TONES: Record<string, Tone> = {
  shipped: "good",
  done: "good",
  consumed: "good",
  in_transit: "info",
  picked_up: "info",
  fulfilled: "good",
  completed: "good",
  delivered: "good",
  replayed: "good",
  received: "info",
  processing: "info",
  running: "info",
  partially_shipped: "info",
  on_hold: "warn",
  held: "warn",
  cancelling: "warn",
  return_expected: "warn",
  warning: "warn",
  open: "bad",
  needs_attention: "bad",
  failed: "bad",
  critical: "bad",
  cancelled: "neutral",
  discarded: "neutral",
  info: "info",
};

/** Status chip: colour plus the word, never colour alone. */
export function Badge({ status, tone }: { status: string; tone?: Tone }) {
  return <span className={`badge ${TONES[tone ?? STATUS_TONES[status] ?? "neutral"]}`}>{label(status)}</span>;
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  useTitle(title);
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h1 className="h1">{title}</h1>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800 ring-1 ring-red-200">
      {errorMessage(error)}
    </p>
  );
}

export function Loading() {
  return <p className="muted text-sm">Loading…</p>;
}

/** Tables scroll sideways on a phone instead of squashing. Named and focusable, so a keyboard can scroll them too. */
export function TableWrap({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="card overflow-x-auto p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-daloy-600" role="region" aria-label={label} tabIndex={0}>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted px-3 py-6 text-center text-sm">{children}</p>;
}

export function Json({ value }: { value: unknown }) {
  return <pre className="code">{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
}
