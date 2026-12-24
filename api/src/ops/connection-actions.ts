import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { connectionById, markHealth, saveSecrets } from '../connections/store.js';
import * as carrier from '../connectors/carrier.js';
import * as palengke from '../connectors/palengke.js';
import * as shopify from '../connectors/shopify.js';
import * as wms from '../connectors/wms.js';
import type { Tx } from '../db/client.js';
import type { SimSystem } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { checkRules, fieldChoices, savedRules, type FieldSystem } from '../inbound/fields.js';
import { DEFAULT_XSLT, fromSariPurchaseOrder, SAMPLE_PURCHASE_ORDER, sampleOrder } from '../inbound/mapping.js';

/** The credential fields each system has. The UI shows these names; values are write-only. */
export const SECRET_FIELDS: Record<SimSystem, string[]> = {
  shopify: ['accessToken', 'webhookSecret'],
  palengke: ['partnerId', 'partnerKey', 'accessToken', 'refreshToken', 'accessTokenExpiresAt'],
  retailer: ['username', 'password', 'webhookSecret'],
  wms: ['apiKey', 'webhookSecret'],
  carrier: ['apiKey', 'webhookSecret'],
};

const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });
const MAX_XSLT = 50_000;
const FieldsBody = Type.Object({ rules: Type.Record(Type.String({ maxLength: 50 }), Type.Unknown()) });
const hasFields = (s: SimSystem): s is FieldSystem => s === 'shopify' || s === 'palengke';

