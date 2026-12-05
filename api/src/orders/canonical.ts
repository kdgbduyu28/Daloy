import { Type, type Static } from '@sinclair/typebox';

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
    placedAt: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

export type CanonicalOrder = Static<typeof CanonicalOrderSchema>;
export type ShipTo = CanonicalOrder['shipTo'];
