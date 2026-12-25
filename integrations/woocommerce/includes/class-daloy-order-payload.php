<?php
/**
 * WooCommerce order to Daloy order.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Builds the body of POST /v1/orders. Daloy refuses fields it does not know, so only documented
 * ones are sent.
 */
class Daloy_Order_Payload {

	/** Raise when the same order would produce a different body. */
	const VERSION = 2;

	const MAX_LINES = 100;
	const MAX_QTY   = 10000;
	const MAX_NOTES = 500;

	/**
	 * Build the body.
	 *
	 * @param WC_Order $order     Order.
	 * @param string   $reference Order reference, unique per brand.
	 * @return array|WP_Error Code "daloy_nothing_to_ship" when no line needs shipping.
	 */
	public static function build( WC_Order $order, $reference ) {
		if ( 'PHP' !== $order->get_currency() ) {
			return new WP_Error( 'daloy_currency', __( 'Daloy accepts only orders in Philippine pesos (PHP).', 'daloy-for-woocommerce' ) );
		}
		if ( '' === $reference || mb_strlen( $reference ) > 100 ) {
			return new WP_Error( 'daloy_reference', __( 'The order number must have 1 to 100 characters.', 'daloy-for-woocommerce' ) );
		}
		$lines = self::lines( $order );
		if ( is_wp_error( $lines ) ) {
			return $lines;
		}
		$ship_to = self::ship_to( $order );
		if ( is_wp_error( $ship_to ) ) {
			return $ship_to;
		}

		$customer = array( 'name' => self::cut( trim( $order->get_formatted_billing_full_name() ), 200 ) );
		if ( '' === $customer['name'] ) {
			$customer['name'] = $ship_to['name'];
		}
		$email = trim( (string) $order->get_billing_email() );
		if ( '' !== $email && mb_strlen( $email ) <= 200 ) {
			$customer['email'] = $email;
		}
		$phone = trim( (string) $order->get_billing_phone() );
		if ( '' !== $phone && mb_strlen( $phone ) <= 40 ) {
			$customer['phone'] = $phone;
		}

		$payload = array(
			'reference' => $reference,
			'customer'  => $customer,
			'shipTo'    => $ship_to,
			'lines'     => $lines,
			'currency'  => 'PHP',
		);

		$payload += self::money( $order, $lines );

		$notes = self::cut( trim( wp_strip_all_tags( (string) $order->get_customer_note() ) ), self::MAX_NOTES );
		if ( '' !== $notes ) {
			$payload['deliveryNotes'] = $notes;
		}
		$created = $order->get_date_created();
		if ( $created ) {
			$payload['placedAt'] = gmdate( 'Y-m-d\TH:i:s\Z', $created->getTimestamp() );
		}
		return $payload;
	}

	/**
	 * Shipping, the rest of the order total, and what the courier collects.
	 *
	 * Daloy adds up lines + shipping + other fees - discount. Everything the shop's total holds
	 * besides lines and shipping (order fees, items that need no shipping, money already refunded,
	 * rounding) goes in as one fee or discount, so Daloy's total is the shop's to the centavo.
	 *
	 * @param WC_Order $order Order.
	 * @param array    $lines Lines of the body.
	 * @return array
	 */
	private static function money( WC_Order $order, array $lines ) {
		$due      = max( 0, self::centavos( (float) $order->get_total() - (float) $order->get_total_refunded() ) );
		$shipping = max( 0, self::centavos( (float) $order->get_shipping_total() + (float) $order->get_shipping_tax() ) );
		$rest     = $due - $shipping;
		foreach ( $lines as $line ) {
			$rest -= $line['qty'] * $line['unitPriceMinor'];
		}

		$money = array( 'shippingFeeMinor' => $shipping );
		if ( $rest > 0 ) {
			$money['otherFeesMinor'] = $rest;
		} elseif ( $rest < 0 ) {
			$money['discountMinor'] = -$rest;
		}
		// "cod" is WooCommerce's own cash on delivery method. For every other one the courier collects nothing.
		if ( 'cod' === $order->get_payment_method() && $due > 0 ) {
			$money['paymentMethod']  = 'cod';
			$money['codAmountMinor'] = $due;
		} else {
			$money['paymentMethod'] = 'prepaid';
		}
		return $money;
	}

	/**
	 * Pesos to centavos.
	 *
	 * @param float $pesos Amount.
	 * @return int
	 */
	private static function centavos( $pesos ) {
		return (int) round( $pesos * 100 );
	}

	/**
	 * Idempotency-Key: the same for every try of the same body, new when the body changes.
	 *
	 * @param int   $order_id Order id.
	 * @param array $payload  Body.
	 * @return string
	 */
	public static function idempotency_key( $order_id, array $payload ) {
		return sprintf( 'woo-%d-v%d-%s', $order_id, self::VERSION, substr( hash( 'sha256', (string) wp_json_encode( $payload ) ), 0, 40 ) );
	}

