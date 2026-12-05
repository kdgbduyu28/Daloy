import { randomBytes, randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { accountByCredential, type SimAccount } from '../accounts.js';
import { registerChaos } from '../chaos.js';
import { tokenBucket } from '../rate-limit.js';
import { safeEqual } from '../signing.js';
import type { SimPluginOptions } from '../index.js';
import { palengkeSign, refreshPalengkeTokens, toPalengkeDetail } from './store.js';

const PREFIX = '/sim/palengke';
const MAX_RANGE_SECONDS = 15 * 86400;
const TIMESTAMP_SKEW_SECONDS = 300;

const ok = (response: unknown) => ({ request_id: randomUUID(), error: '', message: '', response });
const fail = (reply: FastifyReply, status: number, error: string, message: string) =>
  reply.code(status).send({ request_id: randomUUID(), error, message });

const CommonQuery = Type.Object({
  partner_id: Type.String({ minLength: 1 }),
  timestamp: Type.Integer(),
  sign: Type.String({ minLength: 1 }),
  shop_id: Type.String({ minLength: 1 }),
  access_token: Type.String({ minLength: 1 }),
});

/** Palengke Marketplace (fictional Shopee-like marketplace) Open API v2 simulator. */
export const palengkeRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, opts) => {
  const { db } = opts;
  const accountOf = new WeakMap<object, SimAccount>();
  const signPath = (req: FastifyRequest) => req.routeOptions.url!.slice(PREFIX.length);

  registerChaos(app, db, 'palengke', async (req) => {
    const shopId = (req.query as { shop_id?: string }).shop_id;
    if (!shopId) return null;
    const account = await accountByCredential(db, 'palengke', 'shopId', shopId);
    if (account) accountOf.set(req, account);
    return account?.id ?? null;
  }, opts.chaos);

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  /** Shop-level calls: partner, timestamp, signature, access token, then rate limit. */
  async function verifyShopCall(req: FastifyRequest, reply: FastifyReply) {
    const q = req.query as { partner_id: string; timestamp: number; sign: string; shop_id: string; access_token: string };
    const account = accountOf.get(req);
    if (!account) return fail(reply, 403, 'invalid_shop_id', 'No shop with this shop_id');
    const c = account.credentials;
    if (q.partner_id !== c.partnerId) return fail(reply, 403, 'invalid_partner_id', 'partner_id does not own this shop');
    if (Math.abs(nowSeconds() - q.timestamp) > TIMESTAMP_SKEW_SECONDS) {
      return fail(reply, 403, 'invalid_timestamp', 'timestamp is more than 300 seconds from server time');
    }
    const expected = palengkeSign(c.partnerKey!, c.partnerId!, signPath(req), q.timestamp, q.access_token, q.shop_id);
    if (!safeEqual(q.sign, expected)) return fail(reply, 403, 'invalid_sign', 'Wrong sign');
    if (!safeEqual(q.access_token, c.accessToken!)) return fail(reply, 401, 'invalid_access_token', 'Invalid access_token');
    if (req.simChaos.expiredTokens || Date.parse(c.accessTokenExpiresAt!) <= Date.now()) {
      return fail(reply, 401, 'token_expired', 'access_token has expired; refresh it');
    }
    if (!tokenBucket(`palengke:${account.id}`, 10, 10)) return fail(reply, 429, 'too_many_requests', 'Rate limit: 10 requests per second per shop');
  }
  const shop = (req: FastifyRequest) => accountOf.get(req)!;

  app.post(
    '/api/v2/auth/access_token/refresh',
    {
      schema: {
        hide: true,
        querystring: Type.Object({ partner_id: Type.String({ minLength: 1 }), timestamp: Type.Integer(), sign: Type.String({ minLength: 1 }) }),
        body: Type.Object({ refresh_token: Type.String({ minLength: 1 }), shop_id: Type.String({ minLength: 1 }), partner_id: Type.String({ minLength: 1 }) }),
      },
    },
    async (req, reply) => {
      const account = await accountByCredential(db, 'palengke', 'shopId', req.body.shop_id);
      if (!account) return fail(reply, 403, 'invalid_shop_id', 'No shop with this shop_id');
      const c = account.credentials;
      if (req.query.partner_id !== c.partnerId || req.body.partner_id !== c.partnerId) {
        return fail(reply, 403, 'invalid_partner_id', 'partner_id does not own this shop');
      }
      if (Math.abs(nowSeconds() - req.query.timestamp) > TIMESTAMP_SKEW_SECONDS) {
        return fail(reply, 403, 'invalid_timestamp', 'timestamp is more than 300 seconds from server time');
      }
      if (!safeEqual(req.query.sign, palengkeSign(c.partnerKey!, c.partnerId!, signPath(req), req.query.timestamp))) {
        return fail(reply, 403, 'invalid_sign', 'Wrong sign');
      }
      const fresh = { accessToken: randomBytes(24).toString('base64url'), refreshToken: randomBytes(24).toString('base64url') };
      const r = await refreshPalengkeTokens(db, account.id, req.body.refresh_token, fresh, new Date());
      if (!r) return fail(reply, 401, 'invalid_refresh_token', 'refresh_token is invalid or was already used');
      return { request_id: randomUUID(), error: '', message: '', access_token: r.accessToken, refresh_token: r.refreshToken, expire_in: r.expireIn };
    },
  );

  app.get(
    '/api/v2/order/get_order_list',
    {
      preHandler: verifyShopCall,
      schema: {
        hide: true,
        querystring: Type.Intersect([
          CommonQuery,
          Type.Object({
            time_range_field: Type.Optional(Type.Literal('update_time')),
            time_from: Type.Integer({ minimum: 0 }),
            time_to: Type.Integer({ minimum: 0 }),
            cursor: Type.Optional(Type.String({ pattern: '^[0-9]{0,9}$' })),
            page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          }),
        ]),
      },
    },
    async (req, reply) => {
      const q = req.query;
      if (q.time_to < q.time_from || q.time_to - q.time_from > MAX_RANGE_SECONDS) {
        return fail(reply, 400, 'invalid_time_range', 'time_to must be after time_from and at most 15 days later');
      }
      const size = q.page_size ?? 20;
      const offset = Number(q.cursor || 0);
      const rows = await db
        .selectFrom('sim.orders')
        .selectAll()
        .where('account_id', '=', shop(req).id)
        .where('updated_at', '>=', new Date(q.time_from * 1000))
        .where('updated_at', '<=', new Date(q.time_to * 1000 + 999))
        .orderBy('updated_at')
        .orderBy('id')
        .offset(offset)
        .limit(size + 1)
        .execute();
      const page = rows.slice(0, size);
      return ok({
        order_list: page.map((r) => {
          const d = toPalengkeDetail(r);
          return { order_sn: d.order_sn, order_status: d.order_status, update_time: d.update_time };
        }),
        more: rows.length > size,
        next_cursor: rows.length > size ? String(offset + size) : '',
      });
    },
  );

  app.get(
    '/api/v2/order/get_order_detail',
    {
      preHandler: verifyShopCall,
      schema: { hide: true, querystring: Type.Intersect([CommonQuery, Type.Object({ order_sn_list: Type.String({ minLength: 1 }) })]) },
    },
    async (req, reply) => {
      const list = req.query.order_sn_list.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 0 || list.length > 50) return fail(reply, 400, 'invalid_param', 'order_sn_list takes 1–50 order numbers');
      const rows = await db.selectFrom('sim.orders').selectAll().where('account_id', '=', shop(req).id).where('external_id', 'in', list).execute();
      return ok({ order_list: rows.map(toPalengkeDetail) });
    },
  );

  app.post(
    '/api/v2/logistics/ship_order',
    {
      preHandler: verifyShopCall,
      schema: {
        hide: true,
        querystring: CommonQuery,
        body: Type.Object({ order_sn: Type.String({ minLength: 1 }), tracking_number: Type.String({ minLength: 1, maxLength: 64 }) }),
      },
    },
    async (req, reply) => {
      const now = new Date();
      return db.transaction().execute(async (tx) => {
        const row = await tx
          .selectFrom('sim.orders')
          .selectAll()
          .where('account_id', '=', shop(req).id)
          .where('external_id', '=', req.body.order_sn)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return fail(reply, 400, 'order_not_found', `No order ${req.body.order_sn}`);
        if (row.status === 'CANCELLED') return fail(reply, 400, 'order_cancelled', 'The buyer cancelled this order');
        if (row.status === 'SHIPPED') return fail(reply, 400, 'order_already_shipped', 'This order already shipped');
        await tx
          .updateTable('sim.orders')
          .set({
            status: 'SHIPPED',
            updated_at: now,
            payload: JSON.stringify({ ...(row.payload as object), tracking_number: req.body.tracking_number }),
          })
          .where('id', '=', row.id)
          .execute();
        return ok({});
      });
    },
  );

  app.post(
    '/api/v2/product/update_stock',
    {
      preHandler: verifyShopCall,
      schema: {
        hide: true,
        querystring: CommonQuery,
        body: Type.Object({ item_sku: Type.String({ minLength: 1 }), stock: Type.Integer({ minimum: 0, maximum: 1_000_000 }) }),
      },
    },
    async (req, reply) => {
      const account = shop(req);
      const product = await db
        .selectFrom('sim.products')
        .select('id')
        .where('tenant_slug', '=', account.tenant_slug!)
        .where('channel_sku', '=', req.body.item_sku)
        .executeTakeFirst();
      if (!product) return fail(reply, 400, 'item_not_found', `No item with SKU ${req.body.item_sku}`);
      const now = new Date();
      await db
        .insertInto('sim.channel_stock')
        .values({ account_id: account.id, sku: req.body.item_sku, available: req.body.stock, updated_at: now })
        .onConflict((oc) => oc.columns(['account_id', 'sku']).doUpdateSet({ available: req.body.stock, updated_at: now }))
        .execute();
      return ok({ item_sku: req.body.item_sku, stock: req.body.stock });
    },
  );
};