export const connectionActionRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const key = app.config.secretsKey;
  const engineers = requireRole('admin', 'engineer');

  app.post('/api/connections/:id/test', { preHandler: engineers, schema: { tags: ['connections'], params: IdParams } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const started = Date.now();
    const result = await withScope(db, { kind: 'system' }, async (tx) => {
      const c = await connectionById(tx, key, req.params.id);
      if (!c) return null;
      const sample = { name: 'Test', line1: '12 Mabini St.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1100', country: 'PH' as const };
      try {
        switch (c.system) {
          case 'wms': {
            const t = await tx.selectFrom('tenants').select('wms_client_code').where('wms_client_code', 'is not', null).executeTakeFirst();
            await wms.inventory(c, t?.wms_client_code ?? 'KAPE');
            break;
          }
          case 'carrier': {
            const t = await tx.selectFrom('tenants').select('wms_client_code').where('wms_client_code', 'is not', null).executeTakeFirst();
            await carrier.rates(c, t?.wms_client_code ?? 'KAPE', { weightGrams: 500, lengthCm: 10, widthCm: 10, heightCm: 10 }, sample);
            break;
          }
          case 'shopify':
            await shopify.ordersSince(c, new Date().toISOString(), null);
            break;
          case 'palengke': {
            const now = Math.floor(Date.now() / 1000);
            await palengke.orderList(tx, key, c.id, now - 3600, now, '');
            break;
          }
          case 'retailer':
            return { ok: null, message: 'Sari Retail offers no test call; credentials are checked on the next ship notice.' };
        }
        await markHealth(tx, c.id, null);
        return { ok: true, message: `Answered in ${Date.now() - started} ms` };
      } catch (err) {
        await markHealth(tx, c.id, (err as Error).message);
        return { ok: false, message: (err as Error).message };
      }
    });
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await withScope(db, scope, (tx) => audit(tx, { actorId: user.id, action: 'connection.tested', targetType: 'connection', targetId: req.params.id, detail: { ok: result.ok } }));
    return result;
  });

  app.put(
    '/api/connections/:id/secrets',
    {
      preHandler: engineers,
      schema: { tags: ['connections'], description: 'Write-only: the new values are never returned.', params: IdParams, body: Type.Object({ secrets: Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 500 })) }) },
    },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const r = await withScope(db, { kind: 'system' }, async (tx) => {
        const c = await connectionById(tx, key, req.params.id, { lock: true });
        if (!c) return { code: 404 as const };
        const allowed = SECRET_FIELDS[c.system];
        const bad = Object.keys(req.body.secrets).filter((k) => !allowed.includes(k));
        if (bad.length || Object.keys(req.body.secrets).length === 0) return { code: 400 as const, bad };
        await saveSecrets(tx, key, c.id, { ...c.secrets, ...req.body.secrets });
        return { code: 200 as const, keys: Object.keys(req.body.secrets) };
      });
      if (r.code === 404) return reply.code(404).send({ error: 'not_found' });
      if (r.code === 400) return reply.code(400).send({ error: 'unknown_fields', fields: r.bad });
      await withScope(db, scope, (tx) => audit(tx, { actorId: user.id, action: 'connection.secrets_updated', targetType: 'connection', targetId: req.params.id, detail: { fields: r.keys } }));
      return { ok: true, updated: r.keys };
    },
  );

  app.get('/api/connections/:id/xslt', { preHandler: engineers, schema: { tags: ['mappings'], params: IdParams } }, async (req, reply) => {
    const { scope } = authed(req);
    const c = await withScope(db, scope, (tx) => tx.selectFrom('connections').select(['system', 'config']).where('id', '=', req.params.id).executeTakeFirst());
    if (!c || c.system !== 'retailer') return reply.code(404).send({ error: 'not_found' });
    return { xslt: c.config.xslt || DEFAULT_XSLT, isDefault: !c.config.xslt };
  });

  app.put(
    '/api/connections/:id/xslt',
    { preHandler: engineers, schema: { tags: ['mappings'], params: IdParams, body: Type.Object({ xslt: Type.Union([Type.String({ maxLength: MAX_XSLT }), Type.Null()]) }) } },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const xslt = req.body.xslt?.trim() || null;
      // A broken stylesheet would park every purchase order: prove it maps a known PO first.
      let preview: unknown = null;
      if (xslt) {
        try {
          preview = await fromSariPurchaseOrder(SAMPLE_PURCHASE_ORDER, xslt);
        } catch (err) {
          return reply.code(400).send({ error: 'invalid_xslt', message: (err as Error).message });
        }
      }
      const ok = await withScope(db, scope, async (tx) => {
        const c = await tx.selectFrom('connections').select(['system', 'config', 'tenant_id']).where('id', '=', req.params.id).forUpdate().executeTakeFirst();
        if (!c || c.system !== 'retailer') return false;
        const config = { ...c.config };
        if (xslt) config.xslt = xslt;
        else delete config.xslt;
        await tx.updateTable('connections').set({ config: JSON.stringify(config) }).where('id', '=', req.params.id).execute();
        await audit(tx, { actorId: user.id, tenantId: c.tenant_id, action: xslt ? 'mapping.xslt_saved' : 'mapping.xslt_reset', targetType: 'connection', targetId: req.params.id });
        return true;
      });
      return ok ? { ok: true, isDefault: !xslt, preview } : reply.code(404).send({ error: 'not_found' });
    },
  );

  const fieldConnection = (tx: Tx, id: string, lock = false) => {
    const q = tx.selectFrom('connections').select(['system', 'config', 'tenant_id']).where('id', '=', id);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  };

  app.get('/api/connections/:id/fields', { preHandler: engineers, schema: { tags: ['mappings'], params: IdParams } }, async (req, reply) => {
    const c = await withScope(db, authed(req).scope, (tx) => fieldConnection(tx, req.params.id));
    if (!c || !hasFields(c.system)) return reply.code(404).send({ error: 'not_found' });
    return { ...fieldChoices(c.system), rules: savedRules(c.system, c.config), preview: sampleOrder(c.system, savedRules(c.system, c.config)) };
  });

  app.post(
    '/api/connections/:id/fields/preview',
    { preHandler: engineers, schema: { tags: ['mappings'], description: 'What a made-up order becomes under these rules. Saves nothing.', params: IdParams, body: FieldsBody } },
    async (req, reply) => {
      const c = await withScope(db, authed(req).scope, (tx) => fieldConnection(tx, req.params.id));
      if (!c || !hasFields(c.system)) return reply.code(404).send({ error: 'not_found' });
      const r = checkRules(c.system, req.body.rules);
      return r.ok ? { preview: sampleOrder(c.system, r.rules) } : reply.code(400).send({ error: 'invalid_rules', message: r.message });
    },
  );

  app.put(
    '/api/connections/:id/fields',
    { preHandler: engineers, schema: { tags: ['mappings'], description: 'Applies to orders received from now on.', params: IdParams, body: FieldsBody } },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const r = await withScope(db, scope, async (tx) => {
        const c = await fieldConnection(tx, req.params.id, true);
        if (!c || !hasFields(c.system)) return null;
        const checked = checkRules(c.system, req.body.rules);
        if (!checked.ok) return checked;
        const config = { ...c.config };
        if (Object.keys(checked.rules).length) config.fieldRules = JSON.stringify(checked.rules);
        else delete config.fieldRules;
        await tx.updateTable('connections').set({ config: JSON.stringify(config) }).where('id', '=', req.params.id).execute();
        await audit(tx, { actorId: user.id, tenantId: c.tenant_id, action: 'mapping.fields_saved', targetType: 'connection', targetId: req.params.id, detail: { rules: checked.rules } });
        return { ok: true as const, rules: checked.rules, preview: sampleOrder(c.system, checked.rules) };
      });
      if (!r) return reply.code(404).send({ error: 'not_found' });
      return r.ok ? r : reply.code(400).send({ error: 'invalid_rules', message: r.message });
    },
  );
};
