import { loadConfig, type Config } from '../../src/config.js';

/** Config for tests: real TEST_* URLs when set, harmless placeholders otherwise. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const c = loadConfig({
    DATABASE_URL: env.TEST_DATABASE_URL ?? 'postgres://unused',
    MIGRATION_DATABASE_URL: env.TEST_MIGRATION_DATABASE_URL ?? 'postgres://unused',
    AMQP_URL: env.TEST_AMQP_URL ?? 'amqp://unused',
    SESSION_SECRET: 'test-secret-'.padEnd(40, 'x'),
    DEMO_MODE: 'true',
    WEBHOOK_ALLOW_PRIVATE: 'true',
  });
  return { ...c, ...overrides };
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set to run integration tests (see api/.env.example)`);
  return v;
}
