import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';
import { clearChaos, listChaos, MAX_CHAOS_TTL_SECONDS, setChaos } from './chaos.js';
import { heartbeat } from './generator.js';
import type { SimPluginOptions } from './index.js';
import { isScenario, listScenarios, runScenario } from './scenarios.js';
import { webhookCounts } from './webhooks.js';

const System = Type.Union([
  Type.Literal('shopify'),
  Type.Literal('palengke'),
  Type.Literal('retailer'),
  Type.Literal('wms'),
  Type.Literal('carrier'),
]);
const Rate = Type.Number({ minimum: 0, maximum: 1 });
const Settings = Type.Object(
  {
    latencyMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000 })),
    errorRate: Type.Optional(Rate),
    rateLimitStorm: Type.Optional(Type.Boolean()),
    timeoutRate: Type.Optional(Rate),
    malformedRate: Type.Optional(Rate),
    duplicateWebhookRate: Type.Optional(Rate),
    outOfOrderWebhooks: Type.Optional(Type.Boolean()),
    expiredTokens: Type.Optional(Type.Boolean()),
    partialShipmentRate: Type.Optional(Rate),
    rejectSkus: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 50 })),
    cancelAfterPacking: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/** Staff controls for the simulators: chaos, scenarios, the demo generator's heartbeat and status. */
export const simAdminRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, opts) => {
  const { db, config } = opts;
  const engineers = requireRole('admin', 'engineer');
  const staff = requireRole('admin', 'engineer', 'support');
  const anyone = requireRole('admin', 'engineer', 'support', 'client');

  app.get('/api/sim/chaos', { preHandler: engineers, schema: { tags: ['simulators'] } }, async () => ({ items: await listChaos(db) }));

  app.put(
    '/api/sim/chaos',
    {
      preHandler: engineers,
      schema: {
        tags: ['simulators'],
        body: Type.Object({
          system: System,
          accountId: Type.Optional(Type.Union([Type.String({ format: 'uuid' }), Type.Null()])),
          settings: Settings,
          ttlSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CHAOS_TTL_SECONDS })),
        }),
      },
    },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const { system, settings, ttlSeconds = 600 } = req.body;
      const accountId = req.body.accountId ?? null;
      const global = system === 'wms' || system === 'carrier';
      if (global && accountId) return reply.code(400).send({ error: 'global_system' });
      if (!global && !accountId) return reply.code(400).send({ error: 'account_required' });
      if (accountId) {
        const a = await db.selectFrom('sim.accounts').select('system').where('id', '=', accountId).executeTakeFirst();
        if (!a || a.system !== system) return reply.code(400).send({ error: 'unknown_account' });
      }
      const expiresAt = await withScope(db, scope, async (tx) => {
        const at = await setChaos(tx, system, accountId, settings, ttlSeconds);
        await audit(tx, { actorId: user.id, action: 'sim.chaos_set', targetType: 'sim', targetId: system, detail: { accountId, settings, ttlSeconds } });
        return at;
      });
      return { system, accountId, settings, expiresAt: expiresAt.toISOString() };
    },
  );

  app.delete('/api/sim/chaos', { preHandler: engineers, schema: { tags: ['simulators'] } }, async (req, reply) => {
    const { user, scope } = authed(req);
    await withScope(db, scope, async (tx) => {
      await clearChaos(tx);
      await audit(tx, { actorId: user.id, action: 'sim.chaos_cleared', targetType: 'sim' });
    });
    return reply.code(204).send();
  });

  app.get('/api/sim/scenarios', { preHandler: staff, schema: { tags: ['simulators'] } }, async () => ({ items: listScenarios() }));

  app.post(
    '/api/sim/scenarios/:name',
    { preHandler: staff, schema: { tags: ['simulators'], params: Type.Object({ name: Type.String({ maxLength: 50 }) }) } },
    async (req, reply) => {
      const { user } = authed(req);
      if (!isScenario(req.params.name)) return reply.code(404).send({ error: 'unknown_scenario' });
      return reply.code(202).send({ scenario: req.params.name, ...(await runScenario(db, req.params.name, user)) });
    },
  );

  app.post('/api/sim/heartbeat', { preHandler: anyone, schema: { tags: ['simulators'] } }, async (_req, reply) => {
    await heartbeat(db);
    return reply.code(204).send();
  });

  app.get('/api/sim/status', { preHandler: staff, schema: { tags: ['simulators'] } }, async () => {
    const state = await db.selectFrom('sim.generator_state').selectAll().where('id', '=', 1).executeTakeFirst();
    const runs = await db
      .selectFrom('sim.scenario_runs')
      .select(['scenario', 'started_at as startedAt', 'ends_at as endsAt'])
      .where('ends_at', '>', sql<Date>`now()`)
      .orderBy('id', 'desc')
      .execute();
    return {
      generator: config.generator,
      speed: config.speed,
      lastOrderAt: state?.last_order_at ?? null,
      lastHeartbeatAt: state?.last_heartbeat_at ?? null,
      webhooks: await webhookCounts(db),
      chaos: await listChaos(db),
      scenarios: runs,
    };
  });
};
