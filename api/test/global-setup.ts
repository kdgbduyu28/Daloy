import { loadEnv } from 'vite';
import { migrate } from '../src/db/migrate.js';

/** Migrate the test database once per run. Unit-only runs without a database skip this. */
export default async function setup(): Promise<void> {
  const env = { ...loadEnv('test', process.cwd(), ''), ...process.env };
  const url = env.TEST_MIGRATION_DATABASE_URL;
  if (!url) return;
  await migrate(url);
}
