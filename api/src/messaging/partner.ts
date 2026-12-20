import type { SimSystem } from '../db/schema.js';
import type { Envelope } from './envelope.js';

export const PARTNERS = ['shopify', 'palengke', 'retailer', 'wms', 'carrier'] as const satisfies readonly SimSystem[];

/** One warehouse and one courier serve every brand; each sales channel is a brand's own shop. */
export const isShared = (p: SimSystem): boolean => p === 'wms' || p === 'carrier';

const COMMAND_PARTNER: Record<string, (payload: Record<string, unknown>) => unknown> = {
  'wms.submit': () => 'wms',
  'wms.label': () => 'wms',
  'wms.cancel': () => 'wms',
  'carrier.label': () => 'carrier',
  'carrier.void': () => 'carrier',
  'channel.fulfill': (p) => p.channel,
  'channel.cancel': (p) => p.channel,
  'channel.inventory': (p) => p.system,
  'partner.webhook': (p) => p.system,
};

/** The partner a message talks to, or came from. Null for Daloy's own messages (and /v1 orders). */
export function partnerOf(env: Pick<Envelope, 'type' | 'payload'>): SimSystem | null {
  const p = COMMAND_PARTNER[env.type]?.((env.payload ?? {}) as Record<string, unknown>);
  return PARTNERS.find((x) => x === p) ?? null;
}
