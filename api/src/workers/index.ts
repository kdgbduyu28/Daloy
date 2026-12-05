import { startConsumer, type ConsumerDeps } from '../messaging/consumer.js';
import { withScope } from '../db/scope.js';
import type { SimSystem } from '../db/schema.js';
import { COMMANDS } from '../workflows/contract.js';
import { commandQueue } from '../workflows/orchestrator.js';
import { processInbound } from '../inbound/process.js';
import { COMMAND_HANDLERS, pushInventory, type WorkerDeps } from './commands.js';
import type { Envelope } from '../messaging/envelope.js';

type P = Record<string, unknown>;

/** Which connection a command talks to, so a failure shows on that connection's health. */
function connectionFor(env: Envelope<P>): { system: SimSystem; tenantId: string | null } | null {
  const [family] = env.type.split('.');
  if (family === 'wms' || family === 'carrier') return { system: family, tenantId: null };
  const sys = (env.payload.channel ?? env.payload.system) as string | undefined;
  if (sys === 'shopify' || sys === 'palengke' || sys === 'retailer') return { system: sys, tenantId: env.tenantId };
  return null;
}

/**
 * Best effort, in its own transaction: the handler's transaction has rolled back. The message
 * itself goes on to the retry tiers or parking as usual.
 */
async function recordFailure(deps: ConsumerDeps, env: Envelope<P>, err: unknown) {
  const target = connectionFor(env);
  if (!target) return;
  await withScope(deps.db, { kind: 'system' }, async (tx) => {
    let q = tx.updateTable('connections').set({ last_error: String((err as Error).message ?? err).slice(0, 500), last_error_at: new Date() }).where('system', '=', target.system);
    q = target.tenantId === null ? q.where('tenant_id', 'is', null) : q.where('tenant_id', '=', target.tenantId);
    await q.execute();
  }).catch(() => undefined);
}

export async function startWorkers(deps: ConsumerDeps & WorkerDeps & { prefix: string }): Promise<() => Promise<void>> {
  const wrap =
    (fn: (tx: Parameters<typeof pushInventory>[0], d: WorkerDeps, env: Envelope<P>) => Promise<void>) =>
    async (tx: Parameters<typeof pushInventory>[0], env: Envelope<P>) => {
      try {
        await fn(tx, deps, env);
      } catch (err) {
        await recordFailure(deps, env, err);
        throw err;
      }
    };
  const stops = [
    ...(await Promise.all(COMMANDS.map((c) => startConsumer<P>(deps, commandQueue(deps.prefix, c), `worker.${c}`, wrap(COMMAND_HANDLERS[c]))))),
    await startConsumer<P>(deps, commandQueue(deps.prefix, 'channel.inventory'), 'worker.channel.inventory', wrap(pushInventory)),
    await startConsumer<P>(deps, commandQueue(deps.prefix, 'partner.webhook'), 'worker.partner.webhook', (tx, env) => processInbound(tx, deps, env)),
  ];
  return async () => {
    for (const s of stops) await s();
  };
}
