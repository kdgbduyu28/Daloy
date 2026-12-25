<?php
/**
 * Shared helpers.
 *
 * @package Daloy_For_WooCommerce
 */

use PHPUnit\Framework\TestCase;

abstract class DaloyTestCase extends TestCase {

	const DALOY_ID = '11111111-2222-4333-8444-555555555555';

	/** @var Daloy_Settings */
	protected $settings;

	protected function setUp(): void {
		Fake::reset();
		$GLOBALS['wpdb'] = new Fake_Wpdb();
		Fake::$options   = array(
			Daloy_Settings::OPTION_URL    => 'https://api.example.test',
			Daloy_Settings::OPTION_KEY    => 'test-api-key',
			Daloy_Settings::OPTION_SECRET => 'test-webhook-secret',
		);
		$this->settings  = new Daloy_Settings();
	}

	/** A valid order, saved in the fake store. */
	protected function order( $id = 7 ) {
		$order           = new WC_Order();
		$order->id       = $id;
		$order->number   = '100' . $id;
		$order->billing  = array(
			'first_name' => 'Ana',
			'last_name'  => 'Reyes',
			'address_1'  => '1 Mabini St',
			'city'       => 'Cebu City',
			'state'      => 'CEB',
			'postcode'   => '6000',
			'country'    => 'PH',
			'email'      => 'ana@example.test',
			'phone'      => '09170000000',
		);
		$order->items    = array( 3 => new Fake_Item( 'Barako', 2, 249.5, new Fake_Product( 'KAPE-0001' ) ) );
		$order->total    = 499;
		Fake::$orders[ $id ] = $order;
		return $order;
	}

	/** Queue an HTTP answer. */
	protected function answer( $status, $body, array $headers = array() ) {
		Fake::$responses[] = array(
			'status'  => $status,
			'body'    => is_string( $body ) ? $body : json_encode( $body ),
			'headers' => $headers,
		);
	}

	/** An order as the API returns it. */
	protected function api_order( array $changes = array() ) {
		return $changes + array(
			'id'        => self::DALOY_ID,
			'reference' => '1007',
			'channel'   => 'api',
			'status'    => 'received',
			'placedAt'  => gmdate( 'Y-m-d\TH:i:s', 1766534400 ) . '.000Z',
			'updatedAt' => '2026-12-24T00:00:00.000Z',
			'lines'     => array(
				array(
					'sku'            => 'KAPE-0001',
					'qty'            => 2,
					'unitPriceMinor' => 24950,
				),
			),
			'shipments' => array(),
		);
	}
}
