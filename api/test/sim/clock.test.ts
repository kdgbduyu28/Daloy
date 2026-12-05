import type { Kysely } from 'kysely';
import { loadSimConfig } from '../../src/sim/config.js';
import { runSimTicks, startSimClock, type Tick } from '../../src/sim/clock.js';
import type { DB } from '../../src/db/schema.js';
import { buildApp } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb } from '../helpers/db.js';

const cfg = loadSimConfig({});
const fakeDb = {} as Kysely<DB>;

test('an error in one tick does not stop the ticks after it', async () => {
  const ran: string[] = [];
  const errors: string[] = [];
  const ticks: [string, Tick][] = [
    ['wms', async () => { throw new Error('boom'); }],
    ['webhooks', async () => void ran.push('webhooks')],
  ];
  await runSimTicks(fakeDb, cfg, new Date(), ticks, (name) => errors.push(name));
  expect(ran).toEqual(['webhooks']);
  expect(errors).toEqual(['wms']);
});

test('the clock runs ticks on its interval and stop() waits for the pass in flight', async () => {
  let passes = 0;
  const clock = startSimClock(fakeDb, cfg, { intervalMs: 20, ticks: [['t', async () => { passes++; await new Promise((r) => setTimeout(r, 30)); }]] });
  await new Promise((r) => setTimeout(r, 150));
  await clock.stop();
  const after = passes;
  await new Promise((r) => setTimeout(r, 100));
  expect(after).toBeGreaterThanOrEqual(2);
  expect(passes).toBe(after);
});

test('SIM_ENABLED=false → no /sim routes', async () => {
  const db = appDb();
  const base = testConfig();
  const app = await buildApp({ config: { ...base, sim: { ...base.sim, enabled: false } }, db });
  expect((await app.inject({ url: '/sim/wms/v1/inventory?clientCode=KAPE' })).statusCode).toBe(404);
  expect((await app.inject({ url: '/api/sim/status' })).statusCode).toBe(404);
  await app.close();
  await db.destroy();
});

test('SIM_SPEED and SIM_GENERATOR are validated', () => {
  expect(() => loadSimConfig({ SIM_SPEED: '0' })).toThrow('SIM_SPEED');
  expect(() => loadSimConfig({ SIM_GENERATOR: 'maybe' })).toThrow('SIM_GENERATOR');
  expect(loadSimConfig({ DALOY_BASE_URL: 'https://x.test/' }).daloyBaseUrl).toBe('https://x.test');
});
