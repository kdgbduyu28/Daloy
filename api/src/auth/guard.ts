import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Scope } from '../db/scope.js';
import { resolveSession, SESSION_COOKIE, type Role, type SessionUser } from './sessions.js';

export type { Role } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
    scope: Scope | null;
  }
}

export function scopeFor(user: SessionUser): Scope {
  return user.role === 'client' && user.tenantId
    ? { kind: 'client', userId: user.id, tenantId: user.tenantId }
    : { kind: 'staff', userId: user.id };
}

/** Read and verify the signed session cookie; returns the raw token or null. */
export function sessionToken(req: FastifyRequest): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const { valid, value } = req.unsignCookie(raw);
  return valid && value ? value : null;
}

/** 401 without a valid session, 403 with a role not in the list. Sets req.user and req.scope. */
export function requireRole(...roles: Role[]): preHandlerAsyncHookHandler {
  return async function guard(req: FastifyRequest, reply: FastifyReply) {
    const token = sessionToken(req);
    const user = token ? await resolveSession(req.server.db, token) : null;
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    if (!roles.includes(user.role)) return reply.code(403).send({ error: 'forbidden' });
    req.user = user;
    req.scope = scopeFor(user);
  };
}

/** For handlers behind requireRole: the user and scope are always set there. */
export function authed(req: FastifyRequest): { user: SessionUser; scope: Scope } {
  if (!req.user || !req.scope) throw new Error('route is missing requireRole()');
  return { user: req.user, scope: req.scope };
}
