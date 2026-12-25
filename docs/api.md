# Daloy public API (v1)

The public API lets Pantalan Logistics' client brands create orders, follow them, read stock and
receive webhooks without the dashboard. The interactive reference (OpenAPI 3.1, generated from the
same schemas the server validates with) is at **`/docs`** on the API server; the raw document is at
`/docs/json`.

All examples use `https://<api-host>`.

## Authentication

Every request needs a brand API key:

```
Authorization: Bearer dly_…
```

Pantalan admins create keys in the dashboard (**API keys**). A key is shown once; Daloy stores only
its SHA-256 hash. A key belongs to one brand and only ever sees that brand's data. A missing,
unknown or revoked key gets `401 unauthorized`.

`GET /v1/me` tests a key without changing anything. It answers with the brand the key belongs to and
the key's name in the dashboard:

```json
{ "brand": { "id": "…", "slug": "kape-tayo", "name": "Kape Tayo" }, "apiKey": { "id": "…", "name": "Web shop" } }
```

## Idempotency

Every `POST` needs an `Idempotency-Key` header (1–255 characters; a UUID is a good choice). Daloy
keeps the key with the response for 24 hours:

- the same key and the same body again → the first response, with `Idempotent-Replayed: true`;
- the same key with a different body → `422 idempotency_key_reused`;
- two identical requests at the same moment → one is carried out, both get its response;
- a request that failed (4xx/5xx) is not stored, so it can be retried with the same key.

Retry a timed-out `POST` with the **same** key. After 24 hours an order is still protected by its
`reference` (`409 duplicate_reference`).

## Rate limits

120 requests per minute per key (configurable per deployment). Over the limit: `429 rate_limited`
with `Retry-After` (seconds) and `x-ratelimit-*` headers.

## Errors

Every error has the same shape and an HTTP status:

