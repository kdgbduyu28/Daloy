import type { SimSystem } from '../db/schema.js';
import { errorWords } from './redact.js';

/** Codes Daloy's partners are documented to answer with (docs/partners). Any other is not repeated. */
export const PARTNER_CODES = [
  'unauthorized', 'invalid_access_token', 'invalid_refresh_token', 'token_expired', 'invalid_sign', 'invalid_partner_id', 'invalid_shop_id',
  'invalid_timestamp', 'rate_limited', 'too_many_requests', 'internal_error', 'gateway_timeout', 'unknown_sku', 'item_not_found',
  'duplicate_sku', 'unknown_client_code', 'order_already_shipped', 'already_shipped', 'already_picked_up', 'order_cancelled',
  'order_not_found', 'not_found', 'invalid_state', 'invalid_time_range', 'invalid_param',
] as const;
export type PartnerCode = (typeof PARTNER_CODES)[number];

/** Everything triage knows about a failure. No payload, name, address, key or raw error text. */
export interface Facts {
  subject: 'dead_letter' | 'connection';
  partner: SimSystem | null;
  /** The message type, which is also the step that failed ("carrier.label"). */
  type: string | null;
  status: number | null;
  code: PartnerCode | null;
  /** Known technical words of the error (redact.ts). */
  words: string;
  /** Daloy did not retry it: trying again could not help. */
  permanent: boolean;
  attempts: number;
  /** HTTP statuses of the attempts before the last. */
  earlierStatuses: number[];
  /** Calls to this partner in the last 30 minutes. */
  recent: { attempts: number; failures: number; failingMessages: number } | null;
  /** A call to the partner has worked since this failure. Null: cannot tell. */
  answeredSince: boolean | null;
  /** Other open dead letters for the same partner (and brand, for a shop). */
  othersOpen: number;
}

/**
 * The status Daloy itself put at the start of the message ("Pantalan WMS POST /orders: HTTP 500 …").
 * What follows it is the partner's text, where another "HTTP 401" would prove nothing.
 */
export function statusOf(error: string): number | null {
  const m = /^[^:]{1,200}: HTTP ([1-5]\d\d)\b/.exec(error) ?? /^Sari Retail: unreadable answer \(HTTP ([1-5]\d\d)\)/.exec(error);
  return m ? Number(m[1]) : null;
}

/** The first documented code in the error, preferring the one in an `"error"` field. */
export function codeOf(error: string): PartnerCode | null {
  const text = error.slice(0, 1000);
  const named = /"error"\s*:\s*"([a-z_]{2,40})"/.exec(text)?.[1];
  const known = (c: string | undefined) => PARTNER_CODES.find((k) => k === c);
  if (named) return known(named) ?? null;
  for (const word of text.match(/[a-z]+(?:_[a-z]+)*/g) ?? []) {
    // Outside JSON, only codes with an underscore: "unauthorized" alone may be an ordinary word.
    if (word.includes('_') && known(word)) return known(word)!;
  }
  return null;
}

const MESSAGE_TYPE = /^(workflow|order|wms|carrier|channel|partner|tracking|inventory)\.[a-z_]{2,30}$/;
export const typeOf = (type: string | null): string | null => (type && MESSAGE_TYPE.test(type) ? type : null);

export const factsOf = (error: string, rest: Omit<Facts, 'status' | 'code' | 'words'>): Facts => ({
  ...rest,
  type: typeOf(rest.type),
  status: statusOf(error),
  code: codeOf(error),
  words: errorWords(error),
});

/** Whether the facts say enough to call two failures the same. "…" alone could be anything. */
export const isDistinct = (f: Facts): boolean => f.status !== null || f.code !== null || f.words.split(' ').filter((w) => w !== '…').length >= 3;

/** Equal for the same failure happening again (when `isDistinct`). */
export const fingerprint = (f: Facts): string => [f.partner ?? 'daloy', f.type ?? '-', f.status ?? '-', f.code ?? '-', f.words].join('|');
