<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class OrderPayloadTest extends DaloyTestCase {

	public function test_builds_exactly_the_documented_body() {
		$this->assertSame(
			array(
				'reference' => '1007',
				'customer'  => array(
					'name'  => 'Ana Reyes',
					'email' => 'ana@example.test',
					'phone' => '09170000000',
				),
				'shipTo'    => array(
					'name'       => 'Ana Reyes',
					'line1'      => '1 Mabini St',
					'city'       => 'Cebu City',
					'province'   => 'Cebu',
					'postalCode' => '6000',
					'country'    => 'PH',
					'phone'      => '09170000000',
				),
				'lines'     => array(
					array(
						'sku'            => 'KAPE-0001',
						'qty'            => 2,
						'unitPriceMinor' => 24950,
						'title'          => 'Barako',
					),
				),
				'currency'  => 'PHP',
				'shippingFeeMinor' => 0,
				'paymentMethod' => 'prepaid',
				'placedAt'  => '2025-12-24T00:00:00Z',
			),
			Daloy_Order_Payload::build( $this->order(), '1007' )
		);
	}

	public function test_leaves_out_virtual_and_refunded_items() {
		$order              = $this->order();
		$order->items[4]    = new Fake_Item( 'E-book', 1, 10, new Fake_Product( 'EBOOK', false ) );
		$order->items[5]    = new Fake_Item( 'Mug', 1, 10, new Fake_Product( 'MUG' ) );
		$order->refunded[5] = 1;
		$order->refunded[3] = 1;

		$lines = Daloy_Order_Payload::build( $order, '1007' )['lines'];
		$this->assertCount( 1, $lines );
		$this->assertSame( 1, $lines[0]['qty'] );
	}

	/** @dataProvider problems */
	public function test_refuses_what_daloy_would_refuse( $change, $code ) {
		$order = $this->order();
		$change( $order );
		$this->assertSame( $code, Daloy_Order_Payload::build( $order, '1007' )->get_error_code() );
	}

	public function problems() {
		return array(
			'currency'      => array( function ( $o ) { $o->currency = 'USD'; }, 'daloy_currency' ),
			'country'       => array( function ( $o ) { $o->billing['country'] = 'US'; }, 'daloy_country' ),
			'postal code'   => array( function ( $o ) { $o->billing['postcode'] = '600'; }, 'daloy_address' ),
			'no sku'        => array( function ( $o ) { $o->items[3]->product->sku = ''; }, 'daloy_sku' ),
			'part quantity' => array( function ( $o ) { $o->items[3]->qty = 1.5; }, 'daloy_quantity' ),
			'nothing'       => array( function ( $o ) { $o->items[3]->product->ships = false; }, 'daloy_nothing_to_ship' ),
		);
	}

	/** The total Daloy works out from a body. */
	private static function daloy_total( array $body ) {
		$total = $body['shippingFeeMinor'] + ( $body['otherFeesMinor'] ?? 0 ) - ( $body['discountMinor'] ?? 0 );
		foreach ( $body['lines'] as $line ) {
			$total += $line['qty'] * $line['unitPriceMinor'];
		}
		return $total;
	}

	public function test_cash_on_delivery_collects_the_whole_total() {
		$order                 = $this->order();
		$order->payment_method = 'cod';
		$order->shipping_total = 150;
		$order->shipping_tax   = 18;
		$order->total          = 717; // 499 + 168 shipping + a 50 peso fee.

		$body = Daloy_Order_Payload::build( $order, '1007' );
		$this->assertSame( 16800, $body['shippingFeeMinor'] );
		$this->assertSame( 5000, $body['otherFeesMinor'] );
		$this->assertArrayNotHasKey( 'discountMinor', $body );
		$this->assertSame( 'cod', $body['paymentMethod'] );
		$this->assertSame( 71700, $body['codAmountMinor'] );
		$this->assertSame( 71700, self::daloy_total( $body ) );
	}

	public function test_money_already_refunded_is_not_collected() {
		$order                 = $this->order();
		$order->payment_method = 'cod';
		$order->total_refunded = 99.5;

		$body = Daloy_Order_Payload::build( $order, '1007' );
		$this->assertSame( 9950, $body['discountMinor'] );
		$this->assertSame( 39950, $body['codAmountMinor'] );
		$this->assertSame( 39950, self::daloy_total( $body ) );
	}

	public function test_rounded_unit_prices_do_not_change_the_total() {
		$order                  = $this->order();
		$order->payment_method  = 'cod';
		$order->items[3]->qty   = 3;
		$order->items[3]->price = 100 / 3; // 33.33 each: a centavo short of 100.
		$order->total           = 100;

		$body = Daloy_Order_Payload::build( $order, '1007' );
		$this->assertSame( 1, $body['otherFeesMinor'] );
		$this->assertSame( 10000, $body['codAmountMinor'] );
		$this->assertSame( 10000, self::daloy_total( $body ) );
	}

	public function test_nothing_to_collect_is_prepaid() {
		$order                 = $this->order();
		$order->payment_method = 'cod';
		$order->total          = 0;

		$body = Daloy_Order_Payload::build( $order, '1007' );
		$this->assertSame( 'prepaid', $body['paymentMethod'] );
		$this->assertArrayNotHasKey( 'codAmountMinor', $body );
	}

	public function test_sends_the_customer_note_as_plain_text_and_not_too_long() {
		$order                = $this->order();
		$order->customer_note = " <b>Blue gate</b>\nRing twice ";
		$this->assertSame( "Blue gate\nRing twice", Daloy_Order_Payload::build( $order, '1007' )['deliveryNotes'] );

		$order->customer_note = str_repeat( 'ñ', 600 );
		$this->assertSame( 500, mb_strlen( Daloy_Order_Payload::build( $order, '1007' )['deliveryNotes'] ) );
	}

	public function test_idempotency_key_follows_the_body() {
		$first = Daloy_Order_Payload::build( $this->order(), '1007' );
		$key   = Daloy_Order_Payload::idempotency_key( 7, $first );
		$this->assertSame( $key, Daloy_Order_Payload::idempotency_key( 7, $first ) );
		$this->assertLessThanOrEqual( 255, strlen( $key ) );

		$first['lines'][0]['qty'] = 3;
		$this->assertNotSame( $key, Daloy_Order_Payload::idempotency_key( 7, $first ) );
	}
}
