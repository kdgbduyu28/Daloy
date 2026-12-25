<?php
/**
 * Webhook receiver.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * POST /wp-json/daloy/v1/webhook: checks Daloy's signature and applies the event to the order.
 */
class Daloy_Webhook_Controller {

	const REST_NAMESPACE = 'daloy/v1';
	const ROUTE          = '/webhook';

	/** Seconds a signature stays valid, as docs/api.md recommends. */
	const TOLERANCE = 300;

	/**
	 * Settings.
	 *
	 * @var Daloy_Settings
	 */
	private $settings;

	/**
	 * Handled events.
	 *
	 * @var Daloy_Event_Log
	 */
	private $log;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Settings  $settings Settings.
	 * @param Daloy_Event_Log $log      Handled events.
	 */
	public function __construct( Daloy_Settings $settings, Daloy_Event_Log $log ) {
		$this->settings = $settings;
		$this->log      = $log;
	}

	/**
	 * Register the route.
	 *
	 * @return void
	 */
	public function register_routes() {
		register_rest_route(
			self::REST_NAMESPACE,
			self::ROUTE,
			array(
				'methods'             => 'POST',
				'callback'            => array( $this, 'handle' ),
				'permission_callback' => array( $this, 'authorize' ),
			)
		);
	}

	/**
	 * Accept only requests signed with the saved secret.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return true|WP_Error
	 */
	public function authorize( $request ) {
		$valid = self::verify( (string) $request->get_header( 'daloy_signature' ), (string) $request->get_body(), $this->settings->webhook_secret(), time() );
		return $valid ? true : new WP_Error( 'daloy_invalid_signature', __( 'Missing, wrong or expired signature.', 'daloy-for-woocommerce' ), array( 'status' => 401 ) );
	}

	/**
	 * Check a Daloy-Signature header: "t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">".
	 *
	 * @param string $header Header value.
	 * @param string $body   Raw body.
	 * @param string $secret Webhook secret.
	 * @param int    $now    Current time.
	 * @return bool
	 */
	public static function verify( $header, $body, $secret, $now ) {
		if ( '' === $secret ) {
			return false;
		}
		$parts = array();
		foreach ( explode( ',', $header ) as $part ) {
			$pair = explode( '=', trim( $part ), 2 );
			if ( 2 === count( $pair ) ) {
				$parts[ $pair[0] ] = $pair[1];
			}
		}
		if ( ! isset( $parts['t'], $parts['v1'] ) || 1 !== preg_match( '/\A\d{1,12}\z/', $parts['t'] ) ) {
			return false;
		}
		if ( abs( $now - (int) $parts['t'] ) > self::TOLERANCE ) {
			return false;
		}
		return hash_equals( hash_hmac( 'sha256', $parts['t'] . '.' . $body, $secret ), $parts['v1'] );
	}

	/**
	 * Handle a verified event.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return WP_REST_Response
	 */
	public function handle( $request ) {
		$event = json_decode( (string) $request->get_body(), true );
		if ( ! is_array( $event )
			|| ! isset( $event['id'], $event['type'], $event['createdAt'], $event['data'] )
			|| ! Daloy_Order_Data::is_uuid( $event['id'] )
			|| ! is_string( $event['type'] )
			|| ! Daloy_Order_Data::is_time( $event['createdAt'] )
			|| ! is_array( $event['data'] )
		) {
			return self::reply( 400, 'invalid_event' );
		}
		if ( ! in_array( $event['type'], array( 'order.received', 'order.shipped', 'order.cancelled', 'tracking.updated' ), true ) ) {
			return self::reply( 200, 'ignored' );
		}

		// Subscriptions cover the whole brand, so events about other channels' orders are normal.
		$daloy_id = isset( $event['data']['orderId'] ) ? $event['data']['orderId'] : null;
		$order_id = Daloy_Order_Data::is_uuid( $daloy_id ) ? Daloy_Order_Data::find( $daloy_id ) : 0;
		if ( ! $order_id ) {
			return self::reply( 200, 'ignored' );
		}

		$claimed = $this->log->claim( $event['id'] );
		if ( null === $claimed ) {
			return self::reply( 503, 'try_again' );
		}
		if ( ! $claimed ) {
			return self::reply( 200, 'duplicate' );
		}

		try {
			$done = Daloy_Order_Data::with_lock(
				$order_id,
				static function () use ( $order_id, $event ) {
					$order = Daloy_Order_Data::load( $order_id );
					if ( $order ) {
						self::apply( $order, $event['type'], $event['data'], $event['createdAt'] );
					}
				}
			);
		} catch ( Throwable $e ) {
			$done = false;
			wc_get_logger()->error( sprintf( 'Webhook %s for order %d failed: %s', $event['type'], $order_id, get_class( $e ) ), array( 'source' => 'daloy' ) );
		}
		if ( ! $done ) {
			$this->log->release( $event['id'] );
			return self::reply( 503, 'try_again' );
		}
		return self::reply( 200, 'ok' );
	}

