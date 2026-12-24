# Bilis Express (simulated courier)

Base URL `{PUBLIC_BASE_URL}/sim/bilis/v1`, header `Authorization: Bearer <apiKey>`. One account
for the whole 3PL; each call names the brand with `clientCode` (unknown: **400**
`unknown_client_code`). A wrong key: **401**.

## Endpoints

| Call | Result |
|---|---|
| `POST /rates { clientCode, parcel, shipTo }` | `rates[] { service: STANDARD \| EXPRESS, amountMinor, currency: "PHP", etaDays }` |
| `POST /shipments { clientCode, service, parcel, shipTo, reference, codAmountMinor?, deliveryNotes? }` | **201** `{ trackingNumber: "BX" + 10 digits, labelUrl, status: "label_created", amountMinor, … }`. The same `clientCode` + `reference` again: **200** with the same shipment, so retries never buy two labels |
| `GET /shipments/:trackingNumber` | Status and `events[] { status, at }` |
| `POST /shipments/:trackingNumber/void` | Before pickup: 200; after pickup: **409** `already_picked_up` |
| `GET /labels/:trackingNumber` | Printable label (plain text in the simulator) |

`parcel`: `{ weightGrams ≤ 70000, lengthCm, widthCm, heightCm ≤ 200 }`. `shipTo` needs `city`
and a 4-digit `postalCode`.

`codAmountMinor` is the cash the courier collects at the door, in centavos (at least 1; leave it out for
prepaid parcels). It is printed on the label. `deliveryNotes` (up to 500 characters) goes to the rider's
app, not on the label, because label URLs are public.

**Tariff:** chargeable weight is the larger of the actual weight and L×W×H/3500 kg. STANDARD is
₱85 for the first 500 g plus ₱25 per extra 500 g within Metro Manila (postal codes 1000–1999),
₱120 + ₱40 elsewhere; EXPRESS is 1.8× STANDARD.

## Tracking

`label_created` → `picked_up` (once the warehouse has shipped the parcel) → `in_transit` →
`out_for_delivery` → `delivered`. Each step POSTs a signed `tracking.updated` webhook (see
[README](README.md)) to the carrier account's webhook URL:

```json
{ "event": "tracking.updated", "trackingNumber": "BX0123456789", "clientCode": "KAPE",
  "reference": "…", "status": "in_transit", "at": "…", "events": [ … ] }
```

Steps can arrive late, twice or out of order: use `events` (full history) and never move a
shipment backwards.

**Rate limits:** normally none; during a "carrier 429 storm" every call answers 429 with
`Retry-After: 5`. Respect it.
