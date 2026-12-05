import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';
import { syncInventory } from '../inventory/sync.js';
import { topologyNames } from '../messaging/topology.js';
import { SECRET_FIELDS } from './connection-actions.js';

const IdParams = Type.Object({ id: Type.Integer({ minimum: 1 }) });

/** Connections (health only, never credentials), alerts and on-demand inventory sync. */
export const opsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const staff = requireRole('admin', 'engineer', 'support');
  const engineers = requireRole('admin', 'engineer');
  const names = topologyNames(app.config.amqpPrefix, app.config.retryDelaysMs.length);

  app.get('/api/connections', { preHandler: staff, schema: { tags: ['connections'] } }, async (req) => {
    const { scope } = authed(req);
    const items = await withScope(db, scope, (tx) =>
      tx
        .selectFrom('connections')
        .leftJoin('tenants', 'tenants.id', 'connections.tenant_id')
        // Never select `secrets`: credentials do not leave the server.
        .select(['connections.id', 'connections.system', 'connections.name', 'connections.tenant_id', 'tenants.name as tenant_name', 'connections.enabled', 'connections.last_success_at', 'connections.last_error', 'connections.last_error_at'])
        .orderBy('connections.system')
        .orderBy('connections.name')
        .execute(),
    );
    return { items: items.map((c) => ({ ...c, secretFields: SECRET_FIELDS[c.system] })) };
  });

  app.get(
    '/api/alerts',
    { preHandler: staff, schema: { tags: ['alerts'], querystring: Type.Object({ open: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }) } },
    async (req) => {
      const { scope } = authed(req);
      const items = await withScope(db, scope, (tx) => {
        let q = tx.selectFrom('alerts').selectAll().orderBy('id', 'desc').limit(req.query.limit ?? 50);
        if (req.query.open) q = q.where('acknowledged_at', 'is', null);
        return q.execute();
      });
      return { items };
    },
  );

  app.post('/api/alerts/:id/ack', { preHandler: staff, schema: { tags: ['alerts'], params: IdParams } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const n = await withScope(db, scope, async (tx) => {
      const r = await tx
        .updateTable('alerts')
        .set({ acknowledged_at: new Date(), acknowledged_by: user.id })
        .where('id', '=', req.params.id)
        .where('acknowledged_at', 'is', null)
        .executeTakeFirst();
      return Number(r.numUpdatedRows);
    });
    return n ? { ok: true } : reply.code(404).send({ error: 'not_found_or_acknowledged' });
  });

  app.post(
    '/api/inventory/sync',
    { preHandler: engineers, schema: { tags: ['inventory'], body: Type.Optional(Type.Object({ tenantId: Type.Optional(Type.String({ format: 'uuid' })) })) } },
    async (req) => {
      const { user, scope } = authed(req);
      const result = await syncInventory({ db, names, secretsKey: app.config.secretsKey }, { tenantId: req.body?.tenantId });
      await withScope(db, scope, (tx) => audit(tx, { actorId: user.id, tenantId: req.body?.tenantId ?? null, action: 'inventory.sync', targetType: 'inventory', targetId: req.body?.tenantId ?? 'all', detail: { ...result } }));
      return result;
    },
  );
};
