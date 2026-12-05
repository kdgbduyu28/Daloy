# Shopify (simulated)

Base URL: `{PUBLIC_BASE_URL}/sim/shopify/{shopDomain}/admin/api/2026-01/graphql.json` (POST).
Shops: `kape-tayo.myshopify.test`, `banig-home.myshopify.test`, `lakad.myshopify.test`.

## Authentication

Header `X-Shopify-Access-Token: shpat_…`. A wrong token answers **401**
`{"errors":"[API] Invalid API key or access token (unrecognized login or wrong password)"}`.

## Requests

Body: `{ "operationName": "...", "variables": { ... }, "query": "..." }`.

**Simulator limitation:** the simulator dispatches on `operationName` and ignores the `query`
text. Send a real query anyway, so the same code works against a real store.

GraphQL errors (bad variables, unknown operation, bad cursor) answer **HTTP 200** with
`{"errors":[{"message":"..."}]}`. Business errors come back as `userErrors` inside `data`.
Always check both.

| operationName | Variables | Returns |
|---|---|---|
| `OrdersSince` | `updatedAtMin` (ISO time), `after` (cursor) | `data.orders.nodes[]`, `pageInfo { hasNextPage, endCursor }`; 25 per page, oldest update first |
| `OrderCancelState` | `id` (`gid://shopify/Order/<n>`) | `data.order { id, cancelledAt }` |
| `FulfillmentCreate` | `orderId`, `trackingNumber`, `trackingCompany` | `data.fulfillmentCreate { fulfillment { id, status }, userErrors[] }`; a cancelled order gives `userErrors: [{ field: ["orderId"], message: "Order is cancelled" }]` |
| `InventorySet` | `sku`, `available` | `data.inventorySetQuantities.userErrors[]` (unknown SKU is a userError) |

Order node fields: `id`, `name` (`#5000123`), `createdAt`, `updatedAt`, `cancelledAt`,
`email`, `phone`, `shippingAddress { address1 city province zip countryCodeV2 phone name }`,
`lineItems.nodes[] { id sku title quantity originalUnitPriceSet.shopMoney { amount currencyCode } }`,
`totalPriceSet`. Money is a decimal **string** (`"450.00"`), currency `PHP`.

## Rate limits

Leaky bucket per shop: 40 requests burst, 2 per second refill. Over the limit: **429**
`{"errors":"Throttled"}` with `Retry-After: 1`.

## Webhooks

Topics `orders/create` and `orders/cancelled`, POSTed to the shop's webhook URL.

- Body: the order in the **REST shape** (snake_case: `id` number, `admin_graphql_api_id`,
  `line_items[] { sku quantity price }`, `shipping_address`, `total_price`, `cancelled_at`).
  This is not the GraphQL shape; map both.
- Headers: `X-Shopify-Topic`, `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id` (unique per
  event; use it to drop duplicates), `X-Shopify-API-Version`, `X-Shopify-Hmac-Sha256` =
  **base64** HMAC-SHA256 of the raw body with the shop's webhook secret.
- Webhooks can be late, duplicated or missing. Reconcile with `OrdersSince` on a schedule.
