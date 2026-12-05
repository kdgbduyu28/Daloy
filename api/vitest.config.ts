import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globals: true,
    // Load api/.env (all keys, not just VITE_*) so TEST_* URLs reach the tests.
    env: loadEnv('test', process.cwd(), ''),
    globalSetup: ['test/global-setup.ts'],
    // Integration tests share one database and broker; run files one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
