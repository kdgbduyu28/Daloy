import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { carrierTick } from './carrier/store.js';
import type { SimConfig } from './config.js';
import { generatorTick } from './generator.js';
import { dispatchDue } from './webhooks.js';
import { wmsTick } from './wms/store.js';

export type Tick = (db: Kysely<DB>, now: Date, cfg: SimConfig) => Promise<unknown>;

/** Run in this order each interval: partners move first, then their webhooks go out. */
export const DEFAULT_TICKS: [string, Tick][] = [
  ['wms', (db, now, cfg) => wmsTick(db, now, { speed: cfg.speed })],
  ['carrier', (db, now, cfg) => carrierTick(db, now, { speed: cfg.speed })],
  ['webhooks', (db, now, cfg) => dispatchDue(db, now, { speed: cfg.speed })],
  ['generator', (db, now, cfg) => generatorTick(db, now, cfg)],
];

/** One pass of every tick; an error in one is reported and does not stop the others. */
export async function runSimTicks(
  db: Kysely<DB>,
  cfg: SimConfig,
  now: Date,
  ticks: [string, Tick][] = DEFAULT_TICKS,
  onError: (tick: string, err: unknown) => void = () => undefined,
): Promise<void> {
  for (const [name, tick] of ticks) {
    try {
      await tick(db, now, cfg);
    } catch (err) {
      onError(name, err);
    }
  }
}

export function startSimClock(
  db: Kysely<DB>,
  cfg: SimConfig,
  opts: { intervalMs?: number; ticks?: [string, Tick][]; onError?: (tick: string, err: unknown) => void } = {},
): { stop(): Promise<void> } {
  const intervalMs = opts.intervalMs ?? 1000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> = Promise.resolve();
  const loop = () => {
    if (stopped) return;
    running = runSimTicks(db, cfg, new Date(), opts.ticks, opts.onError).finally(() => {
      if (!stopped) timer = setTimeout(loop, intervalMs);
    });
  };
  timer = setTimeout(loop, intervalMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
