# Palengke Marketplace (simulated, Shopee-style)

Base URL: `{PUBLIC_BASE_URL}/sim/palengke/api/v2`. No webhooks: poll for orders.

## Signing

Every shop-level call carries query parameters `partner_id`, `timestamp` (unix seconds),
`access_token`, `shop_id` and `sign`:

```
sign = hex( HMAC-SHA256( partner_key, partner_id + path + timestamp + access_token + shop_id ) )
```

`path` is the part after the base host, starting `/api/v2/…` (no `/sim/palengke`, no query).
The token refresh call signs only `partner_id + path + timestamp`.

| Problem | Status | `error` |
|---|---|---|
| Unknown shop | 403 | `invalid_shop_id` |
| partner_id does not own the shop | 403 | `invalid_partner_id` |
| timestamp more than 300 s off | 403 | `invalid_timestamp` |
| Wrong sign | 403 | `invalid_sign` |
| Wrong access token | 401 | `invalid_access_token` |
| Expired access token | 401 | `token_expired` |
| More than 10 requests/s per shop | 429 | `too_many_requests` |

Responses: `{ "request_id", "error": "", "message": "", "response": { … } }`; errors carry a
non-empty `error` and `message`.

## Tokens

Access tokens live **4 hours**. `POST /auth/access_token/refresh` (query `partner_id`,
`timestamp`, `sign`; body `{ refresh_token, shop_id, partner_id }`) returns a new
`access_token`, a **new** `refresh_token` and `expire_in: 14400`. The old refresh token stops
working immediately, so store the new pair atomically and never refresh the same shop twice in
parallel.

## Endpoints

| Call | Notes |
|---|---|
| `GET /order/get_order_list?time_from&time_to&cursor&page_size` | Orders updated in the window (at most 15 days, else 400 `invalid_time_range`); `page_size` ≤ 100; returns `order_list[] { order_sn, order_status, update_time }`, `more`, `next_cursor` |
| `GET /order/get_order_detail?order_sn_list=a,b` | Up to 50; `item_list[] { model_sku, model_quantity_purchased, model_discounted_price }`, `recipient_address`, `buyer_username`, `total_amount` (number, PHP) |
| `POST /logistics/ship_order { order_sn, tracking_number }` | `READY_TO_SHIP` → `SHIPPED`; 400 `order_already_shipped`, `order_cancelled`, `order_not_found` |
| `POST /product/update_stock { item_sku, stock }` | 400 `item_not_found` for an unknown SKU |

Order statuses: `READY_TO_SHIP`, `SHIPPED`, `CANCELLED`.
