import { expect, signInAs, test } from "./fixtures.ts";

test("the overview shows today's orders, connection health and queues", async ({ page, hub }) => {
  await hub.placeOrder("kape-tayo", "KAPE-0001");
  await signInAs(page, "support");
  await page.goto("/");

  const chart = page.getByRole("list", { name: "Orders received per hour" });
  await expect(chart.getByRole("listitem")).toHaveCount(24);
  await expect(chart.getByRole("button", { name: /: [1-9]\d* received/ }).first()).toBeVisible();
  await page.getByRole("button", { name: "Show table" }).click();
  await expect(page.getByRole("columnheader", { name: "Received" })).toBeVisible();

  await expect(page.getByRole("region", { name: "Connections" })).toContainText("Pantalan WMS");
  await expect(page.getByRole("region", { name: "Queues" })).toContainText("wms.submit");

  await page.getByRole("link", { name: /Open dead letters/ }).click();
  await expect(page.getByRole("heading", { name: "Dead letters", level: 1 })).toBeVisible();
});

test("an order is found by number and its timeline runs from received to shipped", async ({ page, hub }) => {
  const order = await hub.placeOrder("kape-tayo", "KAPE-0001");
  await signInAs(page, "support");
  await page.goto("/orders");
  await page.getByLabel("Search by order number").fill(order.reference);
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("link", { name: order.reference }).click();

  await expect(page.getByRole("heading", { name: `Order ${order.reference}` })).toBeVisible();
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`Order ${order.reference} received from api`);
  await expect(timeline).toContainText("Warehouse accepted shipment 1", { timeout: 30_000 });
  await expect(timeline).toContainText("Shipment 1 left the warehouse", { timeout: 60_000 });

  await page.getByRole("button", { name: /Show \d+ messages/ }).click();
  await expect(page.getByRole("region", { name: "Messages" })).toContainText("wms.submit");
});

test("support replays a dead letter once the warehouse is back, and the order moves on", async ({ page, hub }) => {
  await hub.breakWarehouse();
  const order = await hub.placeOrder("kape-tayo", "KAPE-0004");
  const letter = await hub.deadLetterFor(order);
  expect(letter.type).toBe("wms.submit");

  await signInAs(page, "support");
  await page.goto("/dead-letters");
  await page.getByRole("link", { name: String(letter.id), exact: true }).click();
  await expect(page.getByRole("heading", { name: `Dead letter ${letter.id}` })).toBeVisible();
  // The likely cause, from fixed rules: no model is configured here.
  const triage = page.getByRole("region", { name: "Likely cause" });
  await expect(triage).toContainText("Partner down or slow");
  await expect(triage).toContainText("From rules");
  await expect(triage.getByRole("button", { name: /Ask AI/ })).toHaveCount(0);
  await triage.getByRole("button", { name: "The rules are right" }).click();
  await expect(triage.getByRole("status")).toContainText("Real cause recorded: Partner down or slow");
  // Only engineers and admins may change what is sent again.
  await expect(page.getByRole("button", { name: "Edit payload" })).toHaveCount(0);

  await hub.clearChaos();
  await page.getByRole("button", { name: "Replay", exact: true }).click();
  await expect(page).toHaveURL("/dead-letters");
  await expect(page.getByRole("link", { name: String(letter.id), exact: true })).toHaveCount(0);

  await page.goto(`/orders/${order.id}`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText("Warehouse accepted shipment 1", { timeout: 30_000 });
});

test("an engineer makes the warehouse refuse a SKU, then clears it and resumes the held order", async ({ page, hub }) => {
  await signInAs(page, "engineer");
  await page.goto("/chaos");
  await page.getByRole("combobox", { name: /^System/ }).selectOption("wms");
  await page.getByLabel("Reject these warehouse SKUs").fill("KAPE-0002");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("status")).toHaveText("Applied.");
  await expect(page.getByText("None. Everything behaves.")).toHaveCount(0);

  const order = await hub.placeOrder("kape-tayo", "KAPE-0002");
  await page.goto(`/orders/${order.id}`);
  const timeline = page.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText("Warehouse rejected the order: unknown_sku", { timeout: 30_000 });

  await page.goto("/chaos");
  await page.getByRole("button", { name: "Clear all chaos" }).click();
  await expect(page.getByText("None. Everything behaves.")).toBeVisible();

  await page.goto(`/orders/${order.id}`);
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(timeline).toContainText("Warehouse accepted shipment 1", { timeout: 30_000 });
});

test("support can run chaos scenarios but not set chaos by hand", async ({ page }) => {
  await signInAs(page, "support");
  await page.goto("/chaos");
  await expect(page.getByRole("button", { name: "Run Carrier 429 storm" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Apply" })).toHaveCount(0);
});
