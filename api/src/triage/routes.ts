import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';
import type { Cause } from './causes.js';
import { REAL_CAUSES } from './causes.js';
import type { TriageModel } from './model.js';
import { triageModel } from './providers.js';
import { askAi, recordCause, triage, TriageError, type Target } from './service.js';

export interface TriageOptions {
  /** Tests pass a fake. Left out: the one in the settings, if any. */
  model?: TriageModel | null;
}

const CauseBody = Type.Object(
  { cause: Type.Union(REAL_CAUSES.map((c) => Type.Literal(c))), note: Type.Optional(Type.String({ maxLength: 500 })) },
  { additionalProperties: false },
);
const DEFAULT_LIMITS = { timeoutMs: 30_000, dailyUsd: 0, dailyCalls: 50 };

/**
 * Why a dead letter or a failing connection failed, and what to do. Suggestions only: nothing here
 * replays, discards or changes a message, an order or a connection.
 */
export const triageRoutes: FastifyPluginAsyncTypebox<TriageOptions> = async (app, opts) => {
  const db = app.db;
  const staff = requireRole('admin', 'engineer', 'support');
  const settings = app.config.triageAi;
  const model = opts.model === undefined ? triageModel(settings) : opts.model;
  const limits = settings ?? DEFAULT_LIMITS;

  const kinds = [
    { path: '/api/triage/dead-letters/:id', params: Type.Object({ id: Type.String({ pattern: '^[1-9][0-9]{0,14}$' }) }), target: (id: string): Target => ({ kind: 'dead_letter', id: Number(id) }) },
    { path: '/api/triage/connections/:id', params: Type.Object({ id: Type.String({ format: 'uuid' }) }), target: (id: string): Target => ({ kind: 'connection', id }) },
  ];

  const answer = async (reply: FastifyReply, fn: () => Promise<object>) => {
    try {
      return { ...(await fn()), aiAvailable: model !== null };
    } catch (err) {
      if (err instanceof TriageError) return reply.code(err.status).send({ error: err.code });
      throw err;
    }
  };
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;

  for (const { path, params, target } of kinds) {
    app.get(path, { preHandler: staff, schema: { tags: ['triage'], params } }, (req, reply) =>
      answer(reply, () => withScope(db, authed(req).scope, (tx) => triage(tx, target(idOf(req))))),
    );

    app.post(`${path}/ai`, { preHandler: staff, schema: { tags: ['triage'], description: 'Ask the configured model for a summary. Sends redacted facts and runbooks only.', params } }, (req, reply) => {
      const { user, scope } = authed(req);
      return answer(reply, () => askAi(db, scope, user, target(idOf(req)), model, limits));
    });

    app.post(`${path}/cause`, { preHandler: staff, schema: { tags: ['triage'], description: 'Record the real cause, so the same failure is recognised next time.', params, body: CauseBody } }, (req, reply) => {
      const { user, scope } = authed(req);
      const { cause, note } = req.body as { cause: Cause; note?: string };
      return answer(reply, () => withScope(db, scope, (tx) => recordCause(tx, user, target(idOf(req)), { cause, note: note?.trim() ?? '' })));
    });
  }
};
