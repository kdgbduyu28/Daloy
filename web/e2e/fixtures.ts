import { randomUUID } from "node:crypto";
import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import type { DeadLetterSummary, Role } from "../src/api/types.ts";
import { API_KEYS, API_URL, WEB_URL, type Brand } from "./env.ts";

export interface PlacedOrder {
  id: string;
  reference: string;
}

/** Work a test needs done but is not about, through the same API the dashboard and the brands use. */
export class Hub {
  constructor(
    private readonly engineer: APIRequestContext,
    private readonly brands: APIRequestContext,
  ) {}

  /** A brand places an order through /v1. */
  async placeOrder(brand: Brand, sku: string): Promise<PlacedOrder> {
    const reference = `E2E-${randomUUID().slice(0, 8).toUpperCase()}`;
    const r = await this.brands.post("/v1/orders", {
      headers: { authorization: `Bearer ${API_KEYS[brand]}`, "idempotency-key": reference },
      data: {
        reference,
        customer: { name: "Cafe Uno" },
        shipTo: { name: "Cafe Uno", line1: "5 Katipunan Ave.", city: "Quezon City", province: "Metro Manila", postalCode: "1108", country: "PH" },
        lines: [{ sku, qty: 1, unitPriceMinor: 40000 }],
        currency: "PHP",
      },
    });
    expect(r.status(), await r.text()).toBe(201);
    return { id: ((await r.json()) as { id: string }).id, reference };
  }

  async breakWarehouse(): Promise<void> {
    const r = await this.engineer.put("/api/sim/chaos", { data: { system: "wms", settings: { errorRate: 1 }, ttlSeconds: 300 } });
    expect(r.ok(), await r.text()).toBe(true);
  }

  async clearChaos(): Promise<void> {
    expect((await this.engineer.delete("/api/sim/chaos")).ok()).toBe(true);
  }

  /** Wait until every retry of the order's message has failed and it is parked. */
  async deadLetterFor(order: PlacedOrder): Promise<DeadLetterSummary> {
    let found: DeadLetterSummary | undefined;
    await expect
      .poll(
        async () => {
          const r = await this.engineer.get("/api/dead-letters?status=open&limit=200");
          const { items } = (await r.json()) as { items: DeadLetterSummary[] };
          found = items.find((d) => d.correlationId === order.id);
          return !!found;
        },
        { message: `a dead letter for ${order.reference}`, timeout: 45_000 },
      )
      .toBe(true);
    return found!;
  }
}

export const test = base.extend<{ hub: Hub }>({
  hub: async ({ playwright }, use) => {
    const engineer = await playwright.request.newContext({ baseURL: WEB_URL });
    const brands = await playwright.request.newContext({ baseURL: API_URL });
    expect((await engineer.post("/api/auth/demo", { data: { role: "engineer" } })).ok()).toBe(true);
    const hub = new Hub(engineer, brands);
    await hub.clearChaos();
    await use(hub);
    // Whatever the test broke is mended, even if it failed half way.
    await hub.clearChaos();
    await engineer.dispose();
    await brands.dispose();
  },
});

/** Start a page already signed in as a demo account (sign-in.spec.ts covers the form and buttons). */
export async function signInAs(page: Page, role: Role): Promise<void> {
  const r = await page.request.post("/api/auth/demo", { data: { role } });
  expect(r.ok(), await r.text()).toBe(true);
}

export { expect };
