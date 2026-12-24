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

	public function test_idempotency_key_follows_the_body() {
		$first = Daloy_Order_Payload::build( $this->order(), '1007' );
		$key   = Daloy_Order_Payload::idempotency_key( 7, $first );
		$this->assertSame( $key, Daloy_Order_Payload::idempotency_key( 7, $first ) );
		$this->assertLessThanOrEqual( 255, strlen( $key ) );

		$first['lines'][0]['qty'] = 3;
		$this->assertNotSame( $key, Daloy_Order_Payload::idempotency_key( 7, $first ) );
	}
}
