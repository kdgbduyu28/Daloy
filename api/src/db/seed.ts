import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import { hashPassword } from '../auth/passwords.js';
import { CLIENT_CODES, PRODUCTS } from '../demo/catalogue.js';
import { seedSimulators } from '../sim/seed.js';
import { seedConnections } from '../connections/seed.js';
import { secretsKey } from '../config.js';
import { createDb } from './client.js';
import type { DB, UsersTable } from './schema.js';
import { withScope } from './scope.js';
import { describeApiKey, generateApiKey } from '../public-api/keys.js';
import { sealSecrets } from '../connections/crypto.js';
import { newWebhookSecret } from '../webhooks/signing.js';

// Fictional 3PL (Pantalan Logistics) and its client brands. All data is synthetic.
const TENANTS = [
  { slug: 'kape-tayo', name: 'Kape Tayo' },
  { slug: 'banig-home', name: 'Banig Home' },
  { slug: 'lakad', name: 'Lakad' },
] as const;
export type TenantSlug = (typeof TENANTS)[number]['slug'];
export const TENANT_SLUGS: TenantSlug[] = TENANTS.map((t) => t.slug);

const USERS: { email: string; role: UsersTable['role']; tenant?: (typeof TENANTS)[number]['slug'] }[] = [
  { email: 'admin@pantalan.test', role: 'admin' },
  { email: 'engineer@pantalan.test', role: 'engineer' },
  { email: 'support@pantalan.test', role: 'support' },
  { email: 'client@kapetayo.test', role: 'client', tenant: 'kape-tayo' },
  { email: 'client@banighome.test', role: 'client', tenant: 'banig-home' },
  { email: 'client@lakad.test', role: 'client', tenant: 'lakad' },
];

/** Idempotent: upserts tenants by slug and users by email, then the simulated partners. */
export async function seed(
  db: Kysely<DB>,
  password: string,
  opts: { daloyBaseUrl?: string; publicBaseUrl?: string; secretsKey?: string; apiKeys?: Partial<Record<TenantSlug, string>>; demoWebhooks?: boolean } = {},
): Promise<void> {
  const passwordHash = await hashPassword(password);
  await withScope(db, { kind: 'system' }, async (tx) => {
    for (const t of TENANTS) {
      await tx
        .insertInto('tenants')
        .values(t)
        .onConflict((oc) => oc.column('slug').doUpdateSet({ name: t.name }))
        .execute();
    }
    const tenants = await tx.selectFrom('tenants').select(['id', 'slug']).execute();
    // Warehouse client codes, SKU mappings and starting stock (kept on re-runs).
    for (const t of tenants) {
      const code = CLIENT_CODES[t.slug as keyof typeof CLIENT_CODES];
      if (code) await tx.updateTable('tenants').set({ wms_client_code: code }).where('id', '=', t.id).execute();
    }
    for (const p of PRODUCTS) {
      const tenantId = tenants.find((t) => t.slug === p.tenant)!.id;
      await tx
        .insertInto('sku_mappings')
        .values({ tenant_id: tenantId, channel: '*', channel_sku: p.channelSku, warehouse_sku: p.warehouseSku })
        .onConflict((oc) => oc.columns(['tenant_id', 'channel', 'channel_sku']).doNothing())
        .execute();
      await tx
        .insertInto('inventory_levels')
        .values({ tenant_id: tenantId, warehouse_sku: p.warehouseSku, on_hand: p.onHand })
        .onConflict((oc) => oc.columns(['tenant_id', 'warehouse_sku']).doNothing())
        .execute();
    }
    for (const u of USERS) {
      const tenantId = u.tenant ? tenants.find((t) => t.slug === u.tenant)!.id : null;
      await tx
        .insertInto('users')
        .values({ email: u.email, role: u.role, tenant_id: tenantId, password_hash: passwordHash })
        .onConflict((oc) =>
          oc.column('email').doUpdateSet({ role: u.role, tenant_id: tenantId, password_hash: passwordHash }),
        )
        .execute();
    }
    // Demo API keys (one per brand) when given; stored hashed, kept on re-runs.
    for (const [slug, key] of Object.entries(opts.apiKeys ?? {})) {
      if (!key) continue;
      const k = describeApiKey(key);
      await tx
        .insertInto('api_keys')
        .values({ tenant_id: tenants.find((t) => t.slug === slug)!.id, name: 'Demo key', prefix: k.prefix, key_hash: k.hash })
        .onConflict((oc) => oc.column('key_hash').doNothing())
        .execute();
    }
  });
  await seedSimulators(db, opts.daloyBaseUrl);
  if (opts.secretsKey && opts.demoWebhooks) await seedDemoWebhooks(db, opts.secretsKey, opts.publicBaseUrl ?? opts.daloyBaseUrl ?? 'http://localhost:8030');
  if (opts.secretsKey) await seedConnections(db, opts.secretsKey, opts.publicBaseUrl ?? opts.daloyBaseUrl ?? 'http://localhost:8030');
}

