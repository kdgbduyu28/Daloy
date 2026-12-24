import { PermanentError } from '../messaging/errors.js';
import type { CanonicalOrder } from '../orders/canonical.js';

/**
 * Field mapping without code: for a brand's shop, fill an order field from other fields the shop
 * sends (a barangay kept in "address line 2", a shorter item title). Daloy's own mapping runs
 * first; a rule then replaces one field, unless everything it names is blank.
 */
export type FieldSystem = 'shopify' | 'palengke';
type Values = Record<string, unknown>;
/** The shop's fields by key, whatever shape the order arrived in. Lines match the order's lines. */
export interface SourceValues {
  order: Values;
  lines: Values[];
}

interface Target {
  label: string;
  max: number;
  set(o: CanonicalOrder, v: string): void;
}
const ORDER_TARGETS = {
  'customer.name': { label: 'Customer name', max: 200, set: (o, v) => (o.customer.name = v) },
  'customer.email': { label: 'Customer email', max: 200, set: (o, v) => (o.customer.email = v) },
  'customer.phone': { label: 'Customer phone', max: 40, set: (o, v) => (o.customer.phone = v) },
  'shipTo.name': { label: 'Deliver to: name', max: 200, set: (o, v) => (o.shipTo.name = v) },
  'shipTo.line1': { label: 'Deliver to: street address', max: 300, set: (o, v) => (o.shipTo.line1 = v) },
  'shipTo.city': { label: 'Deliver to: city', max: 100, set: (o, v) => (o.shipTo.city = v) },
  'shipTo.province': { label: 'Deliver to: province', max: 100, set: (o, v) => (o.shipTo.province = v) },
  'shipTo.postalCode': { label: 'Deliver to: postal code', max: 20, set: (o, v) => (o.shipTo.postalCode = v) },
  'shipTo.phone': { label: 'Deliver to: phone', max: 40, set: (o, v) => (o.shipTo.phone = v) },
} as const satisfies Record<string, Target>;
const LINE_TARGETS = {
  'line.title': { label: 'Item title', max: 300 },
} as const;
export type FieldTarget = keyof typeof ORDER_TARGETS | keyof typeof LINE_TARGETS;

export const SEPARATORS = [' ', ', ', ' - '] as const;
export const MAX_SOURCES = 3;
export interface FieldRule {
  from: string[];
  separator: (typeof SEPARATORS)[number];
}
export type FieldRules = Partial<Record<FieldTarget, FieldRule>>;

export const FIELD_SOURCES: Record<FieldSystem, { order: Record<string, string>; line: Record<string, string> }> = {
  shopify: {
    order: {
      name: 'Delivery name', firstName: 'Delivery first name', lastName: 'Delivery last name', company: 'Company',
      address1: 'Address line 1', address2: 'Address line 2', city: 'City', province: 'Province', zip: 'Postal code',
      shipPhone: 'Delivery phone', email: 'Order email', phone: 'Order phone', note: 'Order note',
    },
    line: { title: 'Product title', variantTitle: 'Variant', vendor: 'Vendor', sku: 'SKU' },
  },
  palengke: {
    order: {
      buyer: 'Buyer username', name: 'Recipient name', phone: 'Recipient phone', fullAddress: 'Full address',
      city: 'City', state: 'Province', zipcode: 'Postal code', region: 'Region',
    },
    line: { itemName: 'Item name', modelSku: 'Model SKU' },
  },
};

/** The choices for the mapping screen. */
export const fieldChoices = (system: FieldSystem) => ({
  targets: [
    ...Object.entries(ORDER_TARGETS).map(([key, t]) => ({ key, label: t.label, scope: 'order' as const })),
    ...Object.entries(LINE_TARGETS).map(([key, t]) => ({ key, label: t.label, scope: 'line' as const })),
  ],
  sources: (['order', 'line'] as const).flatMap((scope) => Object.entries(FIELD_SOURCES[system][scope]).map(([key, label]) => ({ key, label, scope }))),
  separators: SEPARATORS,
  maxSources: MAX_SOURCES,
});

/** Checked when saved and again when read. Returns what is wrong, or the rules. */
export function checkRules(system: FieldSystem, raw: unknown): { ok: true; rules: FieldRules } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false, message }) as const;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('rules must be an object');
  const rules: FieldRules = {};
  for (const [target, r] of Object.entries(raw)) {
    const scope = Object.hasOwn(ORDER_TARGETS, target) ? 'order' : Object.hasOwn(LINE_TARGETS, target) ? 'line' : null;
    if (!scope) return bad(`unknown field ${target}`);
    const rule = r as Partial<FieldRule> | null;
    if (!Array.isArray(rule?.from) || rule.from.length < 1 || rule.from.length > MAX_SOURCES) return bad(`${target} needs 1 to ${MAX_SOURCES} sources`);
    const unknown = rule.from.find((k) => typeof k !== 'string' || !Object.hasOwn(FIELD_SOURCES[system][scope], k));
    if (unknown !== undefined) return bad(`${target} cannot come from ${String(unknown)}`);
    if (!SEPARATORS.includes(rule.separator as never)) return bad(`${target} has an unknown separator`);
    rules[target as FieldTarget] = { from: [...rule.from], separator: rule.separator! };
  }
  return { ok: true, rules };
}

/** The rules saved on a connection. */
export function savedRules(system: FieldSystem, config: Record<string, string>): FieldRules {
  if (!config.fieldRules) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(config.fieldRules);
  } catch {
    raw = null;
  }
  const r = checkRules(system, raw);
  if (!r.ok) throw new PermanentError(`the saved field mapping is not valid: ${r.message}`);
  return r.rules;
}

const join = (rule: FieldRule, values: Values, max: number) =>
  rule.from
    .map((k) => String(values[k] ?? '').trim())
    .filter(Boolean)
    .join(rule.separator)
    .slice(0, max);

/** Returns a new order; the one passed in is not changed. */
export function applyRules(order: CanonicalOrder, values: SourceValues, rules: FieldRules): CanonicalOrder {
  const o = structuredClone(order);
  for (const [key, t] of Object.entries(ORDER_TARGETS) as [keyof typeof ORDER_TARGETS, Target][]) {
    const rule = rules[key];
    const v = rule && join(rule, values.order, t.max);
    if (v) t.set(o, v);
  }
  const title = rules['line.title'];
  if (title) {
    o.lines.forEach((l, i) => {
      const v = join(title, values.lines[i] ?? {}, LINE_TARGETS['line.title'].max);
      if (v) l.title = v;
    });
  }
  return o;
}
