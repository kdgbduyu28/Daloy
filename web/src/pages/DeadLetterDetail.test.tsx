import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../api/types";
import { Status, bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const deadLetter = {
  id: 7,
  parkedAt: "2026-12-05T02:00:00.000Z",
  queue: "daloy.cmd.carrier.label",
  type: "carrier.label",
  messageId: "m-1",
  correlationId: "order-1",
  tenantId: "t-kape",
  attempt: 4,
  error: "Bilis Express rejected the label: postal code 99999 unknown",
  status: "open",
  envelope: { messageId: "m-1", type: "carrier.label", correlationId: "order-1", payload: { orderId: "order-1", postalCode: "99999" } },
  rawBody: null,
  failures: [{ at: "2026-12-05T02:00:00.000Z", attempt: 4, error: "422", permanent: true }],
  resolvedBy: null,
  resolvedAt: null,
  resolution: null,
};

function setup(role: Role) {
  return routeFetch({
    "/api/auth/me": meFor(role),
    "/api/sim/heartbeat": null,
    "/api/dead-letters": { items: [] },
    "GET /api/dead-letters/7": deadLetter,
    "GET /api/triage/dead-letters/7": {
      suggestion: { cause: "bad_address", confidence: "high", summary: "The address was refused.", evidence: [], steps: [{ text: "Check it." }] },
      runbooks: [],
      incidents: [],
      ai: null,
      aiAvailable: false,
      feedback: null,
    },
    "POST /api/dead-letters/7/replay": () => new Status(202, { messageId: "m-2" }),
    "POST /api/dead-letters/7/discard": null,
  });
}

describe("dead letter actions", () => {
  it("lets support replay as is but not edit the payload", async () => {
    const fetch = setup("support");
    renderApp("/dead-letters/7");
    await screen.findByRole("heading", { name: "Dead letter 7" });
    expect(screen.queryByRole("button", { name: "Edit payload" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Replay" }));
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/dead-letters/7/replay")).toHaveLength(1));
    // An unedited replay sends no payload at all.
    expect(bodyOf(callsTo(fetch, "POST", "/api/dead-letters/7/replay")[0]!)).toEqual({});
  });

  it("lets an engineer replay an edited payload", async () => {
    const fetch = setup("engineer");
    renderApp("/dead-letters/7");
    await userEvent.click(await screen.findByRole("button", { name: "Edit payload" }));
    const box = screen.getByLabelText(/Payload to replay/);
    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste('{"orderId":"order-1","postalCode":"1100"}');
    await userEvent.click(screen.getByRole("button", { name: "Replay edited" }));
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/dead-letters/7/replay")).toHaveLength(1));
    expect(bodyOf(callsTo(fetch, "POST", "/api/dead-letters/7/replay")[0]!)).toEqual({ payload: { orderId: "order-1", postalCode: "1100" } });
  });

  it("refuses to replay invalid JSON", async () => {
    const fetch = setup("engineer");
    renderApp("/dead-letters/7");
    await userEvent.click(await screen.findByRole("button", { name: "Edit payload" }));
    const box = screen.getByLabelText(/Payload to replay/);
    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste("{not json");
    await userEvent.click(screen.getByRole("button", { name: "Replay edited" }));
    expect(await screen.findByText(/Not valid JSON/)).toBeInTheDocument();
    expect(callsTo(fetch, "POST", "/api/dead-letters/7/replay")).toHaveLength(0);
  });

  it("needs a reason to discard", async () => {
    const fetch = setup("support");
    renderApp("/dead-letters/7");
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    const submit = screen.getByRole("button", { name: "Discard" });
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Why discard it/), "  Duplicate of order 1042  ");
    await userEvent.click(submit);
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/dead-letters/7/discard")).toHaveLength(1));
    expect(bodyOf(callsTo(fetch, "POST", "/api/dead-letters/7/discard")[0]!)).toEqual({ reason: "Duplicate of order 1042" });
  });
});