	/**
	 * Lines that need shipping, less what was already refunded.
	 *
	 * @param WC_Order $order Order.
	 * @return array|WP_Error
	 */
	private static function lines( WC_Order $order ) {
		$lines = array();
		foreach ( $order->get_items() as $item_id => $item ) {
			$product = $item->get_product();
			if ( ! $product ) {
				/* translators: %s: product name. */
				return new WP_Error( 'daloy_product_missing', sprintf( __( 'The product "%s" no longer exists, so its SKU is unknown.', 'daloy-for-woocommerce' ), $item->get_name() ) );
			}
			if ( ! $product->needs_shipping() ) {
				continue;
			}
			$qty = (float) $item->get_quantity() - abs( (float) $order->get_qty_refunded_for_item( $item_id ) );
			if ( $qty <= 0 ) {
				continue;
			}
			if ( floor( $qty ) !== $qty || $qty > self::MAX_QTY ) {
				/* translators: %s: product name. */
				return new WP_Error( 'daloy_quantity', sprintf( __( 'The quantity of "%s" must be a whole number, at most 10,000.', 'daloy-for-woocommerce' ), $item->get_name() ) );
			}
			$sku = trim( (string) $product->get_sku() );
			if ( '' === $sku || mb_strlen( $sku ) > 100 ) {
				/* translators: %s: product name. */
				return new WP_Error( 'daloy_sku', sprintf( __( 'The product "%s" needs a SKU of 1 to 100 characters that matches the warehouse SKU.', 'daloy-for-woocommerce' ), $item->get_name() ) );
			}
			$line = array(
				'sku'            => $sku,
				'qty'            => (int) $qty,
				// What the customer paid for one unit, after discounts and with tax, in centavos.
				'unitPriceMinor' => max( 0, self::centavos( (float) $order->get_item_total( $item, true, false ) ) ),
			);

			$title = self::cut( trim( wp_strip_all_tags( $item->get_name() ) ), 300 );
			if ( '' !== $title ) {
				$line['title'] = $title;
			}
			$lines[] = $line;
		}
		if ( ! $lines ) {
			return new WP_Error( 'daloy_nothing_to_ship', __( 'Nothing in this order needs shipping.', 'daloy-for-woocommerce' ) );
		}
		if ( count( $lines ) > self::MAX_LINES ) {
			return new WP_Error( 'daloy_too_many_lines', __( 'Daloy accepts at most 100 lines per order.', 'daloy-for-woocommerce' ) );
		}
		return $lines;
	}

	/**
	 * Delivery address: shipping, or billing when the order has no shipping address.
	 *
	 * Checked here with Daloy's own rules, because an accepted order cannot be corrected later.
	 *
	 * @param WC_Order $order Order.
	 * @return array|WP_Error
	 */
	private static function ship_to( WC_Order $order ) {
		$type    = $order->has_shipping_address() ? 'shipping' : 'billing';
		$address = $order->get_address( $type );
		$get     = static function ( $field ) use ( $address ) {
			return isset( $address[ $field ] ) ? trim( (string) $address[ $field ] ) : '';
		};

		if ( 'PH' !== $get( 'country' ) ) {
			return new WP_Error( 'daloy_country', __( 'Daloy delivers only to addresses in the Philippines.', 'daloy-for-woocommerce' ) );
		}

		$name = trim( $get( 'first_name' ) . ' ' . $get( 'last_name' ) );
		if ( '' !== $get( 'company' ) ) {
			$name = '' === $name ? $get( 'company' ) : $name . ' (' . $get( 'company' ) . ')';
		}
		$line1  = implode( ', ', array_filter( array( $get( 'address_1' ), $get( 'address_2' ) ), 'strlen' ) );
		$states = WC()->countries->get_states( 'PH' );
		$state  = $get( 'state' );
		$ship   = array(
			'name'       => self::cut( $name, 200 ),
			'line1'      => $line1,
			'city'       => $get( 'city' ),
			'province'   => is_array( $states ) && isset( $states[ $state ] ) ? html_entity_decode( $states[ $state ], ENT_QUOTES, 'UTF-8' ) : $state,
			'postalCode' => $get( 'postcode' ),
			'country'    => 'PH',
		);

		if ( '' === $ship['name'] ) {
			return new WP_Error( 'daloy_address', __( 'The delivery address has no name.', 'daloy-for-woocommerce' ) );
		}
		if ( mb_strlen( $line1 ) < 3 || mb_strlen( $line1 ) > 300 ) {
			return new WP_Error( 'daloy_address', __( 'The street address must have 3 to 300 characters.', 'daloy-for-woocommerce' ) );
		}
		if ( mb_strlen( $ship['city'] ) < 2 || mb_strlen( $ship['city'] ) > 100 || mb_strlen( $ship['province'] ) > 100 ) {
			return new WP_Error( 'daloy_address', __( 'The city is missing, or the city or province is too long.', 'daloy-for-woocommerce' ) );
		}
		if ( 1 !== preg_match( '/\A\d{4}\z/', $ship['postalCode'] ) ) {
			return new WP_Error( 'daloy_address', __( 'The postal code must be 4 digits.', 'daloy-for-woocommerce' ) );
		}

		$phone = $get( 'phone' );
		if ( '' === $phone ) {
			$phone = trim( (string) $order->get_billing_phone() );
		}
		if ( '' !== $phone && mb_strlen( $phone ) <= 40 ) {
			$ship['phone'] = $phone;
		}
		return $ship;
	}

	/**
	 * Shorten text to a number of characters.
	 *
	 * @param string $text Text.
	 * @param int    $max  Most characters.
	 * @return string
	 */
	private static function cut( $text, $max ) {
		return mb_substr( $text, 0, $max );
	}
}
