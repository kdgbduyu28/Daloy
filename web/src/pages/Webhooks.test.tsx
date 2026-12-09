import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const sub = (over: Record<string, unknown> = {}) => ({
  id: "s-1",
  tenantId: "t-kape",
  tenantName: "Kape Tayo",
  url: "https://hooks.kapetayo.example/daloy",
  events: ["*"],
  enabled: true,
  disabledReason: null,
  consecutiveFailures: 0,
  description: null,
  createdAt: "2026-12-09T10:00:00Z",
  last24h: { delivered: 3, pending: 1, failed: 0 },
  ...over,
});
const delivery = {
  id: "41",
  eventId: "e-1",
  eventType: "order.shipped",
  orderId: "o-1",
  status: "failed",
  attempts: 6,
  lastStatusCode: 500,
  lastError: "HTTP 500",
  nextAttemptAt: "2026-12-09T10:00:00Z",
  deliveredAt: null,
  createdAt: "2026-12-09T10:00:00Z",
};

describe("webhooks", () => {
  it("a client sees its subscriptions but no Enable button", async () => {
    routeFetch({ "/api/auth/me": meFor("client"), "/api/webhooks": { items: [sub({ enabled: false, disabledReason: "endpoint returned 410 Gone" })] } });
    renderApp("/webhooks");
    expect(await screen.findByText("Off: endpoint returned 410 Gone")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable" })).not.toBeInTheDocument();
  });

  it("an engineer can enable a switched-off subscription", async () => {
    const fetch = routeFetch({
      "/api/auth/me": meFor("engineer"),
      "/api/sim/heartbeat": null,
      "/api/webhooks": { items: [sub({ enabled: false, disabledReason: "20 deliveries in a row failed" })] },
      "POST /api/webhooks/s-1/enable": null,
    });
    renderApp("/webhooks");
    await userEvent.click(await screen.findByRole("button", { name: "Enable" }));
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/webhooks/s-1/enable")).toHaveLength(1));
  });

  it("Resend posts the delivery and refreshes the list", async () => {
    const fetch = routeFetch({
      "/api/auth/me": meFor("support"),
      "/api/sim/heartbeat": null,
      "/api/webhooks": { items: [sub()] },
      "/api/webhooks/s-1/deliveries": { items: [delivery] },
      "POST /api/webhook-deliveries/41/resend": { status: "queued" },
    });
    renderApp("/webhooks");
    await userEvent.click(await screen.findByRole("button", { name: "Deliveries" }));
    await userEvent.click(await screen.findByRole("button", { name: "Resend" }));
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/webhook-deliveries/41/resend")).toHaveLength(1));
    await waitFor(() => expect(callsTo(fetch, "GET", "/api/webhooks/s-1/deliveries").length).toBeGreaterThanOrEqual(2));
  });
});
