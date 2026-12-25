import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, signInAs, test } from "./fixtures.ts";

/** WCAG 2.1 A and AA, as far as a machine can check them. */
async function expectAccessible(page: Page): Promise<void> {
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const found = violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} (${v.help})`));
  expect(found).toEqual([]);
}

// The admin sees every page.
const PAGES = [
  { path: "/", heading: "Overview" },
  { path: "/orders", heading: "Orders" },
  { path: "/stock", heading: "Stock" },
  { path: "/dead-letters", heading: "Dead letters" },
  { path: "/alerts", heading: "Alerts" },
  { path: "/connections", heading: "Connections" },
  { path: "/mappings", heading: "SKU mappings" },
  { path: "/chaos", heading: "Chaos and simulators" },
  { path: "/webhooks", heading: "Webhooks" },
  { path: "/api-keys", heading: "API keys" },
  { path: "/audit", heading: "Audit log" },
  { path: "/users", heading: "Users" },
];

test("the sign-in page is accessible", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Daloy", level: 1 })).toBeVisible();
  await expect(page).toHaveTitle("Sign in · Daloy");
  await expectAccessible(page);
});

for (const { path, heading } of PAGES) {
  test(`${heading} is accessible`, async ({ page }) => {
    await signInAs(page, "admin");
    await page.goto(path);
    await expect(page.getByRole("heading", { name: heading, level: 1, exact: true })).toBeVisible();
    await expect(page).toHaveTitle(`${heading} · Daloy`);
    await expectAccessible(page);
  });
}

test("an order and its messages are accessible", async ({ page, hub }) => {
  const order = await hub.placeOrder("banig-home", "BANIG-0002");
  await signInAs(page, "admin");
  await page.goto(`/orders/${order.id}`);
  await page.getByRole("button", { name: /Show \d+ messages/ }).click();
  await expect(page.getByRole("region", { name: "Messages" })).toBeVisible();
  await expectAccessible(page);
});

test("a dead letter with its likely cause is accessible", async ({ page, hub }) => {
  await hub.breakWarehouse();
  const letter = await hub.deadLetterFor(await hub.placeOrder("kape-tayo", "KAPE-0004"));
  await signInAs(page, "admin");
  await page.goto(`/dead-letters/${letter.id}`);
  const triage = page.getByRole("region", { name: "Likely cause" });
  await triage.getByText(/^Runbook: The partner is down/).click();
  await triage.getByRole("button", { name: "Record the real cause" }).click();
  await expect(triage.getByLabel("Real cause")).toBeVisible();
  await expectAccessible(page);

  await page.goto("/connections");
  await page.getByRole("button", { name: "Why is it failing?" }).first().click();
  await expect(page.getByRole("region", { name: "Likely cause" })).toContainText("From rules");
  await expectAccessible(page);
});

test("orders are accessible on a phone, where the table scrolls sideways", async ({ page, hub }) => {
  await hub.placeOrder("banig-home", "BANIG-0002");
  await page.setViewportSize({ width: 375, height: 812 });
  await signInAs(page, "admin");
  await page.goto("/orders");
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expectAccessible(page);
});

test("the first Tab stop skips the menu", async ({ page }) => {
  await signInAs(page, "support");
  await page.goto("/orders");
  await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
});
