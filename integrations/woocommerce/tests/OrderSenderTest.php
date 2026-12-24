<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class OrderSenderTest extends DaloyTestCase {

	/** @var Daloy_Order_Sender */
	private $sender;

	protected function setUp(): void {
		parent::setUp();
		$this->sender = new Daloy_Order_Sender( $this->settings, new Daloy_Api_Client( $this->settings ) );
	}

	public function test_queues_once_at_a_chosen_status() {
		$this->order();
		$this->sender->on_status_changed( 7, 'pending', 'on-hold' );
		$this->assertCount( 0, Fake::$actions );
		$this->sender->on_status_changed( 7, 'pending', 'processing' );
		$this->sender->on_status_changed( 7, 'on-hold', 'processing' );
		$this->assertCount( 1, Fake::$actions );
		$this->assertCount( 0, Fake::$requests );
	}

	public function test_sends_and_links_the_order() {
		$order = $this->order();
		$this->answer( 201, $this->api_order() );
		$this->sender->process( 7 );

		$request = Fake::$requests[0];
		$this->assertSame( 'https://api.example.test/v1/orders', $request['url'] );
		$this->assertSame( 'Bearer test-api-key', $request['headers']['Authorization'] );
		$this->assertStringStartsWith( 'woo-7-v2-', $request['headers']['Idempotency-Key'] );
		$this->assertSame( 0, $request['redirection'] );
		$this->assertSame( self::DALOY_ID, $order->get_meta( Daloy_Order_Data::ID ) );
		$this->assertSame( 'received', $order->get_meta( Daloy_Order_Data::STATUS ) );
		$this->assertCount( 0, Fake::$actions );
	}

	public function test_retries_with_the_same_key_and_backoff_then_gives_up() {
		$order = $this->order();
		for ( $i = 0; $i < 6; $i++ ) {
			$this->answer( 503, 'down' );
			Fake::$actions = array();
			$before        = time();
			$this->sender->process( 7 );
			if ( $i < 5 ) {
				$this->assertGreaterThanOrEqual( $before + Daloy_Order_Sender::BACKOFF[ $i ], Fake::$actions[0]['at'] );
			}
		}
		$this->assertCount( 0, Fake::$actions );
		$this->assertSame( 'failed', $order->get_meta( Daloy_Order_Data::STATE ) );
		$keys = array_map(
			static function ( $request ) {
				return $request['headers']['Idempotency-Key'];
			},
			Fake::$requests
		);
		$this->assertCount( 1, array_unique( $keys ) );
	}

	public function test_waits_as_long_as_retry_after_asks() {
		$this->order();
		$this->answer( 429, array( 'error' => 'rate_limited', 'message' => 'Slow down' ), array( 'retry-after' => '900' ) );
		$before = time();
		$this->sender->process( 7 );
		$this->assertGreaterThanOrEqual( $before + 900, Fake::$actions[0]['at'] );
	}

	public function test_network_errors_are_retried() {
		$order             = $this->order();
		Fake::$responses[] = new WP_Error( 'http_request_failed', 'Timed out' );
		$this->sender->process( 7 );
		$this->assertCount( 1, Fake::$actions );
		$this->assertSame( 'retrying', $order->get_meta( Daloy_Order_Data::STATE ) );
	}

	/** @dataProvider permanent */
	public function test_permanent_errors_are_not_retried( $status, $code ) {
		$order = $this->order();
		$this->answer( $status, array( 'error' => $code, 'message' => 'No' ) );
		$this->sender->process( 7 );
		$this->assertCount( 0, Fake::$actions );
		$this->assertSame( 'failed', $order->get_meta( Daloy_Order_Data::STATE ) );
		$this->assertSame( "No ($code)", $order->get_meta( Daloy_Order_Data::LAST_ERROR ) );
	}

	public function permanent() {
		return array(
			array( 400, 'invalid_request' ),
			array( 401, 'unauthorized' ),
			array( 422, 'unknown_sku' ),
		);
	}

	public function test_never_logs_the_key_or_customer() {
		$this->order();
		$this->answer( 401, array( 'error' => 'unauthorized', 'message' => 'No' ) );
		$this->sender->process( 7 );
		$log = implode( "\n", Fake::$logs );
		$this->assertNotSame( '', $log );
		$this->assertStringNotContainsString( 'test-api-key', $log );
		$this->assertStringNotContainsString( 'Reyes', $log );
	}

	public function test_links_an_order_daloy_already_has() {
		$order = $this->order();
		$this->answer( 409, array( 'error' => 'duplicate_reference', 'message' => 'Exists', 'orderId' => self::DALOY_ID ) );
		$this->answer( 200, $this->api_order( array( 'status' => 'shipped' ) ) );
		$this->sender->process( 7 );
		$this->assertSame( self::DALOY_ID, $order->get_meta( Daloy_Order_Data::ID ) );
		$this->assertSame( 'shipped', $order->get_meta( Daloy_Order_Data::STATUS ) );
		$this->assertSame( '', $order->get_meta( Daloy_Order_Data::LAST_ERROR ) );
	}

	public function test_does_not_link_another_shops_order() {
		$order = $this->order();
		$this->answer( 409, array( 'error' => 'duplicate_reference', 'message' => 'Exists', 'orderId' => self::DALOY_ID ) );
		$this->answer( 200, $this->api_order( array( 'placedAt' => '2020-01-01T00:00:00.000Z' ) ) );
		$this->sender->process( 7 );
		$this->assertSame( '', $order->get_meta( Daloy_Order_Data::ID ) );
		$this->assertSame( 'failed', $order->get_meta( Daloy_Order_Data::STATE ) );
	}

	public function test_a_cancelled_order_is_not_sent() {
		$order         = $this->order();
		$order->status = 'cancelled';
		$this->sender->process( 7 );
		$this->assertCount( 0, Fake::$requests );
		$this->assertSame( 'skipped', $order->get_meta( Daloy_Order_Data::STATE ) );
	}

	public function test_resend_replaces_a_waiting_retry_and_refreshes_a_sent_order() {
		$order = $this->order();
		$order->update_meta_data( Daloy_Order_Data::ID, self::DALOY_ID );
		$order->update_meta_data( Daloy_Order_Data::ATTEMPTS, 6 );
		as_schedule_single_action( 99, Daloy_Order_Sender::HOOK, array( 7 ), Daloy_Order_Sender::GROUP );
		$this->sender->resend( $order );
		$this->assertCount( 1, Fake::$actions );
		$this->assertSame( 0, Fake::$actions[0]['at'] );

		$parcel = array(
			'shipment'       => 1,
			'trackingNumber' => 'BLS-1',
			'status'         => 'in_transit',
			'events'         => array(),
		);
		$this->answer( 200, $this->api_order( array( 'status' => 'shipped', 'shipments' => array( $parcel ) ) ) );
		$this->sender->process( 7 );
		$this->assertSame( 'GET', Fake::$requests[0]['method'] );
		$this->assertSame( 'BLS-1', $order->get_meta( Daloy_Order_Data::SHIPMENTS )[1]['tracking'] );
	}

	public function test_retry_after_dates() {
		$this->assertSame( 60, Daloy_Api_Client::parse_retry_after( 'Thu, 01 Jan 1970 00:02:00 GMT', 60 ) );
		$this->assertSame( 0, Daloy_Api_Client::parse_retry_after( 'soon', 60 ) );
		$this->assertSame( 604800, Daloy_Api_Client::parse_retry_after( '99999999', 60 ) );
	}

	public function test_warns_when_daloy_has_an_earlier_version_without_cash_on_delivery() {
		$order                 = $this->order();
		$order->payment_method = 'cod';
		$this->answer( 409, array( 'error' => 'duplicate_reference', 'message' => 'Exists', 'orderId' => self::DALOY_ID ) );
		$this->answer( 200, $this->api_order() );
		$this->sender->process( 7 );
		$this->assertSame( self::DALOY_ID, $order->get_meta( Daloy_Order_Data::ID ) );
		$this->assertStringContainsString( 'earlier version', $order->get_meta( Daloy_Order_Data::LAST_ERROR ) );
	}
}
