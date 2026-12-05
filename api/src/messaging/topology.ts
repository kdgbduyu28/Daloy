import type { Channel } from 'amqplib';

export interface TopologyNames {
  /** topic exchange for business events */
  events: string;
  /** direct exchange for commands to workers */
  commands: string;
  /** headers exchange that routes expired retries back by x-daloy-target */
  returnX: string;
  parkingX: string;
  parkingQueue: string;
  /** one queue per retry delay, in order */
  tierQueues: string[];
}

export interface WorkQueue {
  name: string;
  bindings: { exchange: 'events' | 'commands'; routingKey: string }[];
}

// Matched by the retry return headers exchange. RabbitMQ ignores binding arguments that start with
// "x-" when matching, so this one must not: with "x-daloy-target" every retry went to every queue.
export const TARGET_HEADER = 'daloy-target';
export const QUEUE_HEADER = 'x-daloy-queue';
export const ERROR_HEADER = 'x-daloy-error';

export function topologyNames(prefix: string, tiers: number): TopologyNames {
  return {
    events: `${prefix}.events`,
    commands: `${prefix}.commands`,
    returnX: `${prefix}.retry.return`,
    parkingX: `${prefix}.parking`,
    parkingQueue: `${prefix}.parking`,
    tierQueues: Array.from({ length: tiers }, (_, i) => `${prefix}.retry.${i}`),
  };
}

/**
 * Idempotent. Retries use one queue per delay because RabbitMQ only expires
 * messages at the head of a queue: mixed per-message TTLs in one queue would
 * hold a 30 s retry behind a 1 h one. Changing a delay means new queue names
 * (RabbitMQ refuses to redeclare a queue with different arguments).
 */
export async function declareTopology(
  ch: Channel,
  prefix: string,
  retryDelaysMs: number[],
  workQueues: WorkQueue[],
): Promise<TopologyNames> {
  const n = topologyNames(prefix, retryDelaysMs.length);

  await ch.assertExchange(n.events, 'topic', { durable: true });
  await ch.assertExchange(n.commands, 'direct', { durable: true });
  await ch.assertExchange(n.returnX, 'headers', { durable: true });
  await ch.assertExchange(n.parkingX, 'fanout', { durable: true });

  for (const [i, q] of n.tierQueues.entries()) {
    await ch.assertQueue(q, {
      durable: true,
      arguments: { 'x-message-ttl': retryDelaysMs[i], 'x-dead-letter-exchange': n.returnX },
    });
  }

  await ch.assertQueue(n.parkingQueue, { durable: true });
  await ch.bindQueue(n.parkingQueue, n.parkingX, '');

  for (const wq of workQueues) {
    await ch.assertQueue(wq.name, { durable: true });
    await ch.bindQueue(wq.name, n.returnX, '', { 'x-match': 'all', [TARGET_HEADER]: wq.name });
    for (const b of wq.bindings) {
      await ch.bindQueue(wq.name, b.exchange === 'events' ? n.events : n.commands, b.routingKey);
    }
  }
  return n;
}
