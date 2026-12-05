import { start } from '../../src/main.js';
import { testPrefix } from '../helpers/broker.js';
import { testConfig } from '../helpers/config.js';

test('start serves /health and stop shuts down cleanly', async () => {
  const s = await start({ ...testConfig(), port: 0, amqpPrefix: testPrefix() });
  const r = await s.app.inject({ url: '/health' });
  expect(r.statusCode).toBe(200);
  await expect(s.stop()).resolves.toBeUndefined();
});
