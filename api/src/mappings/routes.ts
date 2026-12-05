import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';

const Channel = Type.Union(['*', 'shopify', 'palengke', 'retailer', 'api'].map((c) => Type.Literal(c)));
const Key = Type.Object({
  tenantId: Type.String({ format: 'uuid' }),
  channel: Channel,
  channelSku: Type.String({ minLength: 1, maxLength: 100 }),
});

/** SKU mappings: channel SKU → warehouse SKU, per brand ('*' = every channel). */
export const mappingRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const anyone = requireRole('admin', 'engineer', 'support', 'client');
  const engineers = requireRole('admin', 'engineer');

  app.get(
    '/api/mappings',
    { preHandler: anyone, schema: { tags: ['mappings'], querystring: Type.Object({ tenant: Type.Optional(Type.String({ format: 'uuid' })) }) } },
    async (req) => {
      const { scope } = authed(req);
      const items = await withScope(db, scope, (tx) => {
        let q = tx
          .selectFrom('sku_mappings')
          .select(['tenant_id as tenantId', 'channel', 'channel_sku as channelSku', 'warehouse_sku as warehouseSku'])
          .orderBy('tenant_id')
          .orderBy('channel_sku')
          .orderBy('channel');
        if (req.query.tenant) q = q.where('tenant_id', '=', req.query.tenant);
        return q.execute();
      });
      return { items };
    },
  );

  app.put(
    '/api/mappings',
    { preHandler: engineers, schema: { tags: ['mappings'], body: Type.Intersect([Key, Type.Object({ warehouseSku: Type.String({ minLength: 1, maxLength: 100 }) })]) } },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const b = req.body;
      const ok = await withScope(db, scope, async (tx) => {
        const t = await tx.selectFrom('tenants').select('id').where('id', '=', b.tenantId).executeTakeFirst();
        if (!t) return false;
        await tx
          .insertInto('sku_mappings')
          .values({ tenant_id: b.tenantId, channel: b.channel, channel_sku: b.channelSku.trim(), warehouse_sku: b.warehouseSku.trim() })
          .onConflict((oc) => oc.columns(['tenant_id', 'channel', 'channel_sku']).doUpdateSet({ warehouse_sku: b.warehouseSku.trim() }))
          .execute();
        await audit(tx, { actorId: user.id, tenantId: b.tenantId, action: 'mapping.saved', targetType: 'sku_mapping', targetId: `${b.channel}:${b.channelSku}`, detail: { warehouseSku: b.warehouseSku } });
        return true;
      });
      return ok ? { ok: true } : reply.code(404).send({ error: 'unknown_tenant' });
    },
  );

  app.delete('/api/mappings', { preHandler: engineers, schema: { tags: ['mappings'], body: Key } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const b = req.body;
    const n = await withScope(db, scope, async (tx) => {
      const r = await tx.deleteFrom('sku_mappings').where('tenant_id', '=', b.tenantId).where('channel', '=', b.channel).where('channel_sku', '=', b.channelSku).executeTakeFirst();
      if (r.numDeletedRows) await audit(tx, { actorId: user.id, tenantId: b.tenantId, action: 'mapping.deleted', targetType: 'sku_mapping', targetId: `${b.channel}:${b.channelSku}` });
      return Number(r.numDeletedRows);
    });
    return n ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });
};
