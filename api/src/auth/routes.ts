import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply } from 'fastify';
import { audit } from '../audit.js';
import { withScope } from '../db/scope.js';
import { requireRole, sessionToken } from './guard.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createSession, deleteSession, SESSION_COOKIE, SESSION_HOURS, type SessionUser } from './sessions.js';

const SessionUserSchema = Type.Object({
  id: Type.String(),
  email: Type.String(),
  role: Type.Union([Type.Literal('admin'), Type.Literal('engineer'), Type.Literal('support'), Type.Literal('client')]),
  tenantId: Type.Union([Type.String(), Type.Null()]),
});

const DEMO_EMAILS = {
  admin: 'admin@pantalan.test',
  engineer: 'engineer@pantalan.test',
  support: 'support@pantalan.test',
  client: 'client@kapetayo.test',
} as const;

// Verified against when the email is unknown, so a wrong email costs the same time as a wrong password.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword('not-a-real-password-for-timing'));

export const authRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const secure = app.config.webOrigin.startsWith('https://');

  async function startSession(reply: FastifyReply, user: SessionUser, action: string): Promise<SessionUser> {
    const token = await withScope(db, { kind: 'system' }, async (tx) => {
      const t = await createSession(tx, user.id);
      await audit(tx, { actorId: user.id, tenantId: user.tenantId, action, targetType: 'user', targetId: user.id });
      return t;
    });
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      signed: true,
      maxAge: SESSION_HOURS * 3600,
    });
    return user;
  }

  async function findUser(email: string) {
    return withScope(db, { kind: 'system' }, (tx) =>
      tx
        .selectFrom('users')
        .select(['id', 'email', 'role', 'tenant_id', 'password_hash'])
        .where('email', '=', email)
        .executeTakeFirst(),
    );
  }

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        body: Type.Object({
          email: Type.String({ minLength: 3, maxLength: 254 }),
          password: Type.String({ minLength: 1, maxLength: 200 }),
        }),
        response: { 200: SessionUserSchema, 401: Type.Object({ error: Type.String() }) },
      },
    },
    async (req, reply) => {
      const row = await findUser(req.body.email);
      const ok = await verifyPassword(row?.password_hash ?? (await getDummyHash()), req.body.password);
      if (!row || !ok) return reply.code(401).send({ error: 'invalid_credentials' });
      return startSession(reply, { id: row.id, email: row.email, role: row.role, tenantId: row.tenant_id }, 'auth.login');
    },
  );

  app.post(
    '/api/auth/demo',
    {
      schema: {
        tags: ['auth'],
        body: Type.Object({
          role: Type.Union([Type.Literal('admin'), Type.Literal('engineer'), Type.Literal('support'), Type.Literal('client')]),
        }),
        response: { 200: SessionUserSchema, 404: Type.Object({ error: Type.String() }) },
      },
    },
    async (req, reply) => {
      if (!app.config.demoMode) return reply.code(404).send({ error: 'not_found' });
      const row = await findUser(DEMO_EMAILS[req.body.role]);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      return startSession(reply, { id: row.id, email: row.email, role: row.role, tenantId: row.tenant_id }, 'auth.demo_login');
    },
  );

  app.post('/api/auth/logout', { schema: { tags: ['auth'] } }, async (req, reply) => {
    const token = sessionToken(req);
    if (token) await deleteSession(db, token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get(
    '/api/auth/me',
    {
      preHandler: requireRole('admin', 'engineer', 'support', 'client'),
      schema: { tags: ['auth'], response: { 200: SessionUserSchema } },
    },
    async (req) => req.user!,
  );
};
