import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { App } from "./App";
import type { Me, Role } from "./api/types";
import { AuthProvider } from "./auth/AuthProvider";

type Handler = unknown | ((url: string, init?: RequestInit) => unknown);
export class Status {
  constructor(
    public status: number,
    public body: unknown = {},
  ) {}
}

/**
 * fetch mock routed by "METHOD /path" or "/path" prefix (longest match wins). A handler returning
 * null answers 204, a Status answers that status. Records every call.
 */
export function routeFetch(routes: Record<string, Handler>) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.split("?")[0]!;
    const match = Object.keys(routes)
      .filter((k) => {
        const [m, p] = k.includes(" ") ? k.split(" ") : [null, k];
        return (!m || m === method) && (path === p || path.startsWith(`${p}/`) || url.startsWith(p!));
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!match) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    const value = routes[match];
    const body = typeof value === "function" ? (value as (u: string, i?: RequestInit) => unknown)(url, init) : value;
    if (body === null) return new Response(null, { status: 204 });
    if (body instanceof Status) return new Response(JSON.stringify(body.body), { status: body.status });
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

export const meFor = (role: Role): Me => ({
  id: `${role}-id`,
  email: role === "client" ? "client@kapetayo.test" : `${role}@pantalan.test`,
  role,
  tenantId: role === "client" ? "t-kape" : null,
});

/** The whole app (auth, router, guards) at a route. */
export function renderApp(route = "/", wakeRetryMs = 5) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[route]}>
        <AuthProvider wakeRetryMs={wakeRetryMs}>
          <App />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Calls the mock received for a method and path. */
export const callsTo = (fn: ReturnType<typeof routeFetch>, method: string, path: string) =>
  fn.mock.calls.filter(([u, i]) => (i?.method ?? "GET").toUpperCase() === method && String(u).split("?")[0] === path);

export const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body ?? "null"));
