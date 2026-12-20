import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const base = {
  "/api/auth/me": meFor("support"),
  "/api/sim/heartbeat": null,
  "/api/dead-letters": { items: [] },
  "/api/dead-letters/groups": {
    items: [
      { partner: "shopify", tenantId: "t-kape", tenantName: "Kape Tayo", open: 3, replayable: 3, newestId: 41, lastError: "HTTP 503", answering: false },
      { partner: null, tenantId: null, tenantName: null, open: 1, replayable: 0, newestId: 9, lastError: "unparseable", answering: null },
    ],
  },
  "POST /api/dead-letters/replay-group": { replayed: 3, remaining: 0 },
};

it("replays one partner's dead letters after a warning, up to the newest one shown", async () => {
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  const fetch = routeFetch(base);
  renderApp("/dead-letters");
  expect(await screen.findByText("Shopify · Kape Tayo")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Nothing to replay" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Replay all 3" }));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Its latest call failed"));
  await waitFor(() => expect(callsTo(fetch, "POST", "/api/dead-letters/replay-group")).toHaveLength(1));
  expect(bodyOf(callsTo(fetch, "POST", "/api/dead-letters/replay-group")[0]!)).toEqual({ partner: "shopify", tenantId: "t-kape", upToId: 41 });
  expect(await screen.findByRole("status")).toHaveTextContent("Sent 3 again.");
});

it("sends nothing when the question is declined", async () => {
  vi.stubGlobal("confirm", () => false);
  const fetch = routeFetch(base);
  renderApp("/dead-letters");
  await userEvent.click(await screen.findByRole("button", { name: "Replay all 3" }));
  expect(callsTo(fetch, "POST", "/api/dead-letters/replay-group")).toHaveLength(0);
});
