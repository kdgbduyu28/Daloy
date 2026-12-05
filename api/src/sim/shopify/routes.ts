import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { accountByCredential, type SimAccount } from '../accounts.js';
import { registerChaos } from '../chaos.js';
import { SimInputError } from '../channels.js';
import { tokenBucket } from '../rate-limit.js';
import { safeEqual } from '../signing.js';
import type { SimPluginOptions } from '../index.js';
import { SHOPIFY_API_VERSION, orderByGid, toGraphqlOrder } from './store.js';

const PAGE_SIZE = 25;
type Vars = Record<string, unknown>;
const gqlError = (message: string) => ({ errors: [{ message }] });
const userError = (field: string, message: string) => [{ field: [field], message }];

function encodeCursor(updatedAt: Date, id: string) {
  return Buffer.from(JSON.stringify([updatedAt.toISOString(), id])).toString('base64url');
}
function decodeCursor(c: string): [string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown;
    return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' && !Number.isNaN(Date.parse(v[0])) ? [v[0], v[1]] : null;
  } catch {
    return null;
  }
}

/**
 * Shopify GraphQL Admin API simulator. It dispatches on operationName and ignores the query
 * text: a documented simulator limitation (docs/partners/shopify.md).
 */
export const shopifyRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, opts) => {
  const { db } = opts;
  const accountOf = new WeakMap<object, SimAccount | null>();

  registerChaos(app, db, 'shopify', async (req) => {
    const domain = (req.params as { shopDomain?: string }).shopDomain;
    const account = domain ? ((await accountByCredential(db, 'shopify', 'shopDomain', domain)) ?? null) : null;
    accountOf.set(req, account);
    return account?.id ?? null;
  }, opts.chaos);

  app.post(
    `/:shopDomain/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      schema: {
        hide: true,
        params: Type.Object({ shopDomain: Type.String() }),
        body: Type.Object({
          operationName: Type.String({ minLength: 1, maxLength: 100 }),
          query: Type.Optional(Type.String()),
          variables: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        }),
      },
    },
    async (req, reply) => {
      const account = accountOf.get(req);
      if (!account) return reply.code(404).send({ errors: 'Not Found' });
      const token = req.headers['x-shopify-access-token'];
      if (typeof token !== 'string' || !safeEqual(token, account.credentials.accessToken!) || req.simChaos.expiredTokens) {
        return reply.code(401).send({ errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' });
      }
      if (!tokenBucket(`shopify:${account.id}`, 2, 40)) {
        return reply.code(429).header('retry-after', '1').send({ errors: 'Throttled' });
      }
      const v: Vars = req.body.variables ?? {};
      const now = new Date();
      try {
        switch (req.body.operationName) {
          case 'OrdersSince': {
            const min = typeof v.updatedAtMin === 'string' && !Number.isNaN(Date.parse(v.updatedAtMin)) ? new Date(v.updatedAtMin) : new Date(0);
            let q = db
              .selectFrom('sim.orders')
              .selectAll()
              .where('account_id', '=', account.id)
              .where('updated_at', '>=', min)
              .orderBy('updated_at')
              .orderBy('id')
              .limit(PAGE_SIZE + 1);
            if (v.after !== undefined && v.after !== null) {
              const c = typeof v.after === 'string' ? decodeCursor(v.after) : null;
              if (!c) return gqlError('Invalid cursor for current pagination.');
              q = q.where(sql<boolean>`(updated_at, id) > (${c[0]}::timestamptz, ${c[1]}::uuid)`);
            }
            const rows = await q.execute();
            const page = rows.slice(0, PAGE_SIZE);
            const last = page.at(-1);
            return {
              data: {
                orders: {
                  nodes: page.map(toGraphqlOrder),
                  pageInfo: { hasNextPage: rows.length > PAGE_SIZE, endCursor: last ? encodeCursor(last.updated_at, last.id) : null },
                },
              },
            };
          }
          case 'OrderCancelState': {
            if (typeof v.id !== 'string') return gqlError('Variable $id of type ID! was provided invalid value');
            const row = await orderByGid(db, account.id, v.id);
            return { data: { order: row ? { id: v.id, cancelledAt: toGraphqlOrder(row).cancelledAt } : null } };
          }
          case 'FulfillmentCreate': {
            if (typeof v.orderId !== 'string' || typeof v.trackingNumber !== 'string') {
              return gqlError('Variables $orderId and $trackingNumber are required');
            }
            const orderId = v.orderId;
            const trackingNumber = v.trackingNumber;
            const company = typeof v.trackingCompany === 'string' ? v.trackingCompany : 'Other';
            return await db.transaction().execute(async (tx) => {
              const n = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(orderId)?.[1] ?? '';
              const row = await tx
                .selectFrom('sim.orders')
                .selectAll()
                .where('account_id', '=', account.id)
                .where('external_id', '=', n)
                .forUpdate()
                .executeTakeFirst();
              const fail = (message: string) => ({ data: { fulfillmentCreate: { fulfillment: null, userErrors: userError('orderId', message) } } });
              if (!row) return fail('Order does not exist');
              if (row.status === 'cancelled') return fail('Order is cancelled');
              if (row.status === 'fulfilled') return fail('Order is already fulfilled');
              const fulfillment = { id: `gid://shopify/Fulfillment/${n}1`, trackingNumber, trackingCompany: company, createdAt: now.toISOString() };
              await tx
                .updateTable('sim.orders')
                .set({
                  status: 'fulfilled',
                  updated_at: now,
                  payload: sql`jsonb_set(payload, '{fulfillments}', payload -> 'fulfillments' || ${JSON.stringify([fulfillment])}::jsonb)`,
                })
                .where('id', '=', row.id)
                .execute();
              return { data: { fulfillmentCreate: { fulfillment: { id: fulfillment.id, status: 'SUCCESS' }, userErrors: [] } } };
            });
          }
          case 'InventorySet': {
            const available = v.available;
            if (typeof v.sku !== 'string' || typeof available !== 'number' || !Number.isInteger(available) || available < 0) {
              return gqlError('Variables $sku (String!) and $available (non-negative Int!) are required');
            }
            const product = await db
              .selectFrom('sim.products')
              .select('id')
              .where('tenant_slug', '=', account.tenant_slug!)
              .where('channel_sku', '=', v.sku)
              .executeTakeFirst();
            if (!product) return { data: { inventorySetQuantities: { userErrors: userError('sku', `No product with SKU ${v.sku}`) } } };
            await db
              .insertInto('sim.channel_stock')
              .values({ account_id: account.id, sku: v.sku, available, updated_at: now })
              .onConflict((oc) => oc.columns(['account_id', 'sku']).doUpdateSet({ available, updated_at: now }))
              .execute();
            return { data: { inventorySetQuantities: { userErrors: [] } } };
          }
          default:
            return gqlError(`Unknown operation ${req.body.operationName}`);
        }
      } catch (err) {
        if (err instanceof SimInputError) return gqlError(err.message);
        throw err;
      }
    },
  );
};