/** One subscription per brand, to every event, pointing at its simulated receiver (kept on re-runs). */
async function seedDemoWebhooks(db: Kysely<DB>, key: string, baseUrl: string): Promise<void> {
  await withScope(db, { kind: 'system' }, async (tx) => {
    const tenants = await tx.selectFrom('tenants').select(['id', 'slug']).execute();
    for (const t of tenants) {
      const url = `${baseUrl.replace(/\/$/, '')}/sim/brand-hooks/${t.slug}`;
      const has = await tx.selectFrom('webhook_subscriptions').select('id').where('tenant_id', '=', t.id).where('url', '=', url).executeTakeFirst();
      if (has) continue;
      await tx
        .insertInto('webhook_subscriptions')
        .values({ tenant_id: t.id, url, events: ['*'], secret_sealed: sealSecrets(key, { secret: newWebhookSecret() }), description: 'Demo receiver', updated_at: new Date() })
        .execute();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const password = process.env.SEED_PASSWORD;
  const url = process.env.DATABASE_URL;
  if (!password || !url) {
    console.error('SEED_PASSWORD and DATABASE_URL are required');
    process.exit(1);
  }
  const db = createDb(url);
  // Connector credentials are sealed with the key the server uses: SECRETS_KEY, or SESSION_SECRET.
  const env = process.env;
  const key = env.SECRETS_KEY || env.SESSION_SECRET ? secretsKey(env, env.SESSION_SECRET ?? '') : undefined;
  if (!key) console.warn('SECRETS_KEY / SESSION_SECRET not set: skipping partner connections');
  // Demo API keys come from DEMO_API_KEY_KAPE_TAYO etc., so they survive re-seeding; a brand
  // without one gets a fresh key, printed once here (only its hash is stored).
  const apiKeys: Partial<Record<TenantSlug, string>> = {};
  for (const slug of TENANT_SLUGS) {
    const fromEnv = env[`DEMO_API_KEY_${slug.toUpperCase().replaceAll('-', '_')}`]?.trim();
    if (fromEnv) apiKeys[slug] = fromEnv;
  }
  const missing = TENANT_SLUGS.filter((s) => !apiKeys[s]);
  if (missing.length) {
    const existing = await withScope(db, { kind: 'system' }, (tx) =>
      tx.selectFrom('api_keys').innerJoin('tenants', 'tenants.id', 'api_keys.tenant_id').select('tenants.slug').where('api_keys.revoked_at', 'is', null).execute(),
    );
    for (const slug of missing.filter((s) => !existing.some((e) => e.slug === s))) {
      apiKeys[slug] = generateApiKey().key;
      console.log(`demo API key for ${slug} (shown once): ${apiKeys[slug]}`);
    }
  }
  await seed(db, password, { daloyBaseUrl: env.DALOY_BASE_URL, publicBaseUrl: env.PUBLIC_BASE_URL ?? env.DALOY_BASE_URL, secretsKey: key, apiKeys, demoWebhooks: true });
  await db.destroy();
  console.log('seeded Pantalan Logistics demo tenants and users');
}
