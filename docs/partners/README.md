# Partner API reference (simulated)

Daloy integrates with five partner systems. All five are **simulators** that run inside the Daloy
server under `/sim/*`, with their own data (Postgres schema `sim`) and their own credentials.
Daloy's code reaches them only over HTTP, exactly as it would reach the real thing.

| Partner | What it is | Style | Doc |
|---|---|---|---|
| Shopify | Brand storefronts (one shop per brand) | GraphQL Admin API + signed webhooks | [shopify.md](shopify.md) |
| Palengke Marketplace | Fictional Shopee-style marketplace | Signed REST (Open API v2), polling | [palengke.md](palengke.md) |
| Sari Retail Group | Fictional B2B retail chain | SOAP 1.1 / XML both ways | [sari-retail.md](sari-retail.md) |
| Pantalan WMS | The 3PL's own warehouse system | REST + signed webhooks | [pantalan-wms.md](pantalan-wms.md) |
| Bilis Express | Fictional courier | REST + signed webhooks | [bilis-express.md](bilis-express.md) |

Credentials live in `sim.accounts` (created by `npm run seed`). Brands: Kape Tayo (`KAPE`),
Banig Home (`BANIG`), Lakad (`LAKAD`). All names, products and people are fictional.

## Signed webhooks (all partners except Shopify)

Headers `X-Sim-Timestamp` (unix seconds) and `X-Sim-Signature` = hex HMAC-SHA256 of
`<timestamp>.<raw body>` with the account's `webhookSecret`. Verify against the raw bytes, reject
timestamps more than 5 minutes old, and compare in constant time.

Webhook delivery: a non-2xx answer or no answer within 5 s is retried after 10 s, 1 min, 5 min
and 30 min (divided by `SIM_SPEED`); after the 5th failure the delivery is marked failed.
Deliveries can arrive **twice** or **out of order** (chaos), so receivers must be idempotent and
must not assume ordering.

## Chaos

Engineers can make any partner misbehave on purpose (`PUT /api/sim/chaos`, always with an
expiry of at most one hour):

| Setting | Effect |
|---|---|
| `latencyMs` | Every response is delayed |
| `errorRate` (0–1) | That share of requests answers 500 `{"error":"internal_error"}` |
| `rateLimitStorm` | Every request answers 429 with `Retry-After: 5` |
| `timeoutRate` (0–1) | Holds the request 30 s, then 504 |
| `malformedRate` (0–1) | 200 with a truncated body |
| `duplicateWebhookRate` (0–1) | Sends a webhook twice |
| `outOfOrderWebhooks` | Shuffles webhook delivery order |
| `expiredTokens` | Shopify/Palengke reject valid tokens as expired |
| `partialShipmentRate` (0–1) | WMS packs only part of an order (rest backordered) |
| `rejectSkus` | WMS treats these warehouse SKUs as unknown (422) |
| `cancelAfterPacking` | The shopper cancels the next order right after the WMS packs it |

Channel chaos (Shopify, Palengke, Sari Retail) is per brand account; WMS and carrier chaos is
global. Named scenarios (`POST /api/sim/scenarios/:name`): `carrier-429-storm` (2 min),
`shopify-outage` (Kape Tayo, 10 min), `wms-unknown-sku` (KAPE-0003, 5 min),
`cancel-after-packing` (Kape Tayo, 5 min).
