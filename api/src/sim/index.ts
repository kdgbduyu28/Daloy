import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { simAdminRoutes } from './admin-routes.js';
import { carrierRoutes } from './carrier/routes.js';
import type { ChaosOptions, ChaosSettings } from './chaos.js';
import type { SimConfig } from './config.js';
import { palengkeRoutes } from './palengke/routes.js';
import { retailerRoutes } from './retailer/routes.js';
import { shopifyRoutes } from './shopify/routes.js';
import { wmsRoutes } from './wms/routes.js';
import { brandHookRoutes } from './brand-hooks.js';

export interface SimPluginOptions {
  db: Kysely<DB>;
  config: SimConfig;
  chaos?: ChaosOptions;
}

/**
 * Mount the five simulated partners (and the demo brands' webhook receivers) under /sim and the staff controls under /api/sim.
 * Daloy's own code reaches the simulators only over HTTP, never by importing from src/sim.
 */
export async function registerSimulators(app: FastifyInstance, opts: SimPluginOptions): Promise<void> {
  app.decorateRequest('simChaos', null as unknown as ChaosSettings);
  const chaos: ChaosOptions = { speed: opts.config.speed, ...opts.chaos };
  const o = { ...opts, chaos };
  await app.register(shopifyRoutes, { ...o, prefix: '/sim/shopify' });
  await app.register(palengkeRoutes, { ...o, prefix: '/sim/palengke' });
  await app.register(retailerRoutes, { ...o, prefix: '/sim/retailer' });
  await app.register(wmsRoutes, { ...o, prefix: '/sim/wms/v1' });
  await app.register(carrierRoutes, { ...o, prefix: '/sim/bilis/v1' });
  await app.register(brandHookRoutes, { ...o, prefix: '/sim/brand-hooks' });
  await app.register(simAdminRoutes, o);
}
