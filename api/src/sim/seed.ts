import { randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { DB, SimSystem } from '../db/schema.js';
import { CLIENT_CODES, PRODUCTS, TENANT_NAMES, TENANT_SLUGS, type TenantSlug } from '../demo/catalogue.js';

const secret = () => randomBytes(24).toString('base64url');
const digits = (n: number) => Array.from(randomBytes(n), (b) => String(b % 10)).join('');

function credentialsFor(system: SimSystem, tenant: TenantSlug | null): Record<string, string> {
  switch (system) {
    case 'shopify':
      return { shopDomain: `${tenant}.myshopify.test`, accessToken: `shpat_${secret()}`, webhookSecret: secret() };
    case 'palengke':
      return {
        partnerId: digits(7),
        partnerKey: secret(),
        shopId: digits(9),
        accessToken: secret(),
        accessTokenExpiresAt: new Date(Date.now() + 4 * 3600_000).toISOString(),
        refreshToken: secret(),
      };
    case 'retailer':
      return { username: `${tenant}-edi`, password: secret(), webhookSecret: secret() };
    case 'wms':
    case 'carrier':
      return { apiKey: secret(), webhookSecret: secret() };
  }
}

const ACCOUNT_NAMES: Record<SimSystem, string> = {
  shopify: 'Shopify',
  palengke: 'Palengke Marketplace',
  retailer: 'Sari Retail Group',
  wms: 'Pantalan WMS',
  carrier: 'Bilis Express',
};

/**
 * Idempotent: creates the simulator accounts, catalogue and stock once. Credentials are never
 * regenerated on a re-run (Daloy stores them); webhook URLs are updated to daloyBaseUrl.
 */
export async function seedSimulators(db: Kysely<DB>, daloyBaseUrl = 'http://localhost:8030'): Promise<void> {
  await db.transaction().execute(async (tx) => {
    const wanted: { system: SimSystem; tenant: TenantSlug | null }[] = [
      ...TENANT_SLUGS.flatMap((t) => (['shopify', 'palengke', 'retailer'] as const).map((system) => ({ system, tenant: t }))),
      { system: 'wms', tenant: null },
      { system: 'carrier', tenant: null },
    ];
    for (const w of wanted) {
      const name = w.tenant ? `${ACCOUNT_NAMES[w.system]} · ${TENANT_NAMES[w.tenant]}` : ACCOUNT_NAMES[w.system];
      const row = await tx
        .insertInto('sim.accounts')
        .values({ system: w.system, tenant_slug: w.tenant, name, credentials: JSON.stringify(credentialsFor(w.system, w.tenant)) })
        .onConflict((oc) => oc.columns(['system', 'tenant_slug']).doUpdateSet({ name }))
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx
        .updateTable('sim.accounts')
        .set({ webhook_url: `${daloyBaseUrl}/hooks/${w.system}/${row.id}` })
        .where('id', '=', row.id)
        .execute();
    }
    for (const p of PRODUCTS) {
      await tx
        .insertInto('sim.products')
        .values({ tenant_slug: p.tenant, channel_sku: p.channelSku, warehouse_sku: p.warehouseSku, title: p.title, price_minor: p.priceMinor })
        .onConflict((oc) => oc.columns(['tenant_slug', 'channel_sku']).doUpdateSet({ title: p.title, price_minor: p.priceMinor }))
        .execute();
      await tx
        .insertInto('sim.inventory')
        .values({ client_code: CLIENT_CODES[p.tenant], warehouse_sku: p.warehouseSku, on_hand: p.onHand, weight_grams: p.weightGrams })
        .onConflict((oc) => oc.columns(['client_code', 'warehouse_sku']).doNothing())
        .execute();
    }
    await tx.insertInto('sim.generator_state').values({ id: 1 }).onConflict((oc) => oc.column('id').doNothing()).execute();
  });
}
