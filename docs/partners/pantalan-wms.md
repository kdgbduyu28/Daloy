# Pantalan WMS (simulated)

The 3PL's warehouse system, shared by all brands. Base URL `{PUBLIC_BASE_URL}/sim/wms/v1`,
header `X-Api-Key`. Every order names its brand with `clientCode` (`KAPE`, `BANIG`, `LAKAD`).
SKUs are **warehouse SKUs** (`KAPE-0001`), not channel SKUs (`KT-ARABICA-250`).

## Endpoints

| Call | Result |
|---|---|
| `POST /orders { clientCode, externalRef, channelOrderNumber?, lines: [{ sku, qty }], shipTo }` | **201** accepted, stock reserved. Same `clientCode` + `externalRef` again: **200** with the existing order (idempotent). **422** `{ error: "unknown_sku", skus }` or `{ error: "insufficient_stock", skus }`. **400** `unknown_client_code`, `duplicate_sku` or a schema error |
| `GET /orders/:id` | The order |
| `POST /orders/:id/label { trackingNumber, labelUrl }` | Only from `packed` → `labelled`; else **409** `{ error: "invalid_state", status }` |
| `POST /orders/:id/cancel` | From `accepted`, `picking`, `packed`, `labelled` → `cancelled` (stock released); already cancelled: 200; after shipping: **409** `already_shipped` |
| `GET /inventory?clientCode=KAPE` | `items[] { sku, onHand, reserved, available }` |

Send `channelOrderNumber` (the Shopify `#5000123`, Palengke order_sn or Sari PO number): the
warehouse prints it on the packing slip.

## Order lifecycle

`accepted` → (about 1 min) `picking` → (about 2 min) `packed` → *waits for a label* →
`labelled` → (about 1 min) `shipped`. Times are divided by `SIM_SPEED`.

A cancel and the move to `shipped` can race; exactly one wins. If the cancel loses you get 409
and an `order.shipped` webhook.

## Webhooks

POSTed to the WMS account's webhook URL, signed (`X-Sim-Signature`, see [README](README.md)):

```json
{ "event": "order.packed", "orderId": "…", "externalRef": "…", "clientCode": "KAPE",
  "channelOrderNumber": "#5000123", "at": "…", "data": { "packed": {
    "weightGrams": 670, "dims": { "lengthCm": 30, "widthCm": 20, "heightCm": 11 },
    "lines": [{ "sku": "KAPE-0001", "qty": 1 }], "backordered": [{ "sku": "KAPE-0001", "qty": 1 }] } } }
```

`order.packed` carries the parcel weight and size (buy the label with these). `backordered` is
non-empty for a **partial shipment**: tell the channel only about the packed lines.
`order.shipped` carries `data.trackingNumber`.
