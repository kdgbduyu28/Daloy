import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { createDb } from '../../src/db/client.js';
import type { DB } from '../../src/db/schema.js';
import { appWithDb } from '../helpers/app.js';
import { requireEnv } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { simAccount } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(() => resetAndSeed(owner, db));
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

// Consumers hold a connection while they call a partner; when the partner is a simulator in the
// same process, it must not need a connection from that same, already busy pool.
test('the simulators answer while the main pool is exhausted', async () => {
  const main = createDb(requireEnv('TEST_DATABASE_URL'), 1);
  const app = await appWithDb(main, { simDb: db });
  const key = (await simAccount(db, 'wms')).credentials.apiKey!;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  // Take the main pool's only connection and keep it, as a consumer waiting on a partner would.
  const holder = main.transaction().execute(async (tx) => {
    await sql`select 1`.execute(tx);
    await held;
  });
  try {
    const res = await Promise.race([
      app.inject({ url: '/sim/wms/v1/inventory?clientCode=KAPE', headers: { 'x-api-key': key } }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('simulator waited on the main pool')), 3000)),
    ]);
    expect(res.statusCode).toBe(200);
  } finally {
    release();
    await holder;
    await app.close();
    await main.destroy();
  }
});
