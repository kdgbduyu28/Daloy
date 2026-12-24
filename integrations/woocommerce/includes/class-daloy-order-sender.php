<?php
/**
 * Background sending.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Queues orders with Action Scheduler and sends them to Daloy.
 */
class Daloy_Order_Sender {

	const HOOK  = 'daloy_send_order';
	const GROUP = 'daloy';

	/** Seconds to wait after failed tries 1 to 5; the 6th failure gives up. */
	const BACKOFF = array( 60, 300, 900, 3600, 21600 );

	/** Orders that reached one of these while waiting are not sent. */
	const STOPPED = array( 'cancelled', 'refunded', 'failed', 'trash' );

	/**
	 * Settings.
	 *
	 * @var Daloy_Settings
	 */
	private $settings;

	/**
	 * API client.
	 *
	 * @var Daloy_Api_Client
	 */
	private $client;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Settings   $settings Settings.
	 * @param Daloy_Api_Client $client   API client.
	 */
	public function __construct( Daloy_Settings $settings, Daloy_Api_Client $client ) {
		$this->settings = $settings;
		$this->client   = $client;
	}

	/**
	 * Queue an order when it reaches a chosen status.
	 *
	 * @param int    $order_id Order id.
	 * @param string $from     Old status.
	 * @param string $to       New status.
	 * @return void
	 */
	public function on_status_changed( $order_id, $from, $to ) {
		$order_id = (int) $order_id;
		$sends    = in_array( $to, $this->settings->statuses(), true );
		$stops    = in_array( $to, array( 'cancelled', 'refunded' ), true );
		if ( ! $sends && ! $stops ) {
			return;
		}
		$order = Daloy_Order_Data::load( $order_id );
		if ( ! $order ) {
			return;
		}
		$sent = '' !== (string) $order->get_meta( Daloy_Order_Data::ID );
		if ( $stops ) {
			if ( $sent && 'cancelled' !== $order->get_meta( Daloy_Order_Data::STATUS ) ) {
				$order->add_order_note( __( 'Daloy still has this order: its API cannot cancel orders. Ask the warehouse to cancel it.', 'daloy-for-woocommerce' ) );
			}
			return;
		}
		if ( ! $sent && ! as_has_scheduled_action( self::HOOK, array( $order_id ), self::GROUP ) ) {
			$this->enqueue( $order );
		}
	}

	/**
	 * Send an order now, or refresh it when Daloy already has it. Replaces a waiting retry.
	 *
	 * @param WC_Order $order Order.
	 * @return void
	 */
	public function resend( WC_Order $order ) {
		as_unschedule_all_actions( self::HOOK, array( $order->get_id() ), self::GROUP );
		$this->enqueue( $order );
	}

	/**
	 * Put an order in the queue with a fresh set of tries.
	 *
	 * @param WC_Order $order Order.
	 * @return void
	 */
	private function enqueue( WC_Order $order ) {
		if ( '' === (string) $order->get_meta( Daloy_Order_Data::ID ) ) {
			$order->update_meta_data( Daloy_Order_Data::STATE, 'queued' );
		}
		$order->update_meta_data( Daloy_Order_Data::ATTEMPTS, 0 );
		$order->delete_meta_data( Daloy_Order_Data::NEXT_ATTEMPT );
		$order->delete_meta_data( Daloy_Order_Data::LAST_ERROR );
		$order->save();
		as_enqueue_async_action( self::HOOK, array( $order->get_id() ), self::GROUP );
	}

	/**
	 * Action Scheduler callback: one try.
	 *
	 * @param int $order_id Order id.
	 * @return void
	 */
	public function process( $order_id ) {
		$order = Daloy_Order_Data::load( (int) $order_id );
		if ( ! $order ) {
			return;
		}
		$order->update_meta_data( Daloy_Order_Data::ATTEMPTS, (int) $order->get_meta( Daloy_Order_Data::ATTEMPTS ) + 1 );
		$order->delete_meta_data( Daloy_Order_Data::NEXT_ATTEMPT );

		$daloy_id = (string) $order->get_meta( Daloy_Order_Data::ID );
		if ( '' !== $daloy_id ) {
			$order->save();
			$this->refresh( $order, $daloy_id );
			return;
		}
		if ( in_array( $order->get_status(), self::STOPPED, true ) ) {
			$this->stop( $order, 'skipped', __( 'Not sent: the order was cancelled, refunded, failed or deleted.', 'daloy-for-woocommerce' ) );
			return;
		}
		$this->submit( $order );
	}

