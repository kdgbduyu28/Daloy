import { buildApp } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';

test('GET /health', async () => {
  const app = await buildApp({ config: testConfig() });
  const r = await app.inject({ url: '/health' });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({ ok: true, commit: 'dev' });
  await app.close();
});

test('echoes x-correlation-id, or generates a uuid', async () => {
  const app = await buildApp({ config: testConfig() });
  const a = await app.inject({ url: '/health', headers: { 'x-correlation-id': 'abc' } });
  expect(a.headers['x-correlation-id']).toBe('abc');
  const b = await app.inject({ url: '/health' });
  expect(b.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  await app.close();
});

test('an over-long correlation id is replaced, not echoed', async () => {
  const app = await buildApp({ config: testConfig() });
  const r = await app.inject({ url: '/health', headers: { 'x-correlation-id': 'x'.repeat(500) } });
  expect(r.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  await app.close();
});

test('OpenAPI document is served', async () => {
  const app = await buildApp({ config: testConfig() });
  await app.ready();
  const doc = app.swagger() as { openapi: string; info: { title: string } };
  expect(doc.openapi).toMatch(/^3\./);
  expect(doc.info.title).toBe('Daloy public API');
  await app.close();
});
