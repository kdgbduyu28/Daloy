import { useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { post } from "../api/client";
import { useAuth } from "../auth/AuthProvider";
import { NAV, can } from "../auth/roles";

const HEARTBEAT_MS = 30_000;

/** Tells the simulators someone is watching, so the demo generator keeps creating orders. */
function useHeartbeat(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const beat = () => void post("/sim/heartbeat").catch(() => undefined);
    beat();
    const t = setInterval(beat, HEARTBEAT_MS);
    return () => clearInterval(t);
  }, [enabled]);
}

export function AppShell() {
  const { me, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  useHeartbeat(!!me);
  const demo = me?.email.endsWith(".test");
  const items = NAV.filter((n) => can(me?.role, n.roles));

  return (
    <div className="min-h-screen">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-20 focus:rounded-md focus:bg-white focus:px-3 focus:py-2 focus:text-daloy-700 focus:shadow">
        Skip to content
      </a>
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2">
          <span className="flex items-center gap-2 font-semibold text-daloy-700">
            <img src="/favicon.svg" alt="" className="h-6 w-6" /> Daloy
          </span>
          <button className="btn-ghost ml-auto md:hidden" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            Menu
          </button>
          <nav aria-label="Main" className={`${open ? "flex" : "hidden"} w-full flex-wrap gap-1 md:flex md:w-auto`}>
            {items.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.to === "/"}
                onClick={() => setOpen(false)}
                className={({ isActive }) =>
                  `rounded-md px-2.5 py-1.5 text-sm ${isActive ? "bg-daloy-50 font-medium text-daloy-700" : "text-slate-600 hover:bg-slate-100"}`
                }
              >
                {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="flex items-center gap-2 text-sm md:ml-auto">
            {demo && <span className="badge bg-amber-50 text-amber-800 ring-1 ring-amber-200">Demo</span>}
            <span className="muted hidden sm:inline">
              {me?.email} · {me?.role}
            </span>
            <button className="btn-ghost" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-6 focus:outline-none">
        <Outlet />
      </main>
    </div>
  );
}
