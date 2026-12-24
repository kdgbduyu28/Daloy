import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const order = (line1: string) => ({ customer: { name: "Maria" }, shipTo: { line1 }, lines: [{ title: "Coffee" }] });

it("joins two of the shop's fields, shows the result, then saves", async () => {
  const fetch = routeFetch({
    "/api/auth/me": meFor("engineer"),
    "/api/sim/heartbeat": null,
    "/api/connections": {
      items: [{ id: "c-1", system: "shopify", name: "Shop", tenant_id: "t", tenant_name: "Kape Tayo", enabled: true, last_success_at: null, last_error: null, last_error_at: null, secretFields: [] }],
    },
    "GET /api/connections/c-1/fields": {
      targets: [
        { key: "shipTo.line1", label: "Street", scope: "order" },
        { key: "line.title", label: "Item title", scope: "line" },
      ],
      sources: [
        { key: "address1", label: "Address line 1", scope: "order" },
        { key: "address2", label: "Address line 2", scope: "order" },
        { key: "title", label: "Product title", scope: "line" },
      ],
      separators: [" ", ", "],
      maxSources: 3,
      rules: {},
      preview: order("12 Mabini St."),
    },
    "POST /api/connections/c-1/fields/preview": { preview: order("12 Mabini St., Barangay Malaya") },
    "PUT /api/connections/c-1/fields": { ok: true, rules: {} },
  });
  renderApp("/connections");
  await userEvent.click(await screen.findByRole("button", { name: "Edit field mapping" }));
  expect(await screen.findByText("12 Mabini St.")).toBeInTheDocument();
  await userEvent.selectOptions(screen.getByLabelText("Street, source"), "address1");
  await userEvent.selectOptions(screen.getByLabelText("Street, source 2"), "address2");
  await userEvent.selectOptions(screen.getByLabelText("Street, joined by"), ", ");
  expect(await screen.findByText("12 Mabini St., Barangay Malaya")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Save mapping" }));
  await waitFor(() => expect(callsTo(fetch, "PUT", "/api/connections/c-1/fields")).toHaveLength(1));
  expect(bodyOf(callsTo(fetch, "PUT", "/api/connections/c-1/fields")[0]!)).toEqual({ rules: { "shipTo.line1": { from: ["address1", "address2"], separator: ", " } } });
  expect(await screen.findByText("Saved. New orders use it.")).toBeInTheDocument();
});
