import { startConsumer, type ConsumerDeps } from '../messaging/consumer.js';
import type { WorkQueue } from '../messaging/topology.js';
import { COMMANDS } from './contract.js';
import { handleWorkflowEvent, type EngineDeps } from './engine.js';
import { fulfillment } from './fulfillment.js';

/** Event families the orchestrator listens to (routing keys are `<type>.<tenantId>`). */
export const ORCHESTRATOR_BINDINGS = ['workflow.#', 'order.#', 'wms.#', 'carrier.#', 'channel.#'];

/** Commands outside the saga: inbound webhook processing and stock pushes. */
export const WORKER_COMMANDS = ['partner.webhook', 'channel.inventory'] as const;

export const orchestratorQueue = (prefix: string) => `${prefix}.orchestrator`;
export const commandQueue = (prefix: string, command: string) => `${prefix}.${command}`;

/** The orchestrator's queue and one queue per worker command (Plan 4 consumes those). */
export function workQueues(prefix: string): WorkQueue[] {
  return [
    { name: orchestratorQueue(prefix), bindings: ORCHESTRATOR_BINDINGS.map((routingKey) => ({ exchange: 'events' as const, routingKey })) },
    ...[...COMMANDS, ...WORKER_COMMANDS].map((c) => ({ name: commandQueue(prefix, c), bindings: [{ exchange: 'commands' as const, routingKey: c }] })),
  ];
}

export function startOrchestrator(deps: ConsumerDeps & { prefix: string; engine?: Partial<EngineDeps> }) {
  const engine: EngineDeps = { names: deps.names, ...deps.engine };
  return startConsumer(deps, orchestratorQueue(deps.prefix), 'orchestrator', async (tx, env) => {
    await handleWorkflowEvent(tx, engine, fulfillment, env);
  });
}
