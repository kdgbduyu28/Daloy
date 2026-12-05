import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Status, bodyOf, callsTo, meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const conn = {
  id: "c-1",
  system: "retailer",
  name: "Sari Retail · Kape Tayo",
  tenant_id: "t-kape",
  tenant_name: "Kape Tayo",
  enabled: true,
  last_success_at: null,
  last_error: null,
  last_error_at: null,
  secretFields: ["username", "password", "webhookSecret"],
};

describe("connections", () => {
  it("sends only the credential fields that were filled in, and shows none back", async () => {
    const fetch = routeFetch({
      "/api/auth/me": meFor("engineer"),
      "/api/sim/heartbeat": null,
      "/api/connections": { items: [conn] },
      "PUT /api/connections/c-1/secrets": { ok: true, updated: ["password"] },
    });
    renderApp("/connections");
    await userEvent.click(await screen.findByRole("button", { name: "Update credentials" }));
    const fields = screen.getAllByPlaceholderText("unchanged");
    expect(fields).toHaveLength(3);
    for (const f of fields) expect(f).toHaveValue("");
    // A field typed in and cleared again counts as untouched.
    await userEvent.type(screen.getByLabelText("username"), "x");
    await userEvent.clear(screen.getByLabelText("username"));
    await userEvent.type(screen.getByLabelText("password"), "n3w-pass");
    await userEvent.click(screen.getByRole("button", { name: "Save credentials" }));
    await waitFor(() => expect(callsTo(fetch, "PUT", "/api/connections/c-1/secrets")).toHaveLength(1));
    expect(bodyOf(callsTo(fetch, "PUT", "/api/connections/c-1/secrets")[0]!)).toEqual({ secrets: { password: "n3w-pass" } });
    expect(await screen.findByText("Saved password.")).toBeInTheDocument();
    expect(screen.getByLabelText("password")).toHaveValue("");
  });

  it("shows the API's reason when an XSLT fails validation", async () => {
    routeFetch({
      "/api/auth/me": meFor("engineer"),
      "/api/sim/heartbeat": null,
      "/api/connections": { items: [conn] },
      "GET /api/connections/c-1/xslt": { xslt: "<xsl:stylesheet/>", isDefault: true },
      "PUT /api/connections/c-1/xslt": () => new Status(400, { error: "invalid_xslt", message: "unexpected end of input" }),
    });
    renderApp("/connections");
    await userEvent.click(await screen.findByRole("button", { name: "Edit mapping" }));
    const box = await screen.findByLabelText("XSLT stylesheet");
    await userEvent.type(box, "x");
    await userEvent.click(screen.getByRole("button", { name: "Validate and save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("invalid xslt: unexpected end of input");
  });

  it("gives support health only, no actions", async () => {
    routeFetch({ "/api/auth/me": meFor("support"), "/api/sim/heartbeat": null, "/api/connections": { items: [conn] } });
    renderApp("/connections");
    await screen.findByText("Sari Retail · Kape Tayo");
    expect(screen.queryByRole("button", { name: "Update credentials" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Test connection" })).not.toBeInTheDocument();
  });
});
