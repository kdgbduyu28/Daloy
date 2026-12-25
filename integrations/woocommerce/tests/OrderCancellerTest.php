<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class OrderCancellerTest extends DaloyTestCase {

	/** @var Daloy_Order_Canceller */
	private $canceller;

	protected function setUp(): void {
		parent::setUp();
		$this->canceller = new Daloy_Order_Canceller( new Daloy_Api_Client( $this->settings ) );
	}

	/** An order cancelled in WooCommerce that Daloy has. */
	private function sent_order() {
		$order         = $this->order();
		$order->status = 'cancelled';
		$order->update_meta_data( Daloy_Order_Data::ID, self::DALOY_ID );
		$order->update_meta_data( Daloy_Order_Data::REFERENCE, '1007' );
		$order->update_meta_data( Daloy_Order_Data::STATUS, 'processing' );
		return $order;
	}

	private function hooks() {
		return array_column( Fake::$actions, 'hook' );
	}

	public function test_queues_one_cancellation_in_the_background() {
		$this->sent_order();
		$this->canceller->on_status_changed( 7, 'processing', 'on-hold' );
		$this->assertSame( array(), $this->hooks() );
		$this->canceller->on_status_changed( 7, 'processing', 'cancelled' );
		$this->canceller->on_status_changed( 7, 'processing', 'cancelled' );
		$this->assertSame( array( Daloy_Order_Canceller::HOOK ), $this->hooks() );
		$this->assertCount( 0, Fake::$requests );
	}

	public function test_a_cancellation_that_came_from_daloy_is_not_sent_back() {
		$order = $this->sent_order();
		$order->update_meta_data( Daloy_Order_Data::STATUS, 'cancelled' );
		$this->canceller->on_status_changed( 7, 'processing', 'cancelled' );
		$this->assertSame( array(), $this->hooks() );
	}

	public function test_an_order_that_was_never_tried_needs_no_cancelling() {
		$this->order();
		$this->canceller->on_status_changed( 7, 'pending', 'cancelled' );
		$this->assertSame( array(), $this->hooks() );
	}

	public function test_asks_daloy_and_saves_the_answer() {
		$order = $this->sent_order();
		$this->answer( 202, $this->api_order( array( 'status' => 'cancelling' ) ) );
		$this->canceller->process( 7 );

		$request = Fake::$requests[0];
		$this->assertSame( 'POST', $request['method'] );
		$this->assertSame( 'https://api.example.test/v1/orders/' . self::DALOY_ID . '/cancel', $request['url'] );
		$this->assertSame( '{"reason":"Cancelled in WooCommerce"}', $request['body'] );
		$this->assertSame( 'cancelling', $order->get_meta( Daloy_Order_Data::STATUS ) );
		$this->assertSame( 'requested', $order->get_meta( Daloy_Order_Data::CANCEL ) );
		$this->assertCount( 1, $order->notes );
		$this->assertSame( 'cancelled', $order->get_status() );
		$this->assertSame( array(), $this->hooks() );
	}

	public function test_too_late_is_final_and_tells_the_shop() {
		$order = $this->sent_order();
		$this->answer( 409, array( 'error' => 'already_shipped', 'message' => 'Shipped' ) );
		$this->canceller->process( 7 );
		$this->assertSame( 'too_late', $order->get_meta( Daloy_Order_Data::CANCEL ) );
		$this->assertStringContainsString( 'Too late', $order->notes[0] );
		$this->assertSame( array(), $this->hooks() );
	}

	public function test_retries_with_the_same_key_then_gives_up_and_can_be_tried_again() {
		$order = $this->sent_order();
		for ( $i = 0; $i < 6; $i++ ) {
			$this->answer( 503, 'down' );
			Fake::$actions = array();
			$before        = time();
			$this->canceller->process( 7 );
			if ( $i < 5 ) {
				$this->assertSame( array( Daloy_Order_Canceller::HOOK ), $this->hooks() );
				$this->assertGreaterThanOrEqual( $before + Daloy_Order_Sender::BACKOFF[ $i ], Fake::$actions[0]['at'] );
			}
		}
		$this->assertSame( array(), $this->hooks() );
		$this->assertCount( 1, $order->notes );
		$this->assertTrue( Daloy_Order_Canceller::gave_up( $order ) );

		$keys = array();
		foreach ( Fake::$requests as $request ) {
			$keys[] = $request['headers']['Idempotency-Key'];
		}
		$this->assertCount( 1, array_unique( $keys ) );

		$this->canceller->enqueue( $order );
		$this->answer( 200, $this->api_order( array( 'status' => 'cancelled' ) ) );
		$this->canceller->process( 7 );
		$this->assertSame( 'cancelled', $order->get_meta( Daloy_Order_Data::STATUS ) );
		$this->assertFalse( Daloy_Order_Canceller::gave_up( $order ) );
	}

	public function test_finds_an_order_whose_answer_was_lost() {
		$order         = $this->order();
		$order->status = 'cancelled';
		$order->update_meta_data( Daloy_Order_Data::REFERENCE, '1007' );
		as_schedule_single_action( 99, Daloy_Order_Sender::HOOK, array( 7 ), Daloy_Order_Sender::GROUP );
		$this->canceller->on_status_changed( 7, 'processing', 'cancelled' );
		$this->assertSame( array( Daloy_Order_Canceller::HOOK ), $this->hooks(), 'the waiting send is dropped' );

		$this->answer( 200, array( 'data' => array( $this->api_order() ), 'nextCursor' => null ) );
		$this->answer( 202, $this->api_order( array( 'status' => 'cancelling' ) ) );
		$this->canceller->process( 7 );
		$this->assertStringEndsWith( '/v1/orders?channel=api&limit=10&reference=1007', Fake::$requests[0]['url'] );
		$this->assertStringEndsWith( '/cancel', Fake::$requests[1]['url'] );
		$this->assertSame( self::DALOY_ID, $order->get_meta( Daloy_Order_Data::ID ) );
	}

	public function test_does_not_cancel_another_shops_order() {
		$order         = $this->order();
		$order->status = 'cancelled';
		$order->update_meta_data( Daloy_Order_Data::REFERENCE, '1007' );
		$this->answer( 200, array( 'data' => array( $this->api_order( array( 'placedAt' => '2020-01-01T00:00:00.000Z' ) ) ), 'nextCursor' => null ) );
		$this->canceller->process( 7 );
		$this->assertCount( 1, Fake::$requests );
		$this->assertSame( 'skipped', $order->get_meta( Daloy_Order_Data::STATE ) );
	}

	public function test_waits_while_the_order_is_being_sent() {
		$order         = $this->order();
		$order->status = 'cancelled';
		as_schedule_single_action( 0, Daloy_Order_Sender::HOOK, array( 7 ), Daloy_Order_Sender::GROUP );
		$this->canceller->process( 7 );
		$this->assertCount( 0, Fake::$requests );
		$this->assertSame( array( Daloy_Order_Sender::HOOK, Daloy_Order_Canceller::HOOK ), $this->hooks() );
	}

	public function test_reopening_drops_a_waiting_cancellation_and_warns_after_a_sent_one() {
		$order = $this->sent_order();
		$this->canceller->on_status_changed( 7, 'processing', 'cancelled' );
		$this->canceller->on_status_changed( 7, 'cancelled', 'processing' );
		$this->assertSame( array(), $this->hooks() );
		$this->assertCount( 0, $order->notes );

		$order->update_meta_data( Daloy_Order_Data::CANCEL, 'requested' );
		$this->canceller->on_status_changed( 7, 'cancelled', 'processing' );
		$this->assertCount( 1, $order->notes );
	}
}
