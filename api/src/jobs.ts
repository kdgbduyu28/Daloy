import { flushAlertsToSlack } from './alerts/alerts.js';
import { watchPartnerFailures, watchShipTimes } from './alerts/watch.js';
import { pollAll, type PollDeps } from './inbound/polls.js';
import { syncInventory } from './inventory/sync.js';
import { withScope } from './db/scope.js';
import { purgeIdempotencyKeys } from './public-api/idempotency.js';
import { deliverDue } from './webhooks/deliver.js';

export interface JobOptions {
  slackWebhookUrl: string | null;
  /** Webhook delivery settings; the delivery job runs when given. */
  webhooks?: { allowPrivate: boolean; everyMs?: number };
  pollMs?: number;
  inventoryMs?: number;
  alertsMs?: number;
  onError?: (job: string, err: unknown) => void;
}

/**
 * Scheduled work while the service is awake (spec §5.3): channel polls, inventory sync, the
 * late-order and failing-partner checks, and the Slack alert flush. Each job never overlaps itself; one API process runs them (spec §5).
 */
export function startJobs(d: PollDeps, o: JobOptions): { stop(): Promise<void>; runNow(job: 'poll' | 'inventory'): Promise<void> } {
  const onError = o.onError ?? (() => undefined);
  const jobs: Record<string, () => Promise<unknown>> = {
    poll: () => pollAll(d, (what, err) => onError(what, err)),
    inventory: () => syncInventory(d),
    idempotency: () => withScope(d.db, { kind: 'system' }, (tx) => purgeIdempotencyKeys(tx)),
    shipTimes: () => watchShipTimes(d.db),
    partnerFailures: () => watchPartnerFailures(d.db),
    ...(o.webhooks ? { webhooks: () => deliverDue({ db: d.db, secretsKey: d.secretsKey, allowPrivate: o.webhooks!.allowPrivate }) } : {}),
    ...(o.slackWebhookUrl ? { alerts: () => flushAlertsToSlack(d.db, o.slackWebhookUrl!) } : {}),
  };
  const every: Record<string, number> = { poll: o.pollMs ?? 60_000, inventory: o.inventoryMs ?? 300_000, alerts: o.alertsMs ?? 10_000, idempotency: 3_600_000, shipTimes: 60_000, partnerFailures: 60_000, webhooks: o.webhooks?.everyMs ?? 5_000 };
  const running = new Map<string, Promise<void>>();
  const timers: NodeJS.Timeout[] = [];
  let stopped = false;

  const run = (name: string) => {
    const busy = running.get(name);
    if (busy) return busy;
    const p = jobs[name]!()
      .then(() => undefined, (err: unknown) => onError(name, err))
      .finally(() => running.delete(name));
    running.set(name, p);
    return p;
  };
  for (const name of Object.keys(jobs)) {
    timers.push(setInterval(() => !stopped && void run(name), every[name]));
  }
  return {
    runNow: (job) => run(job),
    async stop() {
      stopped = true;
      for (const t of timers) clearInterval(t);
      await Promise.all(running.values());
    },
  };
}
