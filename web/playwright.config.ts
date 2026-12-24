import { defineConfig, devices } from "@playwright/test";
import { loadEnv } from "vite";
import { API_KEYS, API_URL, PASSWORD, WEB_URL } from "./e2e/env.ts";

// The same TEST_* services the API's own tests use: from the environment in CI, from api/.env locally.
const test = loadEnv("test", "../api", "TEST_");

/** Everything the API needs, so a local run never picks up the development database or its data. */
const apiEnv = {
  DATABASE_URL: test.TEST_DATABASE_URL ?? "",
  MIGRATION_DATABASE_URL: test.TEST_MIGRATION_DATABASE_URL ?? "",
  AMQP_URL: test.TEST_AMQP_URL ?? "",
  // Its own exchanges and queues, next to the API tests' on the same broker.
  AMQP_PREFIX: "daloy_e2e",
  SESSION_SECRET: "e2e-only-session-secret-".padEnd(40, "x"),
  SEED_PASSWORD: PASSWORD,
  DEMO_API_KEY_KAPE_TAYO: API_KEYS["kape-tayo"],
  DEMO_API_KEY_BANIG_HOME: API_KEYS["banig-home"],
  DEMO_API_KEY_LAKAD: API_KEYS.lakad,
  PORT: new URL(API_URL).port,
  WEB_ORIGIN: WEB_URL,
  DALOY_BASE_URL: API_URL,
  PUBLIC_BASE_URL: API_URL,
  WEBHOOK_ALLOW_PRIVATE: "true",
  DEMO_MODE: "true",
  // A warehouse minute takes a second, and five failed attempts take five: tests wait for real work.
  SIM_SPEED: "60",
  RETRY_DELAYS_MS: "500,1000,1500,2000",
  // Tests place their own orders.
  SIM_GENERATOR: "off",
  LOG_LEVEL: "warn",
};

export default defineConfig({
  testDir: "./e2e",
  // Chaos and the partners are shared by every test: one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: WEB_URL, trace: "retain-on-failure", locale: "en-PH", timezoneId: "Asia/Manila" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "npx tsx src/db/migrate.ts && npx tsx src/db/seed.ts && npx tsx src/main.ts",
      cwd: "../api",
      env: apiEnv,
      url: `${API_URL}/health`,
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: "pipe",
    },
    {
      command: `npx vite --port ${new URL(WEB_URL).port} --strictPort`,
      env: { DALOY_API_URL: API_URL },
      url: WEB_URL,
      timeout: 60_000,
      reuseExistingServer: false,
    },
  ],
});
