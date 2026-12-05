import { AsyncLocalStorage } from 'node:async_hooks';

export interface Context {
  correlationId: string;
  tenantId?: string | null;
}

const storage = new AsyncLocalStorage<Context>();

export function runWithContext<T>(ctx: Context, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentContext(): Context | undefined {
  return storage.getStore();
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accept a caller's correlation id only if it is short and plain; otherwise make a new one. */
export function normaliseCorrelationId(raw: unknown): string {
  return typeof raw === 'string' && SAFE_ID.test(raw) ? raw : crypto.randomUUID();
}
