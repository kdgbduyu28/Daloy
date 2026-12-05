import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { buildApp, type AppDeps } from '../../src/app.js';
import type { DB } from '../../src/db/schema.js';
import { testConfig } from './config.js';
import { TEST_PASSWORD } from './db.js';

export async function appWithDb(db: Kysely<DB>, extra: Partial<AppDeps> = {}): Promise<FastifyInstance> {
  const app = await buildApp({ config: testConfig(), db, ...extra });
  await app.ready();
  return app;
}

export async function login(app: FastifyInstance, email: string, password = TEST_PASSWORD) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
}

/** Sign in and return the cookie map to pass to later inject() calls. */
export async function sessionCookie(app: FastifyInstance, email: string): Promise<Record<string, string>> {
  const r = await login(app, email);
  if (r.statusCode !== 200) throw new Error(`login failed for ${email}: ${r.statusCode} ${r.body}`);
  const c = r.cookies.find((x) => x.name === 'daloy_session');
  if (!c) throw new Error('no session cookie');
  return { daloy_session: c.value };
}
