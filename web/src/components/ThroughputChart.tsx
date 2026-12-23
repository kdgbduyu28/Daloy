import { useState } from "react";
import { clock } from "../lib/format";

interface Hour {
  hour: string;
  received: number;
  shipped: number;
}

/** Round the axis top up to a tidy number so the gridline label reads cleanly. */
export function niceMax(n: number): number {
  if (n <= 4) return 4;
  const step = 10 ** Math.floor(Math.log10(n));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= n) return m * step;
  return 10 * step;
}

/**
 * Orders received per hour over the last 24 hours. One series, so no legend: the title names it.
 * Columns are capped at 24px with a 2px gap and a 4px rounded top, square at the baseline.
 * Every column has a hover/focus tooltip and an accessible name; a table view carries the numbers.
 */
export function ThroughputChart({ hours }: { hours: Hour[] }) {
  const [active, setActive] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const max = niceMax(Math.max(0, ...hours.map((h) => h.received)));
  const PLOT_H = 160;

  return (
    <figure className="viz-root" style={{ ["--series-1" as string]: "#257de0" }}>
      <div className="mb-3 flex items-start justify-between gap-2">
        <figcaption>
          <h2 className="h2">Orders received per hour</h2>
          <p className="muted text-xs">Last 24 hours, local time</p>
        </figcaption>
        <button className="btn-ghost text-xs" aria-pressed={asTable} onClick={() => setAsTable((t) => !t)}>
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>

      {asTable ? (
        <div className="max-h-72 overflow-auto" role="region" aria-label="Orders received per hour" tabIndex={0}>
          <table className="table">
            <thead>
              <tr>
                <th>Hour</th>
                <th className="text-right">Received</th>
                <th className="text-right">Shipped</th>
              </tr>
            </thead>
            <tbody>
              {hours.map((h) => (
                <tr key={h.hour}>
                  <td>{clock(h.hour)}</td>
                  <td className="text-right tabular-nums">{h.received}</td>
                  <td className="text-right tabular-nums">{h.shipped}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex gap-2">
          {/* y axis: just the top value and zero, recessive */}
          <div className="flex flex-col justify-between text-right text-[11px] tabular-nums text-slate-500" style={{ height: PLOT_H }} aria-hidden>
            <span className="-mt-1.5">{max}</span>
            <span className="-mb-1.5">0</span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="relative border-b border-slate-300" style={{ height: PLOT_H }}>
              <div className="absolute inset-x-0 top-0 border-t border-dashed border-slate-200" aria-hidden />
              <ul className="absolute inset-0 flex items-end gap-[2px]" aria-label="Orders received per hour">
                {hours.map((h, i) => (
                  <li key={h.hour} className="relative flex h-full flex-1 items-end justify-center">
                    {/* the hit target is the whole slot, bigger than the bar */}
                    <button
                      type="button"
                      className="absolute inset-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-daloy-600"
                      aria-label={`${clock(h.hour)}: ${h.received} received, ${h.shipped} shipped`}
                      onMouseEnter={() => setActive(i)}
                      onMouseLeave={() => setActive(null)}
                      onFocus={() => setActive(i)}
                      onBlur={() => setActive(null)}
                    />
                    <div
                      className="pointer-events-none w-full max-w-[24px] rounded-t"
                      style={{
                        height: `${(h.received / max) * 100}%`,
                        minHeight: h.received > 0 ? 2 : 0,
                        background: "var(--series-1)",
                        opacity: active === null || active === i ? 1 : 0.55,
                      }}
                    />
                    {active === i && (
                      <div
                        role="tooltip"
                        className={`pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded-md bg-white px-2 py-1 text-xs shadow-md ring-1 ring-slate-200 ${
                          i < 3 ? "left-0" : i > hours.length - 4 ? "right-0" : "left-1/2 -translate-x-1/2"
                        }`}
                      >
                        <p className="font-medium text-slate-900">{clock(h.hour)}</p>
                        <p className="text-slate-700">
                          <span className="tabular-nums">{h.received}</span> received · <span className="tabular-nums">{h.shipped}</span> shipped
                        </p>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-1 flex gap-[2px] text-[11px] text-slate-500" aria-hidden>
              {hours.map((h, i) => (
                <span key={h.hour} className="flex-1 text-center">
                  {i % 6 === 0 ? clock(h.hour) : ""}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </figure>
  );
}