	/**
	 * Apply an event to an order. Events can arrive out of order, so older news never wins.
	 *
	 * @param WC_Order $order Order.
	 * @param string   $type  Event type.
	 * @param array    $data  Event data.
	 * @param string   $at    When the event happened.
	 * @return void
	 */
	private static function apply( WC_Order $order, $type, array $data, $at ) {
		$note = '';
		if ( 'order.received' === $type ) {
			Daloy_Order_Data::set_status( $order, 'received', $at );
		} elseif ( 'order.cancelled' === $type ) {
			Daloy_Order_Data::set_status( $order, 'cancelled', $at );
			$note = __( 'Daloy cancelled this order.', 'daloy-for-woocommerce' );
		} else {
			$note = self::apply_parcel( $order, $type, $data, $at );
		}
		$order->save();
		if ( '' !== $note ) {
			$order->add_order_note( $note );
		}
	}

	/**
	 * Save a parcel's tracking.
	 *
	 * @param WC_Order $order Order.
	 * @param string   $type  "order.shipped" or "tracking.updated".
	 * @param array    $data  Event data.
	 * @param string   $at    When the event happened.
	 * @return string Order note, or empty.
	 */
	private static function apply_parcel( WC_Order $order, $type, array $data, $at ) {
		$text      = static function ( $field ) use ( $data ) {
			return isset( $data[ $field ] ) && is_scalar( $data[ $field ] ) ? sanitize_text_field( (string) $data[ $field ] ) : '';
		};
		$number    = (int) $text( 'shipment' );
		$tracking  = $text( 'trackingNumber' );
		$shipments = Daloy_Order_Data::shipments( $order );
		$parcel    = isset( $shipments[ $number ] ) ? $shipments[ $number ] : array();
		$note      = '';

		if ( '' !== $tracking ) {
			$parcel['tracking'] = $tracking;
		}
		if ( 'order.shipped' === $type ) {
			$parcel['carrier'] = $text( 'carrier' );
			Daloy_Order_Data::set_status( $order, empty( $data['partial'] ) ? 'shipped' : 'partially_shipped', $at );
			$note = sprintf(
				/* translators: 1: parcel number, 2: carrier, 3: tracking number. */
				__( 'Daloy shipped parcel %1$d with %2$s. Tracking number: %3$s', 'daloy-for-woocommerce' ),
				$number,
				'' === $parcel['carrier'] ? __( 'an unknown carrier', 'daloy-for-woocommerce' ) : $parcel['carrier'],
				'' === $tracking ? __( 'none', 'daloy-for-woocommerce' ) : $tracking
			);
			if ( 'requested' === $order->get_meta( Daloy_Order_Data::CANCEL ) ) {
				$order->update_meta_data( Daloy_Order_Data::CANCEL, 'too_late' );
				$note .= ' ' . __( 'The cancellation came too late. Arrange a return with the warehouse.', 'daloy-for-woocommerce' );
			}
		} elseif ( strcmp( $at, isset( $parcel['status_at'] ) ? $parcel['status_at'] : '' ) >= 0 ) {
			$parcel['status']    = sanitize_key( $text( 'status' ) );
			$parcel['status_at'] = $at;

			$note = sprintf(
				/* translators: 1: parcel number, 2: tracking number, 3: parcel status. */
				__( 'Daloy parcel %1$d (%2$s): %3$s', 'daloy-for-woocommerce' ),
				$number,
				$tracking,
				str_replace( '_', ' ', $parcel['status'] )
			);
		}

		$shipments[ $number ] = $parcel;
		ksort( $shipments );
		$order->update_meta_data( Daloy_Order_Data::SHIPMENTS, $shipments );
		return $note;
	}

	/**
	 * Build an answer.
	 *
	 * @param int    $status HTTP status.
	 * @param string $result Short result.
	 * @return WP_REST_Response
	 */
	private static function reply( $status, $result ) {
		return new WP_REST_Response( array( 'result' => $result ), $status );
	}
}
