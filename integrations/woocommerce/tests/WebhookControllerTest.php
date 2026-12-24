<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class WebhookControllerTest extends DaloyTestCase {

	/** @var Daloy_Webhook_Controller */
	private $controller;

	protected function setUp(): void {
		parent::setUp();
		$log              = new class() extends Daloy_Event_Log {
			private $seen = array();

			public function claim( $event_id ) {
				$new                     = ! isset( $this->seen[ $event_id ] );
				$this->seen[ $event_id ] = true;
				return $new;
			}

			public function release( $event_id ) {
				unset( $this->seen[ $event_id ] );
			}
		};
		$this->controller = new Daloy_Webhook_Controller( $this->settings, $log );
	}

	private function request( $n, $type, array $data, $at = '2026-12-24T10:00:00.000Z' ) {
		$body = json_encode(
			array(
				'id'         => sprintf( '00000000-0000-4000-8000-%012d', $n ),
				'type'       => $type,
				'createdAt'  => $at,
				'apiVersion' => 'v1',
				'data'       => $data + array( 'orderId' => self::DALOY_ID, 'reference' => '1007' ),
			)
		);
		return new WP_REST_Request( $body, array( 'daloy_signature' => self::sign( $body, time() ) ) );
	}

	private static function sign( $body, $t, $secret = 'test-webhook-secret' ) {
		return "t=$t,v1=" . hash_hmac( 'sha256', "$t.$body", $secret );
	}

	private function sent_order() {
		$order = $this->order();
		$order->update_meta_data( Daloy_Order_Data::ID, self::DALOY_ID );
		return $order;
	}

	public function test_signature() {
		$ok = static function ( $header, $secret = 'test-webhook-secret' ) {
			return Daloy_Webhook_Controller::verify( $header, '{}', $secret, 1000 );
		};
		$this->assertTrue( $ok( self::sign( '{}', 1000 ) ) );
		$this->assertTrue( $ok( self::sign( '{}', 700 ) ) );
		$this->assertFalse( $ok( self::sign( '{}', 699 ) ), 'too old' );
		$this->assertFalse( $ok( self::sign( '{}', 1301 ) ), 'too new' );
		$this->assertFalse( $ok( self::sign( '{ }', 1000 ) ), 'other body' );
		$this->assertFalse( $ok( self::sign( '{}', 1000, 'wrong' ) ), 'other secret' );
		$this->assertFalse( $ok( self::sign( '{}', 1000, '' ), '' ), 'no secret saved' );
		$this->assertFalse( $ok( '' ) );
		$this->assertFalse( $ok( 't=1000' ) );
		$this->assertFalse( $ok( 'garbage,,=' ) );
	}

	public function test_an_unsigned_request_is_refused() {
		$this->assertTrue( is_wp_error( $this->controller->authorize( new WP_REST_Request( '{}', array() ) ) ) );
		$this->assertTrue( $this->controller->authorize( $this->request( 1, 'order.received', array() ) ) );
	}

	public function test_shipped_saves_tracking_and_adds_one_note() {
		$order   = $this->sent_order();
		$request = $this->request( 1, 'order.shipped', array( 'shipment' => 1, 'trackingNumber' => 'BLS-1', 'carrier' => 'bilis', 'partial' => false ) );
		$this->assertSame( 'ok', $this->controller->handle( $request )->data['result'] );
		$this->assertSame( 'duplicate', $this->controller->handle( $request )->data['result'] );
		$this->assertCount( 1, $order->notes );
		$this->assertStringContainsString( 'BLS-1', $order->notes[0] );
		$this->assertSame( 'shipped', $order->get_meta( Daloy_Order_Data::STATUS ) );
		$this->assertSame( 'BLS-1', $order->get_meta( Daloy_Order_Data::SHIPMENTS )[1]['tracking'] );
	}

	public function test_late_events_do_not_move_things_backwards() {
		$order = $this->sent_order();
		$data  = array( 'shipment' => 1, 'trackingNumber' => 'BLS-1' );
		$this->controller->handle( $this->request( 1, 'tracking.updated', $data + array( 'status' => 'delivered' ), '2026-12-24T12:00:00.000Z' ) );
		$this->controller->handle( $this->request( 2, 'tracking.updated', $data + array( 'status' => 'picked_up' ), '2026-12-24T11:00:00.000Z' ) );
		$this->controller->handle( $this->request( 3, 'order.shipped', $data + array( 'carrier' => 'bilis', 'partial' => true ), '2026-12-24T10:30:00.000Z' ) );
		$this->controller->handle( $this->request( 4, 'order.received', array(), '2026-12-24T10:00:00.000Z' ) );

		$parcel = $order->get_meta( Daloy_Order_Data::SHIPMENTS )[1];
		$this->assertSame( 'delivered', $parcel['status'] );
		$this->assertSame( 'bilis', $parcel['carrier'] );
		$this->assertSame( 'partially_shipped', $order->get_meta( Daloy_Order_Data::STATUS ) );
	}

	public function test_other_orders_and_events_are_accepted_and_ignored() {
		$this->order();
		$this->assertSame( 'ignored', $this->controller->handle( $this->request( 1, 'order.cancelled', array() ) )->data['result'] );
		$this->assertSame( 'ignored', $this->controller->handle( $this->request( 2, 'inventory.changed', array() ) )->data['result'] );
	}

	public function test_a_busy_order_is_tried_again_later() {
		$order                 = $this->sent_order();
		$GLOBALS['wpdb']->lock = '0';
		$request               = $this->request( 1, 'order.cancelled', array() );
		$this->assertSame( 503, $this->controller->handle( $request )->status );
		$GLOBALS['wpdb']->lock = '1';
		$this->assertSame( 200, $this->controller->handle( $request )->status );
		$this->assertSame( 'cancelled', $order->get_meta( Daloy_Order_Data::STATUS ) );
	}

	public function test_a_malformed_event_is_refused() {
		$this->assertSame( 400, $this->controller->handle( new WP_REST_Request( '{"id":"x"}', array() ) )->status );
	}

	public function test_a_parcel_that_ships_after_a_cancel_request_says_so() {
		$order = $this->sent_order();
		$order->update_meta_data( Daloy_Order_Data::CANCEL, 'requested' );
		$this->controller->handle( $this->request( 1, 'order.shipped', array( 'shipment' => 1, 'trackingNumber' => 'BLS-1', 'carrier' => 'bilis', 'partial' => false ) ) );
		$this->assertStringContainsString( 'too late', $order->notes[0] );
		$this->assertSame( 'too_late', $order->get_meta( Daloy_Order_Data::CANCEL ) );
	}
}
