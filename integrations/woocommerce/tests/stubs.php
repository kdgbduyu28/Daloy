<?php
/**
 * Only the parts of WordPress, WooCommerce and Action Scheduler that the tested classes call.
 *
 * @package Daloy_For_WooCommerce
 */

/** Everything the stubs remember; reset before each test. */
class Fake {
	public static $options   = array();
	public static $orders    = array();
	public static $responses = array();
	public static $requests  = array();
	public static $actions   = array();
	public static $logs      = array();
	public static $notices   = array();
	public static $can       = true;
	public static $nonce     = '';

	public static function reset() {
		self::$options   = array();
		self::$orders    = array();
		self::$responses = array();
		self::$requests  = array();
		self::$actions   = array();
		self::$logs      = array();
		self::$notices   = array();
		self::$can       = true;
		self::$nonce     = '';
	}
}

/** Thrown where WordPress would end the request. */
class Fake_Exit extends Exception {}

class WP_Error {
	private $code;
	private $message;

	public function __construct( $code = '', $message = '', $data = null ) {
		$this->code    = $code;
		$this->message = $message;
	}

	public function get_error_code() {
		return $this->code;
	}

	public function get_error_message() {
		return $this->message;
	}
}

class WP_REST_Request {
	private $body;
	private $headers;

	public function __construct( $body, array $headers ) {
		$this->body    = $body;
		$this->headers = $headers;
	}

	public function get_body() {
		return $this->body;
	}

	public function get_header( $name ) {
		return $this->headers[ $name ] ?? null;
	}
}

class WP_REST_Response {
	public $data;
	public $status;

	public function __construct( $data, $status ) {
		$this->data   = $data;
		$this->status = $status;
	}
}

class Fake_Product {
	public $sku;
	public $ships;

	public function __construct( $sku, $ships = true ) {
		$this->sku   = $sku;
		$this->ships = $ships;
	}

	public function get_sku() {
		return $this->sku;
	}

	public function needs_shipping() {
		return $this->ships;
	}
}

class Fake_Item {
	public $name;
	public $qty;
	public $price;
	public $product;

	public function __construct( $name, $qty, $price, $product ) {
		$this->name    = $name;
		$this->qty     = $qty;
		$this->price   = $price;
		$this->product = $product;
	}

	public function get_name() {
		return $this->name;
	}

	public function get_quantity() {
		return $this->qty;
	}

	public function get_product() {
		return $this->product;
	}
}

class WC_Order {
	public $id       = 0;
	public $number   = '';
	public $status   = 'processing';
	public $currency = 'PHP';
	public $created  = 1766534400;
	public $items    = array();
	public $refunded = array();
	public $shipping = array();
	public $billing  = array();
	public $meta     = array();
	public $notes    = array();

	public $total          = 0;
	public $total_refunded = 0;
	public $shipping_total = 0;
	public $shipping_tax   = 0;
	public $payment_method = 'bacs';
	public $customer_note  = '';

	public function get_id() {
		return $this->id;
	}

	public function get_order_number() {
		return $this->number;
	}

	public function get_status() {
		return $this->status;
	}

	public function get_currency() {
		return $this->currency;
	}

	public function get_date_created() {
		return ( new DateTime() )->setTimestamp( $this->created );
	}

	public function get_items() {
		return $this->items;
	}

	public function get_qty_refunded_for_item( $item_id ) {
		return -( $this->refunded[ $item_id ] ?? 0 );
	}

	public function get_item_total( $item, $inc_tax, $round ) {
		return $item->price;
	}

	public function get_total() {
		return (string) $this->total;
	}

	public function get_total_refunded() {
		return (string) $this->total_refunded;
	}

	public function get_shipping_total() {
		return (string) $this->shipping_total;
	}

	public function get_shipping_tax() {
		return (string) $this->shipping_tax;
	}

	public function get_payment_method() {
		return $this->payment_method;
	}

	public function get_customer_note() {
		return $this->customer_note;
	}

	public function has_shipping_address() {
		return ! empty( $this->shipping['address_1'] );
	}

	public function get_address( $type ) {
		return $this->$type;
	}

	public function get_formatted_billing_full_name() {
		return trim( ( $this->billing['first_name'] ?? '' ) . ' ' . ( $this->billing['last_name'] ?? '' ) );
	}

	public function get_billing_email() {
		return $this->billing['email'] ?? '';
	}

	public function get_billing_phone() {
		return $this->billing['phone'] ?? '';
	}

