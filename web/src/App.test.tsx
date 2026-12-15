import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Status, bodyOf, callsTo, meFor, renderApp, routeFetch } from "./test-utils";

afterEach(() => vi.unstubAllGlobals());

const common = {
  "/api/sim/heartbeat": null,
  "/api/orders": { items: [] },
  "/api/tenants": { items: [] },
  "/api/inventory": { items: [] },
  "/api/overview": {
    hours: Array.from({ length: 24 }, (_, i) => ({ hour: new Date(Date.UTC(2026, 11, 5, i)).toISOString(), received: i % 5, shipped: i % 3 })),
    byStatus: { shipped: 4 },
    messages24h: { consumed: 90, retried: 4, parked: 1 },
    failureRate: 1 / 91,
    openDeadLetters: 1,
    openAlerts: 2,
    connections: [],
    queues: null,
  },
};

const navLabels = async () => {
  const nav = await screen.findByRole("navigation", { name: "Main" });
  return within(nav)
    .getAllByRole("link")
    .map((a) => a.textContent);
};

describe("role-gated navigation", () => {
  it("shows a client only its orders, stock and webhooks", async () => {
    routeFetch({ ...common, "/api/auth/me": meFor("client") });
    renderApp("/");
    expect(await navLabels()).toEqual(["Orders", "Stock", "Webhooks"]);
    // "/" is staff-only: the client lands on its orders instead.
    expect(await screen.findByRole("heading", { name: "Your orders" })).toBeInTheDocument();
  });

  it("keeps support away from the audit log and users", async () => {
    routeFetch({ ...common, "/api/auth/me": meFor("support") });
    renderApp("/");
    const labels = await navLabels();
    expect(labels).toContain("Dead letters");
    expect(labels).not.toContain("Audit");
    expect(labels).not.toContain("Users");
  });

  it("gives an admin every page", async () => {
    routeFetch({ ...common, "/api/auth/me": meFor("admin") });
    renderApp("/");
    expect(await navLabels()).toEqual(["Overview", "Orders", "Stock", "Dead letters", "Alerts", "Connections", "Mappings", "Chaos", "Webhooks", "API keys", "Audit", "Users"]);
  });

  it("redirects a client who types an internal URL", async () => {
    const fetch = routeFetch({ ...common, "/api/auth/me": meFor("client") });
    renderApp("/dead-letters");
    expect(await screen.findByRole("heading", { name: "Your orders" })).toBeInTheDocument();
    expect(callsTo(fetch, "GET", "/api/dead-letters")).toHaveLength(0);
  });

  it("sends the simulator heartbeat while signed in", async () => {
    const fetch = routeFetch({ ...common, "/api/auth/me": meFor("support") });
    renderApp("/");
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/sim/heartbeat").length).toBeGreaterThan(0));
  });
});

describe("sign-in", () => {
  it("signs in with a demo role", async () => {
    let signedIn = false;
    const fetch = routeFetch({
      ...common,
      "/api/auth/me": () => (signedIn ? meFor("engineer") : new Status(401, { error: "unauthorized" })),
      "POST /api/auth/demo": () => {
        signedIn = true;
        return meFor("engineer");
      },
    });
    renderApp("/");
    await userEvent.click(await screen.findByRole("button", { name: /Sign in as Engineer/ }));
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(bodyOf(callsTo(fetch, "POST", "/api/auth/demo")[0]!)).toEqual({ role: "engineer" });
  });

  it("shows the waking screen while the API cold-starts, then the app", async () => {
    let calls = 0;
    routeFetch({ ...common, "/api/auth/me": () => (++calls < 3 ? new Status(503, { error: "api_unreachable" }) : meFor("support")) });
    renderApp("/");
    expect(await screen.findByText("Waking up the API…")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
  });
});