	/**
	 * Create the order in Daloy.
	 *
	 * @param WC_Order $order Order.
	 * @return void
	 */
	private function submit( WC_Order $order ) {
		// Kept from the first try, so a plugin that renumbers orders cannot cause a second Daloy order.
		$reference = (string) $order->get_meta( Daloy_Order_Data::REFERENCE );
		if ( '' === $reference ) {
			$reference = trim( (string) $order->get_order_number() );
			$order->update_meta_data( Daloy_Order_Data::REFERENCE, $reference );
		}
		$payload = Daloy_Order_Payload::build( $order, $reference );
		if ( is_wp_error( $payload ) ) {
			$this->stop( $order, 'daloy_nothing_to_ship' === $payload->get_error_code() ? 'skipped' : 'failed', $payload->get_error_message() );
			return;
		}
		$order->save();

		$result = $this->client->create_order( $payload, Daloy_Order_Payload::idempotency_key( $order->get_id(), $payload ) );
		if ( $result['ok'] ) {
			$id = isset( $result['body']['id'] ) ? $result['body']['id'] : null;
			if ( ! Daloy_Order_Data::is_uuid( $id ) ) {
				$result['message']   = __( 'Daloy accepted the order but sent no order id.', 'daloy-for-woocommerce' );
				$result['code']      = 'invalid_response';
				$result['retryable'] = true;
				$this->fail( $order, $result );
				return;
			}
			$this->link( $order, $id, $result['body'], '' );
			if ( $result['replayed'] ) {
				// A replayed answer shows the order as it was at first.
				$this->refresh( $order, $id );
			}
			return;
		}

		$existing = isset( $result['body']['orderId'] ) ? $result['body']['orderId'] : null;
		if ( 409 === $result['status'] && 'duplicate_reference' === $result['code'] && Daloy_Order_Data::is_uuid( $existing ) ) {
			$this->adopt( $order, $existing, $payload, $result );
			return;
		}
		$this->fail( $order, $result );
	}

	/**
	 * Handle a reference Daloy already has: link it if it is this order, else report it.
	 *
	 * @param WC_Order $order    Order.
	 * @param string   $id       Daloy order id.
	 * @param array    $payload  Body that was refused.
	 * @param array    $conflict Result of the refused request.
	 * @return void
	 */
	private function adopt( WC_Order $order, $id, array $payload, array $conflict ) {
		$found = $this->client->get_order( $id );
		if ( ! $found['ok'] ) {
			$this->fail( $order, $found );
			return;
		}
		$body = $found['body'];
		// Another shop of the same brand can use the same number, so the order time must match too.
		$same = isset( $payload['placedAt'], $body['placedAt'], $body['channel'] )
			&& 'api' === $body['channel']
			&& strtotime( $payload['placedAt'] ) === strtotime( (string) $body['placedAt'] );
		if ( ! $same ) {
			$conflict['message'] = __( 'Daloy already has a different order with this order number.', 'daloy-for-woocommerce' );
			$this->fail( $order, $conflict );
			return;
		}
		$changed = self::gist( $payload ) !== self::gist( $body );
		$this->link( $order, $id, $body, $changed ? __( 'Daloy has an earlier version of this order. Its API cannot change orders, so tell the warehouse what changed.', 'daloy-for-woocommerce' ) : '' );
	}

	/**
	 * SKUs, quantities and cash to collect of an order body, for comparing.
	 *
	 * @param array $body Order body.
	 * @return string[]
	 */
	private static function gist( array $body ) {
		$list = array( 'cod ' . ( isset( $body['codAmountMinor'] ) ? $body['codAmountMinor'] : 0 ) );
		foreach ( isset( $body['lines'] ) && is_array( $body['lines'] ) ? $body['lines'] : array() as $line ) {
			$list[] = ( isset( $line['sku'] ) ? $line['sku'] : '' ) . ' x ' . ( isset( $line['qty'] ) ? $line['qty'] : '' );
		}
		return $list;
	}