```json
{ "error": "unknown_sku", "message": "Unknown SKU(s): KAPE-9999", "skus": ["KAPE-9999"] }
```

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_request` | The body or query does not match the schema (unknown fields are refused, not ignored) |
| 400 | `idempotency_key_required` | A `POST` without `Idempotency-Key` |
| 400 | `invalid_cursor` | A cursor this API did not return |
| 401 | `unauthorized` | No valid API key |
| 404 | `not_found` | No such resource **for this brand** |
| 409 | `duplicate_reference` | An order with this `reference` exists (`orderId` included) |
| 409 | `already_shipped` | Cancelling an order that has shipped, or partly shipped |
| 409 | `subscription_disabled` | Resend to a switched-off subscription |
| 422 | `unknown_sku`, `invalid_cod_amount`, `invalid_discount`, `idempotency_key_reused`, `url_not_allowed`, `too_many_subscriptions` | See the endpoint |
| 429 | `rate_limited` | See rate limits |
| 500 | `internal_error` | Our fault; quote the `x-correlation-id` response header |

## Pagination

Lists return `{ "data": [...], "nextCursor": "…" | null }`, newest first. Pass `cursor=<nextCursor>`
for the next page; `limit` is 1–100 (default 50). Cursors are opaque.

## Orders

- `POST /v1/orders` creates a manual or B2B order. Lines name **warehouse SKUs** (as `GET /v1/stock`
  lists them); unknown SKUs are refused before anything is stored. `currency` is `PHP`; prices are
  in centavos (`unitPriceMinor`). `reference` is your own order number and must be unique.
- `GET /v1/orders?status&channel&reference&updatedSince&limit&cursor` lists orders from every
  channel (Shopify, Palengke, Sari Retail, API).
- `GET /v1/orders/:id` returns one order with its shipments (carrier, tracking number and parcel
  events) and its timeline.
- `POST /v1/orders/:id/cancel` cancels an order that has not shipped.

### Shipping, payment and delivery notes

All optional on `POST /v1/orders`, and returned by `GET /v1/orders/:id` when the order has them.
Amounts are whole centavos, at most 1,000,000,000 (₱10 million).

| Field | Meaning |
| --- | --- |
| `shippingFeeMinor` | What the buyer pays for shipping |
| `otherFeesMinor` | Anything else added to the lines: payment fees, gift wrap, items Daloy does not ship |
| `discountMinor` | A discount on the whole order that is not already in the unit prices |
| `paymentMethod` | `cod`: the courier collects `codAmountMinor`. `prepaid`: the courier collects nothing |
| `codAmountMinor` | Cash to collect, at least 1. Required with `cod`, refused without it, and at most the order total |
| `deliveryNotes` | A note for the courier, up to 500 characters. Personal data: it is stored like the address and never logged |

`totalMinor` is lines + shipping + other fees − discount. Without these fields it is the sum of the
lines, as before, and the courier is told nothing about payment.

If the warehouse splits an order, each parcel collects the share of the COD amount that its goods are
worth, and the last parcel collects the rest.

### Cancelling

`POST /v1/orders/:id/cancel` takes an optional body `{ "reason": "…" }` (up to 200 characters, shown to
warehouse staff, so leave personal data out). It works on orders from any channel. For Shopify,
Palengke and Sari Retail orders, Daloy's staff are also asked to cancel the order there.

| Answer | Meaning |
| --- | --- |
| `200`, `status: "cancelled"` | Cancelled. Nothing will ship |
| `202`, `status: "cancelling"` | Daloy is stopping the order at the warehouse and voiding any label |
| `409 already_shipped` | A parcel has left, so it is too late. Arrange a return |

**`202` is not a promise.** The warehouse may have handed over the parcel moments before. Wait for the
webhook: `order.cancelled` means it was stopped. `order.shipped` means it was too late, and the order
ends as `return_expected`. If the warehouse does not answer, the order ends as `needs_attention` and
Daloy's staff finish the cancellation.

Cancelling again is safe: it gives the current state, and `order.cancelled` is created only once. Use a
new `Idempotency-Key` to get the current state; the same key repeats the first answer.

## Stock

`GET /v1/stock?sku` returns `onHand`, `reserved` and `available` (`onHand − reserved − safety
buffer`) per warehouse SKU.

## Webhooks

Subscribe an HTTPS endpoint to events. Up to 10 subscriptions per brand.

- `POST /v1/webhooks { url, events, description? }` → includes `secret` (**shown only here**)
- `GET /v1/webhooks`, `GET|PATCH|DELETE /v1/webhooks/:id`
- `POST /v1/webhooks/:id/rotate-secret` → a new `secret`
- `GET /v1/webhooks/:id/deliveries?status&limit&cursor`
- `POST /v1/webhook-deliveries/:id/resend`
- `GET /v1/events?type&limit&cursor` — the last 30 days of events, to catch up after an outage

URLs must be `https` on a public address (ports 443, 80 or 8443). Private, loopback, link-local
and similar addresses are refused, when the subscription is saved and again before every delivery.

### Events

`events` takes any of these, or `"*"` for all:

| Event | `data` |
| --- | --- |
| `order.received` | `orderId`, `reference`, `channel`, `status` |
| `order.shipped` | `orderId`, `reference`, `shipment`, `trackingNumber`, `carrier`, `partial` (one per parcel; `partial: true` while units are backordered) |
| `order.cancelled` | `orderId`, `reference` |
| `tracking.updated` | `orderId`, `reference`, `shipment`, `trackingNumber`, `status` (never moves backwards) |
| `inventory.changed` | `sku`, `onHand`, `available` (when the warehouse count changes) |

A delivery is a `POST` with this body:

```json
{ "id": "6f1c…", "type": "order.shipped", "createdAt": "2026-12-09T10:00:00.000Z", "apiVersion": "v1", "data": { … } }
```

and these headers: `Daloy-Event-Id`, `Daloy-Event-Type`, `Daloy-Delivery-Id`,
`Daloy-Delivery-Attempt`, `Daloy-Signature`.

### Verifying `Daloy-Signature`

`Daloy-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Verify over the
**raw** body bytes, and reject old timestamps:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(secret, rawBody, header, toleranceSec = 300) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return v1.length === expected.length && timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}
```

### Delivery, retries and duplicates

- Answer any `2xx` within 10 seconds; do slow work after answering. Redirects are not followed.
- Other answers, timeouts and connection errors are retried after **30 s, 2 min, 10 min, 1 h and
  6 h** (6 attempts in all), then the delivery is marked failed. Resend it from the API or the
  dashboard.
- `410 Gone` switches the subscription off at once; so do **20 failed deliveries in a row**. Turn
  it back on with `PATCH /v1/webhooks/:id { "enabled": true }`.
- Delivery is **at least once**: the same event can arrive twice (for example after a resend, or
  if Daloy restarts between sending and recording). Deduplicate on `Daloy-Event-Id`. Events for
  one order can arrive out of order; use `createdAt` and `GET /v1/orders/:id` for the current state.

## Versioning and deprecation

- The major version is in the URL (`/v1`). Webhook bodies carry `apiVersion`.
- Additive changes ship in v1 without notice: new fields in responses or event `data`, new event
  types, new optional parameters, new endpoints. **Clients must ignore fields they do not know.**
  (Requests stay strict: Daloy refuses unknown fields so typos are caught.)
- Breaking changes (removing or renaming a field, changing a type or meaning, a new required
  parameter) only come in a new major version (`/v2`).
- When a version is deprecated, every response from it carries `Deprecation` (RFC 9745) and
  `Sunset` (RFC 8594) headers and a `Link` to the migration notes, for **at least 6 months** before
  it is removed. Brands with active keys are told directly.
