import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';

export interface QueueDepth {
  name: string;
  messages: number;
  consumers: number;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Set by main.ts once the broker is up; tests and broker-less runs leave it null. */
    queueDepths: (() => Promise<QueueDepth[]>) | null;
  }
}

/** Read models for the dashboard: overview, audit, users, tenants, stock. */
export const dashboardRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const anyone = requireRole('admin', 'engineer', 'support', 'client');
  const staff = requireRole('admin', 'engineer', 'support');
  const engineers = requireRole('admin', 'engineer');
  const admins = requireRole('admin');

  app.get('/api/overview', { preHandler: staff, schema: { tags: ['dashboard'] } }, async (req) => {
    const { scope } = authed(req);
    const data = await withScope(db, scope, async (tx) => {
      const hours = await sql<{ hour: Date; received: number; shipped: number }>`
        with h as (select generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour') as hour)
        select h.hour,
          (select count(*)::int from orders o where o.received_at >= h.hour and o.received_at < h.hour + interval '1 hour') as received,
          (select count(*)::int from order_timeline t where t.kind = 'shipped' and t.at >= h.hour and t.at < h.hour + interval '1 hour') as shipped
        from h order by h.hour`.execute(tx);
      const byStatus = await tx
        .selectFrom('orders')
        .select(['status', sql<number>`count(*)::int`.as('n')])
        .where('received_at', '>', sql<Date>`now() - interval '7 days'`)
        .groupBy('status')
        .execute();
      const messages = await tx
        .selectFrom('message_events')
        .select(['event', sql<number>`count(*)::int`.as('n')])
        .where('at', '>', sql<Date>`now() - interval '24 hours'`)
        .where('event', 'in', ['consumed', 'retried', 'parked'])
        .groupBy('event')
        .execute();
      const openDeadLetters = await tx.selectFrom('dead_letters').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'open').executeTakeFirstOrThrow();
      const openAlerts = await tx.selectFrom('alerts').select(sql<number>`count(*)::int`.as('n')).where('acknowledged_at', 'is', null).executeTakeFirstOrThrow();
      const connections = await tx
        .selectFrom('connections')
        .leftJoin('tenants', 'tenants.id', 'connections.tenant_id')
        .select(['connections.id', 'connections.system', 'connections.name', 'tenants.name as tenantName', 'connections.last_success_at as lastSuccessAt', 'connections.last_error as lastError', 'connections.last_error_at as lastErrorAt'])
        .orderBy('connections.system')
        .execute();
      return { hours: hours.rows, byStatus, messages, openDeadLetters: openDeadLetters.n, openAlerts: openAlerts.n, connections };
    });
    const count = (e: string) => data.messages.find((m) => m.event === e)?.n ?? 0;
    let queues: QueueDepth[] | null = null;
    if (app.queueDepths) queues = await app.queueDepths().catch(() => null);
    return {
      hours: data.hours,
      byStatus: Object.fromEntries(data.byStatus.map((s) => [s.status, s.n])),
      messages24h: { consumed: count('consumed'), retried: count('retried'), parked: count('parked') },
      failureRate: count('consumed') + count('parked') ? count('parked') / (count('consumed') + count('parked')) : 0,
      openDeadLetters: data.openDeadLetters,
      openAlerts: data.openAlerts,
      connections: data.connections,
      queues,
    };
  });

  app.get(
    '/api/audit',
    { preHandler: engineers, schema: { tags: ['audit'], querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), before: Type.Optional(Type.Integer({ minimum: 1 })) }) } },
    async (req) => {
      const { scope } = authed(req);
      const items = await withScope(db, scope, (tx) => {
        let q = tx
          .selectFrom('audit_log')
          .leftJoin('users', 'users.id', 'audit_log.actor_id')
          .select(['audit_log.id', 'audit_log.at', 'audit_log.action', 'audit_log.target_type as targetType', 'audit_log.target_id as targetId', 'audit_log.tenant_id as tenantId', 'audit_log.detail', 'users.email as actor'])
          .orderBy('audit_log.id', 'desc')
          .limit(req.query.limit ?? 50);
        if (req.query.before) q = q.where('audit_log.id', '<', req.query.before);
        return q.execute();
      });
      return { items };
    },
  );

  app.get('/api/users', { preHandler: admins, schema: { tags: ['users'] } }, async (req) => {
    const { scope } = authed(req);
    const items = await withScope(db, scope, (tx) =>
      tx
        .selectFrom('users')
        .leftJoin('tenants', 'tenants.id', 'users.tenant_id')
        // Never the password hash.
        .select(['users.id', 'users.email', 'users.role', 'users.tenant_id as tenantId', 'tenants.name as tenantName', 'users.created_at as createdAt'])
        .orderBy('users.role')
        .orderBy('users.email')
        .execute(),
    );
    return { items };
  });

  app.get('/api/tenants', { preHandler: anyone, schema: { tags: ['tenants'] } }, async (req) => {
    const { scope } = authed(req);
    const items = await withScope(db, scope, (tx) => tx.selectFrom('tenants').select(['id', 'slug', 'name', 'wms_client_code as wmsClientCode', ...(scope.kind === 'client' ? [] : (['ship_within_hours as shipWithinHours'] as const))]).orderBy('name').execute());
    return { items };
  });

  app.put(
    '/api/tenants/:id/ship-within',
    {
      preHandler: engineers,
      schema: {
        tags: ['tenants'],
        description: 'Hours from receiving an order to shipping it. Orders already received keep their time.',
        params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
        body: Type.Object({ hours: Type.Integer({ minimum: 1, maximum: 720 }) }),
      },
    },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const ok = await withScope(db, scope, async (tx) => {
        const r = await tx.updateTable('tenants').set({ ship_within_hours: req.body.hours }).where('id', '=', req.params.id).returning('id').executeTakeFirst();
        if (r) await audit(tx, { actorId: user.id, tenantId: r.id, action: 'tenant.ship_within_saved', targetType: 'tenant', targetId: r.id, detail: { hours: req.body.hours } });
        return !!r;
      });
      return ok ? { ok: true } : reply.code(404).send({ error: 'not_found' });
    },
  );

  app.get(
    '/api/inventory',
    { preHandler: anyone, schema: { tags: ['inventory'], querystring: Type.Object({ tenant: Type.Optional(Type.String({ format: 'uuid' })) }) } },
    async (req) => {
      const { scope } = authed(req);
      const items = await withScope(db, scope, (tx) => {
        let q = tx
          .selectFrom('inventory_levels')
          .select(['tenant_id as tenantId', 'warehouse_sku as warehouseSku', 'on_hand as onHand', 'reserved', 'safety_buffer as safetyBuffer', 'updated_at as updatedAt'])
          .orderBy('warehouse_sku');
        if (req.query.tenant) q = q.where('tenant_id', '=', req.query.tenant);
        return q.execute();
      });
      return { items: items.map((i) => ({ ...i, available: Math.max(0, i.onHand - i.reserved - i.safetyBuffer) })) };
    },
  );

  app.get('/api/sim/accounts', { preHandler: engineers, schema: { tags: ['simulators'] } }, async () => {
    // The chaos panel targets simulator accounts; their credentials stay in the simulator.
    const items = await db.selectFrom('sim.accounts').select(['id', 'system', 'tenant_slug as tenantSlug', 'name']).orderBy('system').orderBy('name').execute();
    return { items };
  });
};
