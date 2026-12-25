=== Daloy for WooCommerce ===
Contributors: kdgbduyu28
Tags: woocommerce, fulfillment, shipping, tracking
Requires at least: 6.5
Tested up to: 6.8
Requires PHP: 7.4
Stable tag: 1.1.0
License: MIT
License URI: https://opensource.org/license/mit

Sends WooCommerce orders to Daloy for fulfilment and brings tracking back.

== Description ==

* Sends an order in the background when it reaches a status you choose.
* Tries again after network errors, rate limits and server errors, without creating a second order.
* Saves tracking numbers from Daloy's signed webhooks and adds order notes.
* Sends the shipping fee, cash on delivery and the customer's note to the courier.
* Cancels the order in Daloy when you cancel it in WooCommerce, unless it has already shipped.
* Shows the Daloy status, the last error and a resend button on each order.
* Works with High-Performance Order Storage.

**What leaves your site.** For each order: the order number and date, the customer's name, email and phone, the delivery address, the customer's order note, the SKU, name, quantity and price of each item that needs shipping, the shipping fee, other fees or discounts, and whether the courier must collect cash and how much. When you cancel an order, that is sent too. It goes only to the API URL you enter.

**Limits of Daloy's API.** Orders must be in PHP and go to an address in the Philippines. SKUs must match the warehouse SKUs. Customer notes are cut to 500 characters. An order cannot be changed through the API once Daloy has it, and cannot be cancelled once any part of it has shipped. Version 1.1.0 needs a Daloy server that has `GET /v1/me` and `POST /v1/orders/:id/cancel`: update the server before the plugin.

== Installation ==

1. Install and activate the plugin. WooCommerce must be active.
2. Open WooCommerce > Daloy. Enter the API URL and API key, choose the statuses, and save.
3. Press "Test connection". It names the Daloy brand your API key belongs to.
4. Subscribe the webhook URL shown on that page, on any computer with curl:

`curl -X POST https://<api-host>/v1/webhooks -H "Authorization: Bearer <api key>" -H "Idempotency-Key: woocommerce-webhook-1" -H "Content-Type: application/json" -d '{"url":"https://<shop>/wp-json/daloy/v1/webhook","events":["order.received","order.shipped","order.cancelled","tracking.updated"]}'`

5. Save the `secret` from the answer as the webhook secret. Daloy shows it only once.

To keep secrets out of the database, set them in wp-config.php instead. Set the URL there too, so a shop manager cannot point the key at another server:

`define( 'DALOY_API_URL', 'https://<api-host>' );`
`define( 'DALOY_API_KEY', '<api key>' );`
`define( 'DALOY_WEBHOOK_SECRET', '<webhook secret>' );`

== Frequently Asked Questions ==

= An order says "Could not be sent" =

The box on the order shows why. Fix the cause (often a SKU or postal code), then press "Resend to Daloy".

= Tracking does not appear =

Daloy delivers webhooks only to public https addresses. Press "Refresh from Daloy" on the order to read its current state.

= Which price is sent? =

What the customer paid for one unit, after discounts and with tax, rounded to the centavo.

= How is cash on delivery sent? =

Orders paid with WooCommerce's own "Cash on delivery" method tell the courier to collect the order total, less refunds made before the order was sent. For every other method, including other plugins' cash on delivery methods, the courier collects nothing. A refund made after the order was sent does not change the amount.

= What happens when I cancel an order? =

The plugin asks Daloy in the background and tries again if Daloy cannot be reached. The order notes say how it ended: cancelled, or too late because it had shipped. If the plugin gives up, press "Try to cancel again" on the order. Refunding an order does not cancel it in Daloy: change its status to Cancelled if it should not ship.

When Daloy cancels an order, the plugin adds a note but leaves the WooCommerce status to you.

= What does deleting the plugin remove? =

Its settings, its table and its queued actions. Daloy ids and tracking stay on the orders unless `WC_REMOVE_ALL_DATA` is true in wp-config.php.

== Changelog ==

= 1.1.0 =
* Sends the shipping fee, other fees and discounts, cash on delivery and the customer's note.
* Cancels orders in Daloy.
* "Test connection" names the brand the API key belongs to.

= 1.0.0 =
* First version.
