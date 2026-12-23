import { expect, signInAs, test } from "./fixtures.ts";

test("a brand sees its own orders and nobody else's", async ({ page, hub }) => {
  const own = await hub.placeOrder("kape-tayo", "KAPE-0001");
  const other = await hub.placeOrder("lakad", "LAKAD-0004");
  await signInAs(page, "client"); // Kape Tayo

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your orders" })).toBeVisible();
  await expect(page.getByRole("link", { name: own.reference })).toBeVisible();
  await expect(page.getByRole("link", { name: other.reference })).toHaveCount(0);

  await page.getByLabel("Search by order number").fill(other.reference);
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByText("No orders match.")).toBeVisible();

  // Knowing the address does not help: the API answers as if the order did not exist.
  await page.goto(`/orders/${other.id}`);
  await expect(page.getByRole("alert")).toHaveText("not found");
  expect((await page.request.get(`/api/orders/${other.id}`)).status()).toBe(404);
});

test("a brand sees its order's progress without Daloy's internals", async ({ page, hub }) => {
  const own = await hub.placeOrder("kape-tayo", "KAPE-0001");
  await signInAs(page, "client");
  await page.goto(`/orders/${own.id}`);
  await expect(page.getByRole("list", { name: "Timeline" })).toContainText(`Order ${own.reference} received`);
  await expect(page.getByRole("heading", { name: "Workflow steps" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link")).toHaveText(["Orders", "Stock", "Webhooks"]);
  await page.goto("/dead-letters");
  await expect(page).toHaveURL("/orders");
});
