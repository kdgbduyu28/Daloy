import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { buildApp } from '../../src/app.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb, login, sessionCookie } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let ids: SeedIds;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

test('login with the right password sets a session cookie; /me returns the user', async () => {
  const r = await login(app, 'support@pantalan.test');
  expect(r.statusCode).toBe(200);
  const cookie = r.cookies.find((c) => c.name === 'daloy_session')!;
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe('Lax');
  const me = await app.inject({ url: '/api/auth/me', cookies: { daloy_session: cookie.value } });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ email: 'support@pantalan.test', role: 'support', tenantId: null });
});

test('client /me carries its tenant', async () => {
  const cookies = await sessionCookie(app, 'client@kapetayo.test');
  const me = await app.inject({ url: '/api/auth/me', cookies });
  expect(me.json()).toMatchObject({ role: 'client', tenantId: ids.tenants['kape-tayo'] });
});

test('wrong password and unknown email give the same 401', async () => {
  const a = await login(app, 'support@pantalan.test', 'wrong-password');
  const b = await login(app, 'nobody@pantalan.test', 'wrong-password');
  expect([a.statusCode, b.statusCode]).toEqual([401, 401]);
  expect(a.json()).toEqual(b.json());
});

test('email is matched case-insensitively', async () => {
  const r = await login(app, 'Support@Pantalan.TEST');
  expect(r.statusCode).toBe(200);
});

test('/me without a cookie is 401; a forged cookie is 401', async () => {
  expect((await app.inject({ url: '/api/auth/me' })).statusCode).toBe(401);
  const forged = await app.inject({ url: '/api/auth/me', cookies: { daloy_session: 'forged.value' } });
  expect(forged.statusCode).toBe(401);
});

test('logout ends the session', async () => {
  const cookies = await sessionCookie(app, 'admin@pantalan.test');
  const out = await app.inject({ method: 'POST', url: '/api/auth/logout', cookies });
  expect(out.statusCode).toBe(204);
  expect((await app.inject({ url: '/api/auth/me', cookies })).statusCode).toBe(401);
});

test('expired session is rejected', async () => {
  const cookies = await sessionCookie(app, 'admin@pantalan.test');
  await withScope(owner, { kind: 'system' }, (tx) =>
    tx.updateTable('sessions').set({ expires_at: new Date(Date.now() - 1000) }).execute(),
  );
  expect((await app.inject({ url: '/api/auth/me', cookies })).statusCode).toBe(401);
});

test('demo login signs in as the seeded user for a role', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/auth/demo', payload: { role: 'client' } });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toMatchObject({ email: 'client@kapetayo.test', role: 'client' });
});

test('demo login is 404 unless DEMO_MODE', async () => {
  const noDemo = await buildApp({ config: testConfig({ demoMode: false }), db });
  const r = await noDemo.inject({ method: 'POST', url: '/api/auth/demo', payload: { role: 'admin' } });
  expect(r.statusCode).toBe(404);
  await noDemo.close();
});

test('login writes an audit entry', async () => {
  await login(app, 'engineer@pantalan.test');
  const rows = await withScope(db, { kind: 'system' }, (tx) =>
    tx.selectFrom('audit_log').select(['action', 'actor_id']).where('action', '=', 'auth.login').execute(),
  );
  expect(rows).toEqual([{ action: 'auth.login', actor_id: ids.users.engineer }]);
});

test('login body is validated', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'x' } });
  expect(r.statusCode).toBe(400);
});
