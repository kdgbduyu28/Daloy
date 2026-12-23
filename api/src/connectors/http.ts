import type { SimSystem } from '../db/schema.js';
import { PermanentError } from '../messaging/errors.js';
import { partnerSpan } from '../tracing.js';
import type { Span } from '@opentelemetry/api';

/** Worth retrying: 408, 429, 5xx, network errors, timeouts and unreadable bodies. */
export class PartnerTransientError extends Error {
  override name = 'PartnerTransientError';
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly retryAfterS: number | null = null,
  ) {
    super(message);
  }
}

/** A 4xx the caller did not expect: the request itself is wrong, so retrying cannot help. */
export class PartnerRejectedError extends PermanentError {
  override name = 'PartnerRejectedError';
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export interface PartnerResponse<T = unknown> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  url: string;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  /** 4xx statuses the caller handles itself instead of failing permanently. */
  accept?: number[];
  /** Parse the body as JSON (default) or leave it as text. */
  as?: 'json' | 'text';
  timeoutMs?: number;
  /** Who we were talking to, for error messages ("Pantalan WMS POST /orders"). */
  label: string;
  /** For traces: the partner, and what was asked of it as a fixed name or path pattern (never ids). */
  partner: SimSystem;
  operation: string;
  fetchImpl?: typeof fetch;
}

export const PARTNER_TIMEOUT_MS = 10_000;

/** `/orders/abc/label` → `/orders/:id/label`: a path fit for a trace. */
export const pathPattern = (path: string) => path.split('?')[0]!.replace(/^(\/(?:orders|shipments)\/)[^/]+/, '$1:id');

const methodOf = (o: RequestOptions) => o.method ?? (o.body === undefined && o.json === undefined ? 'GET' : 'POST');

export function partnerRequest<T = unknown>(o: RequestOptions): Promise<PartnerResponse<T>> {
  return partnerSpan(o.partner, o.operation, methodOf(o), (span) => request<T>(o, span));
}

async function request<T>(o: RequestOptions, span: Span): Promise<PartnerResponse<T>> {
  const headers: Record<string, string> = { accept: 'application/json', ...o.headers };
  let body = o.body;
  if (o.json !== undefined) {
    body = JSON.stringify(o.json);
    headers['content-type'] ??= 'application/json';
  }
  let res: Response;
  let text: string;
  try {
    res = await (o.fetchImpl ?? fetch)(o.url, { method: methodOf(o), headers, body, signal: AbortSignal.timeout(o.timeoutMs ?? PARTNER_TIMEOUT_MS) });
    text = await res.text();
  } catch (err) {
    const e = err as Error;
    const why = e.name === 'TimeoutError' ? `no answer within ${o.timeoutMs ?? PARTNER_TIMEOUT_MS} ms` : e.message;
    throw new PartnerTransientError(`${o.label}: ${why}`);
  }
  const s = res.status;
  span.setAttribute('http.response.status_code', s);
  if (s === 408 || s === 429 || s >= 500) {
    // SOAP faults are 500s too, but the caller asked to see them.
    if (!o.accept?.includes(s)) {
      const ra = Number(res.headers.get('retry-after'));
      throw new PartnerTransientError(`${o.label}: HTTP ${s} ${text.slice(0, 200)}`, s, Number.isFinite(ra) && ra > 0 ? ra : null);
    }
  }
  let parsed: unknown = text;
  if ((o.as ?? 'json') === 'json') {
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      throw new PartnerTransientError(`${o.label}: HTTP ${s} with an unreadable body (${text.length} bytes)`, s);
    }
  }
  if (s >= 400 && !o.accept?.includes(s)) throw new PartnerRejectedError(`${o.label}: HTTP ${s} ${text.slice(0, 300)}`, s, parsed);
  return { status: s, body: parsed as T, text, headers: res.headers };
}

/**
 * Token buckets per connection, so a burst of work stays inside a partner's published limit
 * (Shopify: 40 burst, 2/s; Palengke: 10/s) instead of tripping 429s. In-process: one API process.
 */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly clock: () => number = Date.now) {}

  async take(key: string, perSecond: number, burst: number): Promise<void> {
    for (;;) {
      const now = this.clock();
      const b = this.buckets.get(key) ?? { tokens: burst, at: now };
      b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
      b.at = now;
      this.buckets.set(key, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return;
      }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - b.tokens) / perSecond) * 1000)));
    }
  }
}

export const sharedLimiter = new RateLimiter();
