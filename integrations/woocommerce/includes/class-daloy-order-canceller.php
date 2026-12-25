<?php
/**
 * Background cancelling.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Cancels an order in Daloy after it is cancelled in WooCommerce.
 *
 * Nothing here or in the webhook receiver changes the WooCommerce status, so a cancellation that
 * came from Daloy cannot start another one.
 */
class Daloy_Order_Canceller {

	const HOOK = 'daloy_cancel_order';

	/**
	 * API client.
	 *
	 * @var Daloy_Api_Client
	 */
	private $client;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Api_Client $client API client.
	 */
	public function __construct( Daloy_Api_Client $client ) {
		$this->client = $client;
	}

	/**
	 * Queue a cancellation when an order becomes cancelled, and drop it when the order is reopened.
	 *
	 * @param int    $order_id Order id.
	 * @param string $from     Old status.
	 * @param string $to       New status.
	 * @return void
	 */
	public function on_status_changed( $order_id, $from, $to ) {
		if ( 'cancelled' !== $to && 'cancelled' !== $from ) {
			return;
		}
		$order = Daloy_Order_Data::load( (int) $order_id );
		if ( ! $order ) {
			return;
		}
		if ( 'cancelled' !== $to ) {
			$this->reopen( $order );
			return;
		}

		$args = array( $order->get_id() );
		if ( '' === (string) $order->get_meta( Daloy_Order_Data::ID ) ) {
			// A try may have reached Daloy although its answer was lost, or be running right now.
			if ( '' === (string) $order->get_meta( Daloy_Order_Data::REFERENCE ) && ! as_has_scheduled_action( Daloy_Order_Sender::HOOK, $args, Daloy_Order_Sender::GROUP ) ) {
				return;
			}
			// Removes a waiting try, not a running one.
			as_unschedule_all_actions( Daloy_Order_Sender::HOOK, $args, Daloy_Order_Sender::GROUP );
		} elseif ( 'cancelled' === $order->get_meta( Daloy_Order_Data::STATUS ) ) {
			return;
		}
		if ( ! as_has_scheduled_action( self::HOOK, $args, Daloy_Order_Sender::GROUP ) ) {
			$this->enqueue( $order );
		}
	}

	/**
	 * Whether the order still needs cancelling after the plugin gave up.
	 *
	 * @param WC_Order $order Order.
	 * @return bool
	 */
	public static function gave_up( WC_Order $order ) {
		return 'cancelled' === $order->get_status() && 'failed' === $order->get_meta( Daloy_Order_Data::CANCEL );
	}

	/**
	 * Queue a cancellation with a fresh set of tries.
	 *
	 * @param WC_Order $order Order.
	 * @return void
	 */
	public function enqueue( WC_Order $order ) {
		$order->update_meta_data( Daloy_Order_Data::CANCEL, 'queued' );
		$order->update_meta_data( Daloy_Order_Data::CANCEL_ATTEMPTS, 0 );
		$order->delete_meta_data( Daloy_Order_Data::NEXT_ATTEMPT );
		$order->save();
		as_enqueue_async_action( self::HOOK, array( $order->get_id() ), Daloy_Order_Sender::GROUP );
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
		$order->update_meta_data( Daloy_Order_Data::CANCEL_ATTEMPTS, (int) $order->get_meta( Daloy_Order_Data::CANCEL_ATTEMPTS ) + 1 );
		$order->delete_meta_data( Daloy_Order_Data::NEXT_ATTEMPT );
		$order->save();

		$daloy_id = (string) $order->get_meta( Daloy_Order_Data::ID );
		if ( '' === $daloy_id ) {
			$daloy_id = $this->find_unlinked( $order );
			if ( '' === $daloy_id ) {
				return;
			}
		}

		$result = $this->client->cancel_order( $daloy_id, sprintf( 'woo-%d-cancel-%s', $order->get_id(), $daloy_id ) );
		if ( $result['ok'] ) {
			$this->accepted( $order, $result );
		} elseif ( 409 === $result['status'] && 'already_shipped' === $result['code'] ) {
			$this->finish( $order, 'too_late', __( 'Too late to cancel in Daloy: the order, or part of it, has already shipped. Arrange a return with the warehouse.', 'daloy-for-woocommerce' ) );
		} else {
			$this->fail( $order, $result );
		}
	}

