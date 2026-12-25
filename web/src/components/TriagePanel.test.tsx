import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Triage } from "../api/types";
import { bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const deadLetter = {
  id: 7,
  parkedAt: "2026-12-05T02:00:00.000Z",
  queue: "daloy.cmd.wms.submit",
  type: "wms.submit",
  messageId: "m-1",
  correlationId: "order-1",
  tenantId: "t-kape",
  attempt: 1,
  error: "Pantalan WMS POST /orders: HTTP 422",
  status: "open",
  envelope: null,
  rawBody: "{}",
  failures: [],
  resolvedBy: null,
  resolvedAt: null,
  resolution: null,
};
const triage: Triage = {
  suggestion: {
    cause: "bad_mapping",
    confidence: "high",
    summary: "A SKU does not match.",
    evidence: ["Error code: unknown_sku."],
    steps: [{ text: "Compare the SKU.", to: "/mappings" }],
  },
  runbooks: [{ id: "runbook:bad-mapping", title: "A SKU or field does not match", body: "1. Find the SKU." }],
  incidents: [{ id: "incident:3", cause: "bad_mapping", note: "New product.", recordedAt: "2026-12-01T02:00:00.000Z", same: true }],
  ai: null,
  aiAvailable: true,
  feedback: null,
};
const ai: Triage["ai"] = {
  cause: "setup_missing",
  explanation: "<b>The brand</b> may be new.",
  steps: ["Check the brand."],
  citations: ["runbook:bad-mapping", "incident:3"],
  provider: "openai",
  model: "fake-1",
  at: "2026-12-05T03:00:00.000Z",
};

function setup(over: Partial<Triage> = {}, routes: Record<string, unknown> = {}) {
  const fetch = routeFetch({
    "/api/auth/me": meFor("support"),
    "/api/sim/heartbeat": null,
    "GET /api/dead-letters/7": deadLetter,
    "GET /api/triage/dead-letters/7": { ...triage, ...over },
    ...routes,
  });
  renderApp("/dead-letters/7");
  return fetch;
}
const panel = () => screen.findByRole("region", { name: "Likely cause" });

describe("triage panel", () => {
  it("shows the rules' suggestion, its evidence and steps, and says where it came from", async () => {
    const fetch = setup({ aiAvailable: false });
    const p = within(await panel());
    expect(await p.findByText("From rules")).toBeInTheDocument();
    expect(p.getByText("High confidence")).toBeInTheDocument();
    expect(p.getByText("Error code: unknown_sku.")).toBeInTheDocument();
    expect(p.getByRole("link", { name: "Open mappings" })).toHaveAttribute("href", "/mappings");
    expect(p.getByText("New product.")).toBeInTheDocument();
    expect(p.queryByText("Written by AI")).not.toBeInTheDocument();
    expect(p.queryByRole("button", { name: /Ask AI/ })).not.toBeInTheDocument();
    // The app's own heartbeat is a POST too; nothing may be sent to the AI.
    expect(fetch.mock.calls.filter(([url, i]) => i?.method === "POST" && String(url).includes("/triage/"))).toHaveLength(0);
  });

  it("asks the AI only when told to, and labels its answer", async () => {
    const fetch = setup({}, { "POST /api/triage/dead-letters/7/ai": { ...triage, ai, aiProblem: null } });
    const p = within(await panel());
    await userEvent.click(await p.findByRole("button", { name: "Ask AI for a summary" }));
    expect(await p.findByText("Written by AI")).toBeInTheDocument();
    expect(p.getByText("From rules")).toBeInTheDocument();
    // Shown as text, never as markup.
    expect(p.getByText("<b>The brand</b> may be new.")).toBeInTheDocument();
    expect(p.getByText(/Runbook “A SKU or field does not match”, Past incident 3/)).toBeInTheDocument();
    expect(callsTo(fetch, "POST", "/api/triage/dead-letters/7/ai")).toHaveLength(1);
  });

  it("keeps the rules' suggestion when the AI fails", async () => {
    setup({}, { "POST /api/triage/dead-letters/7/ai": { ...triage, aiProblem: "timeout" } });
    const p = within(await panel());
    await userEvent.click(await p.findByRole("button", { name: "Ask AI for a summary" }));
    expect(await p.findByRole("status")).toHaveTextContent("The AI did not answer in time. The suggestion from the rules still stands.");
    expect(p.getByText("A SKU does not match.")).toBeInTheDocument();
  });

  it("marks the suggestion right in one click", async () => {
    const feedback: Triage["feedback"] = { cause: "bad_mapping", note: "", recordedAt: "2026-12-05T03:00:00.000Z", rulesRight: true, aiRight: null };
    const fetch = setup({}, { "POST /api/triage/dead-letters/7/cause": { ...triage, feedback } });
    const p = within(await panel());
    await userEvent.click(await p.findByRole("button", { name: "The rules are right" }));
    expect(await p.findByRole("status")).toHaveTextContent("The rules were right.");
    expect(bodyOf(callsTo(fetch, "POST", "/api/triage/dead-letters/7/cause")[0]!)).toEqual({ cause: "bad_mapping", note: "" });
  });

  it("records another cause with a note", async () => {
    const fetch = setup({}, { "POST /api/triage/dead-letters/7/cause": triage });
    const p = within(await panel());
    await userEvent.click(await p.findByRole("button", { name: "Record the real cause" }));
    expect(p.getByRole("button", { name: "Save cause" })).toBeDisabled();
    await userEvent.selectOptions(p.getByLabelText("Real cause"), "setup_missing");
    await userEvent.type(p.getByLabelText(/What fixed it/), " Finished the setup ");
    await userEvent.click(p.getByRole("button", { name: "Save cause" }));
    await waitFor(() => expect(callsTo(fetch, "POST", "/api/triage/dead-letters/7/cause")).toHaveLength(1));
    expect(bodyOf(callsTo(fetch, "POST", "/api/triage/dead-letters/7/cause")[0]!)).toEqual({ cause: "setup_missing", note: "Finished the setup" });
  });
});

describe("a failing connection", () => {
  it("is explained when asked, also to support", async () => {
    const conn = { id: "c-9", system: "wms", name: "Pantalan WMS", tenant_id: null, tenant_name: null, enabled: true, last_success_at: null, last_error: "HTTP 500", last_error_at: "2026-12-05T02:00:00.000Z", secretFields: [] };
    const fetch = routeFetch({
      "/api/auth/me": meFor("support"),
      "/api/sim/heartbeat": null,
      "/api/connections": { items: [conn] },
      "GET /api/triage/connections/c-9": triage,
    });
    renderApp("/connections");
    const why = await screen.findByRole("button", { name: "Why is it failing?" });
    expect(callsTo(fetch, "GET", "/api/triage/connections/c-9")).toHaveLength(0);
    await userEvent.click(why);
    expect(await within(await panel()).findByText("From rules")).toBeInTheDocument();
  });
});
