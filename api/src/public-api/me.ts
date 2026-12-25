import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { withScope } from '../db/scope.js';
import { apiCaller, SECURITY } from './common.js';
import { ErrorSchema } from './orders.js';

export const publicMeRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;

  app.get(
    '/me',
    {
      schema: {
        tags: ['account'],
        summary: 'The brand this API key belongs to',
        description: 'Changes nothing: use it to test a key.',
        security: SECURITY,
        response: {
          200: Type.Object({
            brand: Type.Object({ id: Type.String({ format: 'uuid' }), slug: Type.String(), name: Type.String() }),
            apiKey: Type.Object({ id: Type.String({ format: 'uuid' }), name: Type.String() }),
          }),
          401: ErrorSchema,
        },
      },
    },
    async (req) => {
      const { keyId, tenantId } = apiCaller(req);
      // As system: clients cannot read api_keys. Both rows are named by the authenticated key.
      return withScope(db, { kind: 'system' }, async (tx) => ({
        brand: await tx.selectFrom('tenants').select(['id', 'slug', 'name']).where('id', '=', tenantId).executeTakeFirstOrThrow(),
        apiKey: await tx.selectFrom('api_keys').select(['id', 'name']).where('id', '=', keyId).executeTakeFirstOrThrow(),
      }));
    },
  );
};
