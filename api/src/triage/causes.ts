/** Why a message or a partner fails. One runbook each in api/runbooks, named after the cause. */
export const CAUSES = [
  'auth_expired',
  'rate_limited',
  'partner_down',
  'bad_mapping',
  'bad_address',
  'duplicate',
  'order_state',
  'bad_message',
  'setup_missing',
  'daloy_bug',
  'unknown',
] as const;
export type Cause = (typeof CAUSES)[number];

/** What staff can record as the real cause. */
export const REAL_CAUSES = CAUSES.filter((c) => c !== 'unknown');

export const isCause = (v: unknown): v is Cause => CAUSES.includes(v as Cause);
