import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply } from 'fastify';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';
import {
  DeadLetterError,
  discardDeadLetter,
  getDeadLetter,
  listDeadLetters,
  replayDeadLetter,
} from './service.js';

const Status = Type.Union([Type.Literal('open'), Type.Literal('replayed'), Type.Literal('discarded')]);
const IdParams = Type.Object({ id: Type.Integer({ minimum: 1 }) });
const ErrorBody = Type.Object({ error: Type.String() });

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof DeadLetterError) return reply.code(err.status).send({ error: err.code });
  throw err;
}

export const deadLetterRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const staffOnly = requireRole('admin', 'engineer', 'support');

  app.get(
    '/api/dead-letters',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['dead letters'],
        querystring: Type.Object({
          status: Type.Optional(Status),
          queue: Type.Optional(Type.String({ maxLength: 200 })),
          tenant: Type.Optional(Type.String({ format: 'uuid' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          before: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
      },
    },
    async (req) => {
      const { scope } = authed(req);
      const q = req.query;
      const items = await withScope(db, scope, (tx) =>
        listDeadLetters(tx, { status: q.status, queue: q.queue, tenantId: q.tenant, limit: q.limit, before: q.before }),
      );
      return { items };
    },
  );

  app.get(
    '/api/dead-letters/:id',
    { preHandler: staffOnly, schema: { tags: ['dead letters'], params: IdParams, response: { 404: ErrorBody } } },
    async (req, reply) => {
      const { scope } = authed(req);
      const dl = await withScope(db, scope, (tx) => getDeadLetter(tx, req.params.id));
      if (!dl) return reply.code(404).send({ error: 'not_found' });
      return dl;
    },
  );

  app.post(
    '/api/dead-letters/:id/replay',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['dead letters'],
        description: 'Replay as is, or with an edited payload (engineer and admin only).',
        params: IdParams,
        body: Type.Object({ payload: Type.Optional(Type.Unknown()) }),
        response: { 202: Type.Object({ messageId: Type.String() }), 403: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const body = (req.body ?? {}) as { payload?: unknown };
      try {
        const result = await withScope(db, scope, (tx) =>
          'payload' in body
            ? replayDeadLetter(tx, req.params.id, user, body.payload)
            : replayDeadLetter(tx, req.params.id, user),
        );
        return reply.code(202).send(result);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/api/dead-letters/:id/discard',
    {
      preHandler: staffOnly,
      schema: {
        tags: ['dead letters'],
        params: IdParams,
        body: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 500 }) }),
        response: { 204: Type.Null(), 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const reason = req.body.reason.trim();
      if (!reason) return reply.code(400).send({ error: 'reason_required' });
      try {
        await withScope(db, scope, (tx) => discardDeadLetter(tx, req.params.id, user, reason));
        return reply.code(204).send(null);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
};