	/**
	 * Save the Daloy order id.
	 *
	 * @param WC_Order $order   Order.
	 * @param string   $id      Daloy order id.
	 * @param array    $body    Order body from the API.
	 * @param string   $warning Text to show as the last error, or empty.
	 * @return void
	 */
	private function link( WC_Order $order, $id, array $body, $warning ) {
		$order->update_meta_data( Daloy_Order_Data::ID, $id );
		$order->update_meta_data( Daloy_Order_Data::STATE, 'sent' );
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, $warning );
		Daloy_Order_Data::apply_api_order( $order, $body );
		$order->save();
		/* translators: %s: Daloy order id. */
		$order->add_order_note( sprintf( __( 'Sent to Daloy (order %s).', 'daloy-for-woocommerce' ), $id ) );
	}

	/**
	 * Read the current state of an order Daloy already has.
	 *
	 * @param WC_Order $order    Order.
	 * @param string   $daloy_id Daloy order id.
	 * @return void
	 */
	private function refresh( WC_Order $order, $daloy_id ) {
		$result = $this->client->get_order( $daloy_id );
		if ( ! $result['ok'] ) {
			$this->fail( $order, $result );
			return;
		}
		$order_id = $order->get_id();
		$body     = $result['body'];
		$done     = Daloy_Order_Data::with_lock(
			$order_id,
			static function () use ( $order_id, $body ) {
				$fresh = Daloy_Order_Data::load( $order_id );
				if ( $fresh ) {
					Daloy_Order_Data::apply_api_order( $fresh, $body );
					$fresh->update_meta_data( Daloy_Order_Data::LAST_ERROR, '' );
					$fresh->save();
				}
			}
		);
		if ( ! $done ) {
			$result['message']   = __( 'The order was busy.', 'daloy-for-woocommerce' );
			$result['code']      = 'busy';
			$result['retryable'] = true;
			$this->fail( $order, $result );
		}
	}

	/**
	 * Record a failed try, and schedule the next one if it can help.
	 *
	 * @param WC_Order $order  Order.
	 * @param array    $result API result.
	 * @return void
	 */
	private function fail( WC_Order $order, array $result ) {
		$attempt = max( 1, (int) $order->get_meta( Daloy_Order_Data::ATTEMPTS ) );
		$error   = '' === $result['message'] ? $result['code'] : $result['message'] . ' (' . $result['code'] . ')';
		wc_get_logger()->warning(
			sprintf( 'Order %d, try %d: HTTP %d %s', $order->get_id(), $attempt, $result['status'], $result['code'] ),
			array( 'source' => 'daloy' )
		);

		if ( ! $result['retryable'] || $attempt > count( self::BACKOFF ) ) {
			$this->stop( $order, 'failed', $error );
			return;
		}
		$next = time() + max( self::BACKOFF[ $attempt - 1 ], $result['retry_after'] );
		if ( '' === (string) $order->get_meta( Daloy_Order_Data::ID ) ) {
			$order->update_meta_data( Daloy_Order_Data::STATE, 'retrying' );
		}
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, $error );
		$order->update_meta_data( Daloy_Order_Data::NEXT_ATTEMPT, $next );
		$order->save();
		as_schedule_single_action( $next, self::HOOK, array( $order->get_id() ), self::GROUP );
	}

	/**
	 * Record a final outcome that is not "sent".
	 *
	 * @param WC_Order $order  Order.
	 * @param string   $state  "failed" or "skipped".
	 * @param string   $reason Why.
	 * @return void
	 */
	private function stop( WC_Order $order, $state, $reason ) {
		$sent = '' !== (string) $order->get_meta( Daloy_Order_Data::ID );
		if ( ! $sent ) {
			$order->update_meta_data( Daloy_Order_Data::STATE, $state );
		}
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, $reason );
		$order->save();
		if ( ! $sent && 'failed' === $state ) {
			/* translators: %s: reason. */
			$order->add_order_note( sprintf( __( 'Could not send this order to Daloy: %s', 'daloy-for-woocommerce' ), $reason ) );
		}
	}
}
