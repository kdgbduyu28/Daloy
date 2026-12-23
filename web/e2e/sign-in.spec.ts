import { PASSWORD } from "./env.ts";
import { expect, test } from "./fixtures.ts";

test("staff sign in with a password, and out again", async ({ page }) => {
  await page.goto("/dead-letters");
  await expect(page).toHaveURL("/login");

  await page.getByLabel("Email").fill("support@pantalan.test");
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong email or password.");

  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.getByText("support@pantalan.test")).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/login");
});

test("a demo button signs in with that role's menu", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: /Sign in as Engineer/ }).click();
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Audit" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Users" })).toHaveCount(0);
});
