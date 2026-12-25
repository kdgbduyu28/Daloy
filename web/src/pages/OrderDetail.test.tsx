import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OrderDetail } from "../api/types";
import { meFor, renderApp, routeFetch } from "../test-utils";

afterEach(() => vi.unstubAllGlobals());

const routes = { "/api/auth/me": meFor("support"), "/api/sim/heartbeat": null };

const order: OrderDetail = {
  id: "o1",
  tenantId: "t-kape",
  channel: "api",
  channelOrderId: "1007",
  channelOrderNumber: "1007",
  status: "processing",
  holdReason: null,
  customer: null,
  shipTo: null,
  lines: [{ channelSku: "KAPE-0001", qty: 2, unitPriceMinor: 24950 }],
  totalMinor: 64900,
  placedAt: "2026-12-24T00:00:00.000Z",
  receivedAt: "2026-12-24T00:00:00.000Z",
  tracking: [],
  timeline: [],
  steps: [],
  messages: [],
  run: null,
};

it("shows shipping, cash on delivery and delivery notes when the order has them", async () => {
  routeFetch({
    ...routes,
    "/api/orders/o1": { ...order, shippingFeeMinor: 15000, paymentMethod: "cod", codAmountMinor: 64900, deliveryNotes: "Blue gate, ring twice" },
  });
  renderApp("/orders/o1");
  expect(await screen.findByText("Blue gate, ring twice")).toBeInTheDocument();
  expect(screen.getByText("₱150.00")).toBeInTheDocument();
  expect(screen.getByText("Cash on delivery: ₱649.00")).toBeInTheDocument();
});

it("leaves them out when the order has none", async () => {
  routeFetch({ ...routes, "/api/orders/o1": order });
  renderApp("/orders/o1");
  expect(await screen.findByRole("heading", { name: "Order 1007" })).toBeInTheDocument();
  expect(screen.queryByText("Payment")).not.toBeInTheDocument();
  expect(screen.queryByText("Delivery notes")).not.toBeInTheDocument();
});
