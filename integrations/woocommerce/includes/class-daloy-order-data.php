<?php
/**
 * What the plugin stores on an order.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Order meta names and helpers. Everything goes through WooCommerce CRUD, so it works with HPOS.
 */
class Daloy_Order_Data {

	const ID              = '_daloy_order_id';
	const REFERENCE       = '_daloy_reference';
	const STATE           = '_daloy_state';
	const STATUS          = '_daloy_status';
	const STATUS_AT       = '_daloy_status_at';
	const ATTEMPTS        = '_daloy_attempts';
	const NEXT_ATTEMPT    = '_daloy_next_attempt';
	const LAST_ERROR      = '_daloy_last_error';
	const SHIPMENTS       = '_daloy_shipments';
	const CANCEL_ATTEMPTS = '_daloy_cancel_attempts';

	/** Cancelling in Daloy: "queued", "requested", "too_late" or "failed". */
	const CANCEL = '_daloy_cancel';

	/**
	 * Load an order (never a refund).
	 *
	 * @param int $order_id Order id.
	 * @return WC_Order|null
	 */
	public static function load( $order_id ) {
		$order = wc_get_order( $order_id );
		return $order instanceof WC_Order ? $order : null;
	}

	/**
	 * Find the WooCommerce order linked to a Daloy order.
	 *
	 * @param string $daloy_id Daloy order id.
	 * @return int 0 when there is none.
	 */
	public static function find( $daloy_id ) {
		$orders = wc_get_orders(
			array(
				'type'       => 'shop_order',
				'limit'      => 1,
				'meta_key'   => self::ID, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key -- One indexed meta key.
				'meta_value' => $daloy_id, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value -- One exact value.
			)
		);
		foreach ( (array) $orders as $order ) {
			// Checked again in case another plugin changed the query.
			if ( $order instanceof WC_Order && $daloy_id === $order->get_meta( self::ID ) ) {
				return $order->get_id();
			}
		}
		return 0;
	}

	/**
	 * Whether an order Daloy has under the same number is this order.
	 *
	 * Another shop of the same brand can use the same number, so the order time must match too.
	 *
	 * @param WC_Order $order Order.
	 * @param array    $body  Order as the API returns it.
	 * @return bool
	 */
	public static function is_same_order( WC_Order $order, array $body ) {
		$created = $order->get_date_created();
		return $created
			&& isset( $body['placedAt'], $body['channel'] )
			&& 'api' === $body['channel']
			&& strtotime( (string) $body['placedAt'] ) === $created->getTimestamp();
	}

	/**
	 * Run a change to one order while no other request changes it.
	 *
	 * Daloy can deliver several events for one order at the same moment.
	 *
	 * @param int      $order_id Order id.
	 * @param callable $change   Called without arguments; it must load the order itself.
	 * @return bool False when the lock was busy and nothing was done.
	 */
	public static function with_lock( $order_id, callable $change ) {
		global $wpdb;
		$name = 'daloy_' . md5( $wpdb->prefix . $order_id );
		$got  = $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, %d)', $name, 4 ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- A lock cannot be cached.
		if ( '1' !== (string) $got ) {
			return false;
		}
		try {
			$change();
		} finally {
			$wpdb->query( $wpdb->prepare( 'DO RELEASE_LOCK(%s)', $name ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- A lock cannot be cached.
		}
		return true;
	}

	/**
	 * Parcels saved on an order, by shipment number.
	 *
	 * @param WC_Order $order Order.
	 * @return array
	 */
	public static function shipments( WC_Order $order ) {
		$shipments = $order->get_meta( self::SHIPMENTS );
		return is_array( $shipments ) ? $shipments : array();
	}

	/**
	 * Set the Daloy status unless a newer one is already saved.
	 *
	 * @param WC_Order $order  Order (not saved here).
	 * @param string   $status Daloy status.
	 * @param string   $at     When it was true, as Daloy writes times (UTC with milliseconds).
	 * @return bool Whether it was set.
	 */
	public static function set_status( WC_Order $order, $status, $at ) {
		// Times share one fixed-width format, so comparing text compares time.
		if ( strcmp( $at, (string) $order->get_meta( self::STATUS_AT ) ) < 0 ) {
			return false;
		}
		$order->update_meta_data( self::STATUS, sanitize_key( $status ) );
		$order->update_meta_data( self::STATUS_AT, $at );
		return true;
	}

	/**
	 * Copy the current state from an order body returned by the API.
	 *
	 * @param WC_Order $order Order (not saved here).
	 * @param array    $body  Order as GET /v1/orders/:id returns it.
	 * @return void
	 */
	public static function apply_api_order( WC_Order $order, array $body ) {
		$at = isset( $body['updatedAt'] ) ? (string) $body['updatedAt'] : '';
		if ( isset( $body['status'] ) && self::is_time( $at ) ) {
			self::set_status( $order, (string) $body['status'], $at );
		}
		$saved = self::shipments( $order );
		foreach ( isset( $body['shipments'] ) && is_array( $body['shipments'] ) ? $body['shipments'] : array() as $parcel ) {
			if ( ! is_array( $parcel ) || ! isset( $parcel['shipment'] ) ) {
				continue;
			}
			$number = (int) $parcel['shipment'];
			$entry  = isset( $saved[ $number ] ) ? $saved[ $number ] : array();

			$entry['tracking'] = sanitize_text_field( isset( $parcel['trackingNumber'] ) ? (string) $parcel['trackingNumber'] : '' );
			$entry['status']   = sanitize_key( isset( $parcel['status'] ) ? (string) $parcel['status'] : '' );
			$saved[ $number ]  = $entry;
		}
		$order->update_meta_data( self::SHIPMENTS, $saved );
	}

	/**
	 * Whether a value is a time as Daloy writes it.
	 *
	 * @param mixed $value Value to check.
	 * @return bool
	 */
	public static function is_time( $value ) {
		return is_string( $value ) && 1 === preg_match( '/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\z/', $value );
	}

	/**
	 * Whether a value is a UUID, as Daloy's ids are.
	 *
	 * @param mixed $value Value to check.
	 * @return bool
	 */
	public static function is_uuid( $value ) {
		return is_string( $value ) && 1 === preg_match( '/\A[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/i', $value );
	}
}
