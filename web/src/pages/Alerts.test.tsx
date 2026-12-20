import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";
import type { Role } from "../api/types";

afterEach(() => vi.unstubAllGlobals());

const routes = (role: Role) => ({
  "/api/auth/me": meFor(role),
  "/api/sim/heartbeat": null,
  "/api/alerts": { items: [] },
  "/api/tenants": { items: [{ id: "t-kape", slug: "kape-tayo", name: "Kape Tayo", wmsClientCode: "KAPE", shipWithinHours: 24 }] },
  "PUT /api/tenants/t-kape/ship-within": { ok: true },
});

it("lets an engineer change a brand's ship-by time", async () => {
  const fetch = routeFetch(routes("engineer"));
  renderApp("/alerts");
  await userEvent.click(await screen.findByText("Ship-by times"));
  const box = screen.getByRole("spinbutton");
  await userEvent.clear(box);
  await userEvent.type(box, "8");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(callsTo(fetch, "PUT", "/api/tenants/t-kape/ship-within")).toHaveLength(1));
  expect(bodyOf(callsTo(fetch, "PUT", "/api/tenants/t-kape/ship-within")[0]!)).toEqual({ hours: 8 });
});

it("shows support the times without letting them change one", async () => {
  routeFetch(routes("support"));
  renderApp("/alerts");
  await userEvent.click(await screen.findByText("Ship-by times"));
  expect(screen.getByRole("spinbutton")).toBeDisabled();
});
