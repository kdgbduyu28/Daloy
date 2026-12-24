import { Type, type Static } from '@sinclair/typebox';

/** An optional amount in centavos, at most ₱10 million. */
const Money = (description: string, minimum = 0) => Type.Optional(Type.Integer({ minimum, maximum: 1_000_000_000, description }));

/** Daloy's own order shape. Every channel's order is normalized into this before anything else. */
export const CanonicalOrderSchema = Type.Object(
  {
    channel: Type.Union([Type.Literal('shopify'), Type.Literal('palengke'), Type.Literal('retailer'), Type.Literal('api')]),
    channelOrderId: Type.String({ minLength: 1, maxLength: 100 }),
    channelOrderNumber: Type.String({ minLength: 1, maxLength: 100 }),
    customer: Type.Object({
      name: Type.String({ maxLength: 200 }),
      email: Type.Optional(Type.String({ maxLength: 200 })),
      phone: Type.Optional(Type.String({ maxLength: 40 })),
    }),
    shipTo: Type.Object({
      name: Type.String({ maxLength: 200 }),
      line1: Type.String({ maxLength: 300 }),
      city: Type.String({ maxLength: 100 }),
      province: Type.String({ maxLength: 100 }),
      postalCode: Type.String({ maxLength: 20 }),
      country: Type.Literal('PH'),
      phone: Type.Optional(Type.String({ maxLength: 40 })),
    }),
    lines: Type.Array(
      Type.Object({
        channelSku: Type.String({ minLength: 1, maxLength: 100 }),
        /** The channel's own line id (a Sari PO line number is needed for ship notices). */
        lineRef: Type.Optional(Type.String({ maxLength: 100 })),
        title: Type.Optional(Type.String({ maxLength: 300 })),
        qty: Type.Integer({ minimum: 1, maximum: 10_000 }),
        unitPriceMinor: Type.Integer({ minimum: 0 }),
      }),
      { minItems: 1, maxItems: 100 },
    ),
    currency: Type.Literal('PHP'),
    shippingFeeMinor: Money('What the buyer pays for shipping, in centavos.'),
    otherFeesMinor: Money('Anything else added to the lines (payment fees, gift wrap, items Daloy does not ship), in centavos.'),
    discountMinor: Money('Discount on the whole order that is not already in the unit prices, in centavos.'),
    paymentMethod: Type.Optional(
      Type.Union([Type.Literal('prepaid'), Type.Literal('cod')], { description: 'cod: the courier collects codAmountMinor. prepaid: the courier collects nothing.' }),
    ),
    codAmountMinor: Money('Cash the courier collects, in centavos. Required with paymentMethod "cod", and at most the order total.', 1),
    deliveryNotes: Type.Optional(Type.String({ maxLength: 500, description: 'Note for the courier, such as a landmark.' })),
    placedAt: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

export type CanonicalOrder = Static<typeof CanonicalOrderSchema>;
export type ShipTo = CanonicalOrder['shipTo'];

/** What the buyer pays: the lines, plus shipping and fees, less the order discount. */
export const orderTotalMinor = (o: Pick<CanonicalOrder, 'shippingFeeMinor' | 'otherFeesMinor' | 'discountMinor'> & { lines: { qty: number; unitPriceMinor: number }[] }) =>
  o.lines.reduce((s, l) => s + l.qty * l.unitPriceMinor, 0) + (o.shippingFeeMinor ?? 0) + (o.otherFeesMinor ?? 0) - (o.discountMinor ?? 0);
