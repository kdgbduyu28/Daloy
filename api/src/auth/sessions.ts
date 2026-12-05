import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Tx } from '../db/client.js';
import type { DB, UsersTable } from '../db/schema.js';
import { withScope } from '../db/scope.js';

export type Role = UsersTable['role'];

export interface SessionUser {
  id: string;
  email: string;
  role: Role;
  tenantId: string | null;
}

export const SESSION_COOKIE = 'daloy_session';
export const SESSION_HOURS = 12;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Create a session; returns the raw token (only its hash is stored). */
export async function createSession(tx: Tx, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await tx
    .insertInto('sessions')
    .values({ id: sha256(token), user_id: userId, expires_at: new Date(Date.now() + SESSION_HOURS * 3600_000) })
    .execute();
  return token;
}

export async function resolveSession(db: Kysely<DB>, token: string): Promise<SessionUser | null> {
  return withScope(db, { kind: 'system' }, async (tx) => {
    const row = await tx
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select(['users.id', 'users.email', 'users.role', 'users.tenant_id'])
      .where('sessions.id', '=', sha256(token))
      .where('sessions.expires_at', '>', new Date())
      .executeTakeFirst();
    return row ? { id: row.id, email: row.email, role: row.role, tenantId: row.tenant_id } : null;
  });
}

export async function deleteSession(db: Kysely<DB>, token: string): Promise<void> {
  await withScope(db, { kind: 'system' }, (tx) =>
    tx.deleteFrom('sessions').where('id', '=', sha256(token)).execute(),
  );
}