	public function get_meta( $key ) {
		return $this->meta[ $key ] ?? '';
	}

	public function update_meta_data( $key, $value ) {
		$this->meta[ $key ] = $value;
	}

	public function delete_meta_data( $key ) {
		unset( $this->meta[ $key ] );
	}

	public function save() {
		return $this->id;
	}

	public function add_order_note( $note ) {
		$this->notes[] = $note;
	}
}

class Fake_Logger {
	public function warning( $message ) {
		Fake::$logs[] = $message;
	}

	public function error( $message ) {
		Fake::$logs[] = $message;
	}
}

/** Database that always grants the lock, unless told not to. */
class Fake_Wpdb {
	public $prefix = 'wp_';
	public $lock   = '1';

	public function prepare( $query ) {
		return $query;
	}

	public function get_var( $query ) {
		return $this->lock;
	}

	public function query( $query ) {
		return 1;
	}
}

function WC() {
	return (object) array(
		'countries' => new class() {
			public function get_states( $country ) {
				return array(
					'CEB' => 'Cebu',
					'00'  => 'Metro Manila',
				);
			}
		},
	);
}

function wc_get_order( $id ) {
	return Fake::$orders[ $id ] ?? false;
}

function wc_get_orders( $query ) {
	return array_values(
		array_filter(
			Fake::$orders,
			static function ( $order ) use ( $query ) {
				return $order->get_meta( $query['meta_key'] ) === $query['meta_value'];
			}
		)
	);
}

function wc_get_logger() {
	return new Fake_Logger();
}

function as_has_scheduled_action( $hook, $args, $group ) {
	foreach ( Fake::$actions as $action ) {
		if ( $action['hook'] === $hook && $action['args'] === $args ) {
			return true;
		}
	}
	return false;
}

function as_enqueue_async_action( $hook, $args, $group ) {
	as_schedule_single_action( 0, $hook, $args, $group );
}

function as_schedule_single_action( $at, $hook, $args, $group ) {
	Fake::$actions[] = compact( 'at', 'hook', 'args', 'group' );
}

function as_unschedule_all_actions( $hook, $args, $group ) {
	Fake::$actions = array_values(
		array_filter(
			Fake::$actions,
			static function ( $action ) use ( $hook, $args ) {
				return $action['hook'] !== $hook || $action['args'] !== $args;
			}
		)
	);
}

function get_option( $name, $fallback = false ) {
	return Fake::$options[ $name ] ?? $fallback;
}

function update_option( $name, $value, $autoload = null ) {
	Fake::$options[ $name ] = $value;
	return true;
}

function delete_option( $name ) {
	unset( Fake::$options[ $name ] );
	return true;
}

function wp_remote_request( $url, $args ) {
	Fake::$requests[] = array( 'url' => $url ) + $args;
	return array_shift( Fake::$responses );
}

function wp_remote_retrieve_response_code( $response ) {
	return $response['status'];
}

function wp_remote_retrieve_body( $response ) {
	return $response['body'];
}

function wp_remote_retrieve_header( $response, $name ) {
	return $response['headers'][ $name ] ?? '';
}

function is_wp_error( $value ) {
	return $value instanceof WP_Error;
}

function wp_parse_url( $url ) {
	return parse_url( $url );
}

function wp_json_encode( $value ) {
	return json_encode( $value );
}

function wp_strip_all_tags( $text ) {
	return trim( strip_tags( $text ) );
}

function sanitize_text_field( $text ) {
	return trim( preg_replace( '/\s+/', ' ', strip_tags( $text ) ) );
}

function sanitize_key( $key ) {
	return preg_replace( '/[^a-z0-9_\-]/', '', strtolower( $key ) );
}

function __( $text, $domain ) {
	return $text;
}

function esc_html__( $text, $domain ) {
	return $text;
}

function current_user_can( $capability ) {
	return Fake::$can;
}

function check_admin_referer( $action ) {
	if ( Fake::$nonce !== $action ) {
		throw new Fake_Exit( 'bad nonce' );
	}
}

function wp_die( $message ) {
	throw new Fake_Exit( $message );
}

function get_current_user_id() {
	return 1;
}

function set_transient( $name, $value, $seconds ) {
	Fake::$notices[] = $value;
}

function admin_url( $path ) {
	return 'https://shop.example.test/wp-admin/' . $path;
}

function wp_safe_redirect( $url ) {
	throw new Fake_Exit( 'redirect' );
}
