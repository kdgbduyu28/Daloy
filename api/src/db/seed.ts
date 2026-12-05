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

// Fictional 3PL (Pantalan Logistics) and its client brands. All data is synthetic.
const TENANTS = [
  { slug: 'kape-tayo', name: 'Kape Tayo' },
  { slug: 'banig-home', name: 'Banig Home' },
  { slug: 'lakad', name: 'Lakad' },
] as const;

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
  opts: { daloyBaseUrl?: string; publicBaseUrl?: string; secretsKey?: string } = {},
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
  });
  await seedSimulators(db, opts.daloyBaseUrl);
  if (opts.secretsKey) await seedConnections(db, opts.secretsKey, opts.publicBaseUrl ?? opts.daloyBaseUrl ?? 'http://localhost:8030');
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
  await seed(db, password, { daloyBaseUrl: env.DALOY_BASE_URL, publicBaseUrl: env.PUBLIC_BASE_URL ?? env.DALOY_BASE_URL, secretsKey: key });
  await db.destroy();
  console.log('seeded Pantalan Logistics demo tenants and users');
}