	/**
	 * Find out whether Daloy has an order whose id was never saved, and save the id.
	 *
	 * @param WC_Order $order Order.
	 * @return string Daloy order id, or empty when there is nothing to cancel now.
	 */
	private function find_unlinked( WC_Order $order ) {
		if ( as_has_scheduled_action( Daloy_Order_Sender::HOOK, array( $order->get_id() ), Daloy_Order_Sender::GROUP ) ) {
			$this->fail( $order, self::busy( __( 'The order is being sent to Daloy at this moment.', 'daloy-for-woocommerce' ) ) );
			return '';
		}
		$reference = (string) $order->get_meta( Daloy_Order_Data::REFERENCE );
		if ( '' !== $reference ) {
			$found = $this->client->find_orders( $reference );
			if ( ! $found['ok'] ) {
				$this->fail( $order, $found );
				return '';
			}
			foreach ( isset( $found['body']['data'] ) && is_array( $found['body']['data'] ) ? $found['body']['data'] : array() as $candidate ) {
				if ( is_array( $candidate ) && isset( $candidate['id'] ) && Daloy_Order_Data::is_uuid( $candidate['id'] ) && Daloy_Order_Data::is_same_order( $order, $candidate ) ) {
					$order->update_meta_data( Daloy_Order_Data::ID, $candidate['id'] );
					$order->update_meta_data( Daloy_Order_Data::STATE, 'sent' );
					$order->save();
					return $candidate['id'];
				}
			}
		}
		$order->update_meta_data( Daloy_Order_Data::STATE, 'skipped' );
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, __( 'Not sent: the order was cancelled first.', 'daloy-for-woocommerce' ) );
		$order->delete_meta_data( Daloy_Order_Data::CANCEL );
		$order->save();
		return '';
	}

	/**
	 * Save Daloy's answer. "cancelling" is not final: a webhook tells how it ended.
	 *
	 * @param WC_Order $order  Order.
	 * @param array    $result API result.
	 * @return void
	 */
	private function accepted( WC_Order $order, array $result ) {
		$order_id = $order->get_id();
		$body     = $result['body'];
		$done     = Daloy_Order_Data::with_lock(
			$order_id,
			static function () use ( $order_id, $body ) {
				$fresh = Daloy_Order_Data::load( $order_id );
				if ( ! $fresh ) {
					return;
				}
				Daloy_Order_Data::apply_api_order( $fresh, $body );
				$fresh->update_meta_data( Daloy_Order_Data::CANCEL, 'requested' );
				$fresh->update_meta_data( Daloy_Order_Data::LAST_ERROR, '' );
				$fresh->save();
				$fresh->add_order_note( __( 'Asked Daloy to cancel this order.', 'daloy-for-woocommerce' ) );
			}
		);
		if ( ! $done ) {
			// Asking again is safe: Daloy repeats its first answer.
			$this->fail( $order, self::busy( __( 'The order was busy.', 'daloy-for-woocommerce' ) ) );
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
		$attempt = max( 1, (int) $order->get_meta( Daloy_Order_Data::CANCEL_ATTEMPTS ) );
		$error   = '' === $result['message'] ? $result['code'] : $result['message'] . ' (' . $result['code'] . ')';
		wc_get_logger()->warning(
			sprintf( 'Cancelling order %d, try %d: HTTP %d %s', $order->get_id(), $attempt, $result['status'], $result['code'] ),
			array( 'source' => 'daloy' )
		);

		if ( ! $result['retryable'] || $attempt > count( Daloy_Order_Sender::BACKOFF ) ) {
			/* translators: %s: reason. */
			$this->finish( $order, 'failed', sprintf( __( 'Could not cancel this order in Daloy, so it may still ship. Ask the warehouse to stop it. Reason: %s', 'daloy-for-woocommerce' ), $error ) );
			return;
		}
		$next = time() + max( Daloy_Order_Sender::BACKOFF[ $attempt - 1 ], $result['retry_after'] );
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, $error );
		$order->update_meta_data( Daloy_Order_Data::NEXT_ATTEMPT, $next );
		$order->save();
		as_schedule_single_action( $next, self::HOOK, array( $order->get_id() ), Daloy_Order_Sender::GROUP );
	}

	/**
	 * Record that the order was not cancelled.
	 *
	 * @param WC_Order $order Order.
	 * @param string   $state "too_late" or "failed".
	 * @param string   $text  What to tell the shop.
	 * @return void
	 */
	private function finish( WC_Order $order, $state, $text ) {
		$order->update_meta_data( Daloy_Order_Data::CANCEL, $state );
		$order->update_meta_data( Daloy_Order_Data::LAST_ERROR, $text );
		$order->save();
		$order->add_order_note( $text );
	}

	/**
	 * Handle an order that is no longer cancelled in WooCommerce.
	 *
	 * @param WC_Order $order Order.
	 * @return void
	 */
	private function reopen( WC_Order $order ) {
		as_unschedule_all_actions( self::HOOK, array( $order->get_id() ), Daloy_Order_Sender::GROUP );
		$cancel  = (string) $order->get_meta( Daloy_Order_Data::CANCEL );
		$stopped = in_array( $order->get_meta( Daloy_Order_Data::STATUS ), array( 'cancelling', 'cancelled' ), true );
		if ( '' === $cancel && ! $stopped ) {
			return;
		}
		$order->delete_meta_data( Daloy_Order_Data::CANCEL );
		$order->delete_meta_data( Daloy_Order_Data::NEXT_ATTEMPT );
		$order->save();
		if ( 'requested' === $cancel || $stopped ) {
			$order->add_order_note( __( 'Daloy was already asked to cancel this order and cannot take it back. To ship it, create a new order.', 'daloy-for-woocommerce' ) );
		}
	}

	/**
	 * A failure that passes by itself.
	 *
	 * @param string $message Message.
	 * @return array
	 */
	private static function busy( $message ) {
		return array(
			'status'      => 0,
			'code'        => 'busy',
			'message'     => $message,
			'retryable'   => true,
			'retry_after' => 0,
		);
	}
}
