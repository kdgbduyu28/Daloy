import type { Kysely } from 'kysely';
import type { DB, SimSystem } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { SHOPIFY_API_VERSION } from '../connectors/shopify.js';
import { sealSecrets } from './crypto.js';

/** Where each simulated partner's API lives. */
export function partnerBaseUrl(system: SimSystem, publicBaseUrl: string, cred: Record<string, string>): string {
  switch (system) {
    case 'shopify':
      return `${publicBaseUrl}/sim/shopify/${cred.shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
    case 'palengke':
      return `${publicBaseUrl}/sim/palengke/api/v2`;
    case 'retailer':
      return `${publicBaseUrl}/sim/retailer/soap`;
    case 'wms':
      return `${publicBaseUrl}/sim/wms/v1`;
    case 'carrier':
      return `${publicBaseUrl}/sim/bilis/v1`;
  }
}

const NON_SECRET: Partial<Record<SimSystem, string[]>> = { shopify: ['shopDomain'], palengke: ['shopId'] };

/**
 * Demo seed: give Daloy one connection per simulator account, with the same id (it is the
 * webhook path id the simulators were seeded with). Credentials are copied once and then owned
 * by Daloy: rotated Palengke tokens are never overwritten by a re-run. Base URLs are refreshed.
 */
export async function seedConnections(db: Kysely<DB>, secretsKey: string, publicBaseUrl: string): Promise<void> {
  const accounts = await db.selectFrom('sim.accounts').selectAll().execute();
  await withScope(db, { kind: 'system' }, async (tx) => {
    const tenants = await tx.selectFrom('tenants').select(['id', 'slug']).execute();
    for (const a of accounts) {
      const tenantId = a.tenant_slug ? (tenants.find((t) => t.slug === a.tenant_slug)?.id ?? null) : null;
      if (a.tenant_slug && !tenantId) continue;
      const cred = a.credentials as Record<string, string>;
      const keep = NON_SECRET[a.system] ?? [];
      const config = Object.fromEntries(keep.map((k) => [k, cred[k]!]));
      const secrets = Object.fromEntries(Object.entries(cred).filter(([k]) => !keep.includes(k)));
      const baseUrl = partnerBaseUrl(a.system, publicBaseUrl, cred);
      await tx
        .insertInto('connections')
        .values({ id: a.id, tenant_id: tenantId, system: a.system, name: a.name, base_url: baseUrl, config: JSON.stringify(config), secrets: sealSecrets(secretsKey, secrets) })
        .onConflict((oc) => oc.column('id').doUpdateSet({ base_url: baseUrl, name: a.name }))
        .execute();
    }
  });
}
