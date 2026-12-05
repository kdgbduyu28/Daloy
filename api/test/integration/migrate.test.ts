import { migrate } from '../../src/db/migrate.js';
import { requireEnv } from '../helpers/config.js';

test('migrate is idempotent', async () => {
  const url = requireEnv('TEST_MIGRATION_DATABASE_URL');
  await migrate(url);
  expect(await migrate(url)).toEqual([]);
});
