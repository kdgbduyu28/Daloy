/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // The API's default WEB_ORIGIN is http://localhost:5190.
    port: 5190,
    // Same origin in dev too: Vite forwards /api (and /hooks for the simulators) to the API.
    // The slash matters: a bare "/api" would also swallow the /api-keys page.
    proxy: { "^/api/": { target: process.env.DALOY_API_URL ?? "http://localhost:8030", xfwd: true } },
  },
  test: {
    environment: "jsdom",
    // e2e/ belongs to Playwright.
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test-setup.ts"],
  },
});
