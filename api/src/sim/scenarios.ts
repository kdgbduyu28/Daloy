import type { Kysely } from 'kysely';
import { audit } from '../audit.js';
import { scopeFor } from '../auth/guard.js';
import type { SessionUser } from '../auth/sessions.js';
import type { DB, GeneratorNextOrder } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { tenantAccount } from './accounts.js';
import { setChaos } from './chaos.js';

export type ScenarioName = 'carrier-429-storm' | 'shopify-outage' | 'wms-unknown-sku' | 'cancel-after-packing';

interface Scenario {
  title: string;
  description: string;
  durationSeconds: number;
  apply(db: Kysely<DB>, ttl: number, now: Date): Promise<GeneratorNextOrder | null>;
}

const kapeShopify = async (db: Kysely<DB>) => {
  const a = await tenantAccount(db, 'shopify', 'kape-tayo');
  if (!a) throw new Error('Kape Tayo has no Shopify simulator account; run the seed');
  return a.id;
};

export const SCENARIOS: Record<ScenarioName, Scenario> = {
  'carrier-429-storm': {
    title: 'Carrier 429 storm',
    description: 'Bilis Express answers every call with 429 Too Many Requests for 2 minutes.',
    durationSeconds: 120,
    async apply(db, ttl, now) {
      await setChaos(db, 'carrier', null, { rateLimitStorm: true }, ttl, now);
      return null;
    },
  },
  'shopify-outage': {
    title: 'Shopify outage, 10 minutes',
    description: "Kape Tayo's Shopify store answers 500 to every API call for 10 minutes.",
    durationSeconds: 600,
    async apply(db, ttl, now) {
      await setChaos(db, 'shopify', await kapeShopify(db), { errorRate: 1 }, ttl, now);
      return null;
    },
  },
  'wms-unknown-sku': {
    title: 'WMS rejects an unknown SKU',
    description: 'Pantalan WMS stops recognising KAPE-0003 (drip bags) for 5 minutes; the next demo order contains it.',
    durationSeconds: 300,
    async apply(db, ttl, now) {
      await setChaos(db, 'wms', null, { rejectSkus: ['KAPE-0003'] }, ttl, now);
      return { tenant: 'kape-tayo', system: 'shopify', warehouseSku: 'KAPE-0003' };
    },
  },
  'cancel-after-packing': {
    title: 'Customer cancels after packing',
    description: 'The next Kape Tayo Shopify order is cancelled by the shopper right after the warehouse packs it.',
    durationSeconds: 300,
    async apply(db, ttl, now) {
      await setChaos(db, 'shopify', await kapeShopify(db), { cancelAfterPacking: true }, ttl, now);
      return { tenant: 'kape-tayo', system: 'shopify' };
    },
  },
};

export const isScenario = (name: string): name is ScenarioName => Object.hasOwn(SCENARIOS, name);

export function listScenarios() {
  return Object.entries(SCENARIOS).map(([name, s]) => ({ name, title: s.title, description: s.description, durationSeconds: s.durationSeconds }));
}

export async function runScenario(db: Kysely<DB>, name: ScenarioName, by: SessionUser, now = new Date()): Promise<{ endsAt: string }> {
  const s = SCENARIOS[name];
  const endsAt = new Date(now.getTime() + s.durationSeconds * 1000);
  const nextOrder = await s.apply(db, s.durationSeconds, now);
  await withScope(db, scopeFor(by), async (tx) => {
    if (nextOrder) {
      await tx.updateTable('sim.generator_state').set({ next_order: JSON.stringify(nextOrder) }).where('id', '=', 1).execute();
    }
    await tx.insertInto('sim.scenario_runs').values({ scenario: name, started_by: by.id, started_at: now, ends_at: endsAt }).execute();
    await audit(tx, { actorId: by.id, action: 'sim.scenario_started', targetType: 'scenario', targetId: name, detail: { endsAt } });
  });
  return { endsAt: endsAt.toISOString() };
}
