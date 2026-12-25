import type { Cause } from './causes.js';
import type { Facts, PartnerCode } from './facts.js';

export type Confidence = 'high' | 'medium' | 'low';
export interface Verdict {
  cause: Cause;
  confidence: Confidence;
}

const v = (cause: Cause, confidence: Confidence): Verdict => ({ cause, confidence });

/** Messages Daloy writes itself. Anchored: a partner's text never comes first in an error. */
const OWN_MESSAGES: [RegExp, Verdict][] = [
  [/^no enabled \w+ connection/, v('setup_missing', 'high')],
  [/^Palengke connection \S+ is missing or disabled/, v('setup_missing', 'high')],
  [/^[\w.: ]{1,60} has no tenant$/, v('setup_missing', 'high')],
  [/^order does not fit the canonical shape: \/shipTo\b/, v('bad_address', 'high')],
  [/^order does not fit the canonical shape:/, v('bad_mapping', 'medium')],
  [/^the saved field mapping is not valid/, v('bad_mapping', 'high')],
  [/^no PO line number for /, v('bad_mapping', 'high')],
  // Also what a customised XSLT that no longer finds the order produces, so not certain.
  [/^(purchase order is not well-formed XML|no SubmitPurchaseOrder in the SOAP body)/, v('bad_message', 'medium')],
  [/^purchase order XML must not carry a DTD/, v('bad_message', 'high')],
  [/^(unparseable$|body is not |could not store envelope|webhook body is not JSON|command payload is missing |inbound message \S+ not found)/, v('bad_message', 'high')],
  [/^[\w.]+: (payload has no valid |no \w+ run for )/, v('bad_message', 'high')],
  [/^WMS order \S+ cannot take a label in status /, v('order_state', 'high')],
  [/^no inbound handler for /, v('daloy_bug', 'high')],
  [/^(Cannot read properties of |Cannot destructure |\S+ is not (a function|iterable|defined)\b)/, v('daloy_bug', 'medium')],
  // Sari Retail reports every mistake as a fault with a fixed text (docs/partners/sari-retail.md).
  [/^Sari Retail fault: Authentication failed/, v('auth_expired', 'high')],
  [/^Sari Retail fault: Unknown LineNo/, v('bad_mapping', 'high')],
  [/^Sari Retail fault: Unknown PONumber/, v('order_state', 'medium')],
  [/^Sari Retail fault: QtyShipped exceeds/, v('duplicate', 'medium')],
  [/^Sari Retail fault: (Malformed XML|Unknown SOAPAction|Expected a |PONumber, ShipDate|LineNo and QtyShipped)/, v('daloy_bug', 'medium')],
  [/^Sari Retail: (unreadable answer|ship notice not accepted)/, v('partner_down', 'medium')],
  [/^Shopify \w+: throttled/, v('rate_limited', 'high')],
  [/^Shopify \w+: no data in the answer/, v('partner_down', 'medium')],
  [/^Shopify \w+: .*(access denied|invalid api key|unauthorized)/i, v('auth_expired', 'medium')],
  // GraphQL errors arrive as HTTP 200 and mean the query itself is wrong.
  [/^Shopify \w+: /, v('daloy_bug', 'low')],
  [/^Shopify refused the fulfillment: .*(cancell?ed|closed)/i, v('order_state', 'high')],
  [/^Shopify refused the fulfillment: /, v('order_state', 'low')],
];

const CODE_CAUSES: Record<PartnerCode, Verdict> = {
  unauthorized: v('auth_expired', 'high'),
  invalid_access_token: v('auth_expired', 'high'),
  invalid_refresh_token: v('auth_expired', 'high'),
  token_expired: v('auth_expired', 'high'),
  invalid_sign: v('auth_expired', 'high'),
  invalid_partner_id: v('auth_expired', 'high'),
  invalid_shop_id: v('auth_expired', 'high'),
  invalid_timestamp: v('auth_expired', 'medium'),
  rate_limited: v('rate_limited', 'high'),
  too_many_requests: v('rate_limited', 'high'),
  internal_error: v('partner_down', 'high'),
  gateway_timeout: v('partner_down', 'high'),
  unknown_sku: v('bad_mapping', 'high'),
  item_not_found: v('bad_mapping', 'high'),
  duplicate_sku: v('bad_mapping', 'high'),
  unknown_client_code: v('setup_missing', 'high'),
  order_already_shipped: v('duplicate', 'high'),
  already_shipped: v('order_state', 'high'),
  already_picked_up: v('order_state', 'high'),
  order_cancelled: v('order_state', 'high'),
  order_not_found: v('order_state', 'medium'),
  not_found: v('order_state', 'low'),
  invalid_state: v('order_state', 'high'),
  invalid_time_range: v('daloy_bug', 'medium'),
  invalid_param: v('daloy_bug', 'low'),
};

/** Reading a partner's own words, only once it has refused the request with a 4xx. */
const REFUSALS: [RegExp, Verdict][] = [
  [/ship_?to|postal|zip ?code|address|\bcity\b|province/i, v('bad_address', 'high')],
  [/\bskus?\b|\/lines\b/i, v('bad_mapping', 'medium')],
  [/already (exists|received|processed|fulfilled)|\bduplicate\b/i, v('duplicate', 'medium')],
  [/cancell?ed|already (shipped|closed)/i, v('order_state', 'medium')],
  [/validation|must (be|have|match|not)|is required|malformed/i, v('bad_message', 'medium')],
];

/** Enough failing calls to say the trouble is the partner, not this message. */
const partnerFailing = (f: Facts) => !!f.recent && f.recent.failingMessages >= 3 && f.recent.failures / f.recent.attempts >= 0.5;

/**
 * The likely cause, from most to least certain: Daloy's own messages, the HTTP status, a documented
 * code, then the partner's wording. The same input always gives the same answer.
 */
export function classify(error: string, f: Facts): Verdict {
  // Sari Retail's faults are only final when it blames the request; otherwise the fault is its own.
  if (/^Sari Retail fault: /.test(error) && !f.permanent && f.subject === 'dead_letter') return v('partner_down', 'medium');
  for (const [re, verdict] of OWN_MESSAGES) if (re.test(error)) return verdict;

  const s = f.status;
  if (s === 401 || s === 403) return v('auth_expired', 'high');
  if (s === 429) return v('rate_limited', 'high');
  if (s === 408 || (s !== null && s >= 500)) return v('partner_down', 'high');
  if (/^[^:]{1,200}: HTTP \d{3} with an unreadable body/.test(error)) return v('partner_down', 'medium');
  if (/^[^:]{1,200}: no answer within \d+ ms$/.test(error)) return v('partner_down', 'high');

  if (f.code) return CODE_CAUSES[f.code];
  if (s !== null && s >= 400) {
    for (const [re, verdict] of REFUSALS) if (re.test(error)) return verdict;
    return s === 404 ? v('order_state', 'low') : v('bad_message', 'low');
  }
  // How Node's fetch reports a refused, reset or unresolved connection.
  if (f.partner && /^[^:]{1,200}: (fetch failed|terminated|other side closed|.*\b(ECONN\w+|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)\b)/.test(error)) return v('partner_down', 'high');
  if (partnerFailing(f)) return v('partner_down', 'low');
  return v('unknown', 'low');
}
