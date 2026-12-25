<?php
/**
 * HTTP client for Daloy's public API.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Calls /v1 and turns every answer into the same small array.
 *
 * Result keys: ok, status (0 when there was no usable answer), code, message, body, retryable,
 * retry_after (seconds) and replayed.
 */
class Daloy_Api_Client {

	const TIMEOUT = 20;

	/**
	 * Settings.
	 *
	 * @var Daloy_Settings
	 */
	private $settings;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Settings $settings Settings.
	 */
	public function __construct( Daloy_Settings $settings ) {
		$this->settings = $settings;
	}

	/**
	 * Create an order.
	 *
	 * @param array  $payload         Order body.
	 * @param string $idempotency_key Key that stays the same for the same body.
	 * @return array
	 */
	public function create_order( array $payload, $idempotency_key ) {
		return $this->request( 'POST', '/v1/orders', $payload, $idempotency_key );
	}

	/**
	 * Read one order.
	 *
	 * @param string $id Daloy order id.
	 * @return array
	 */
	public function get_order( $id ) {
		return $this->request( 'GET', '/v1/orders/' . rawurlencode( $id ) );
	}

	/**
	 * Find orders sent through the API by their reference.
	 *
	 * @param string $reference Order reference.
	 * @return array
	 */
	public function find_orders( $reference ) {
		return $this->request( 'GET', '/v1/orders?channel=api&limit=10&reference=' . rawurlencode( $reference ) );
	}

	/**
	 * Cancel an order.
	 *
	 * @param string $id              Daloy order id.
	 * @param string $idempotency_key Key that stays the same for the same order.
	 * @return array
	 */
	public function cancel_order( $id, $idempotency_key ) {
		return $this->request( 'POST', '/v1/orders/' . rawurlencode( $id ) . '/cancel', array( 'reason' => 'Cancelled in WooCommerce' ), $idempotency_key );
	}

	/**
	 * Check the URL and key, and read which brand the key belongs to.
	 *
	 * @return array
	 */
	public function test() {
		$result = $this->request( 'GET', '/v1/me' );
		if ( $result['ok'] && ( ! isset( $result['body']['brand']['name'] ) || ! is_string( $result['body']['brand']['name'] ) ) ) {
			return $this->failure( 0, 'invalid_response', __( 'The server answered, but not like Daloy.', 'daloy-for-woocommerce' ), true );
		}
		return $result;
	}

	/**
	 * Send a request.
	 *
	 * @param string     $method          HTTP method.
	 * @param string     $path            Path from the API root.
	 * @param array|null $payload         JSON body.
	 * @param string     $idempotency_key Idempotency-Key header.
	 * @return array
	 */
	private function request( $method, $path, $payload = null, $idempotency_key = '' ) {
		if ( ! $this->settings->is_configured() ) {
			return $this->failure( 0, 'not_configured', __( 'Set the Daloy API URL and API key first.', 'daloy-for-woocommerce' ), false );
		}

		$args = array(
			'method'              => $method,
			'timeout'             => self::TIMEOUT,
			// A redirect could carry the API key to another server.
			'redirection'         => 0,
			'limit_response_size' => 1048576,
			'user-agent'          => 'Daloy-for-WooCommerce/' . DALOY_WC_VERSION,
			'headers'             => array(
				'Authorization' => 'Bearer ' . $this->settings->api_key(),
				'Accept'        => 'application/json',
			),
		);
		if ( null !== $payload ) {
			$args['body']                       = wp_json_encode( $payload );
			$args['headers']['Content-Type']    = 'application/json';
			$args['headers']['Idempotency-Key'] = $idempotency_key;
		}

		$response = wp_remote_request( $this->settings->api_url() . $path, $args );
		if ( is_wp_error( $response ) ) {
			return $this->failure( 0, 'network_error', $response->get_error_message(), true );
		}

		$status = (int) wp_remote_retrieve_response_code( $response );
		$body   = json_decode( wp_remote_retrieve_body( $response ), true );

		if ( $status >= 200 && $status < 300 ) {
			if ( ! is_array( $body ) ) {
				return $this->failure( 0, 'invalid_response', __( 'Daloy sent an answer that could not be read.', 'daloy-for-woocommerce' ), true );
			}
			return array(
				'ok'          => true,
				'status'      => $status,
				'code'        => '',
				'message'     => '',
				'body'        => $body,
				'retryable'   => false,
				'retry_after' => 0,
				'replayed'    => 'true' === (string) wp_remote_retrieve_header( $response, 'idempotent-replayed' ),
			);
		}

		$code    = is_array( $body ) && isset( $body['error'] ) && is_string( $body['error'] ) ? $body['error'] : 'http_' . $status;
		$message = is_array( $body ) && isset( $body['message'] ) && is_string( $body['message'] ) ? $body['message'] : '';
		$result  = $this->failure( $status, $code, $message, $status >= 500 || in_array( $status, array( 408, 425, 429 ), true ) );

		$result['body']        = is_array( $body ) ? $body : null;
		$result['retry_after'] = self::parse_retry_after( (string) wp_remote_retrieve_header( $response, 'retry-after' ), time() );
		return $result;
	}

	/**
	 * Build a failed result.
	 *
	 * @param int    $status    HTTP status, or 0.
	 * @param string $code      Error code.
	 * @param string $message   Error message.
	 * @param bool   $retryable Whether trying again can help.
	 * @return array
	 */
	private function failure( $status, $code, $message, $retryable ) {
		return array(
			'ok'          => false,
			'status'      => $status,
			'code'        => sanitize_key( $code ),
			'message'     => mb_substr( sanitize_text_field( $message ), 0, 300 ),
			'body'        => null,
			'retryable'   => $retryable,
			'retry_after' => 0,
			'replayed'    => false,
		);
	}

	/**
	 * Read a Retry-After header (seconds or an HTTP date).
	 *
	 * @param string $value Header value.
	 * @param int    $now   Current time.
	 * @return int Seconds to wait, at most a week.
	 */
	public static function parse_retry_after( $value, $now ) {
		$value = trim( $value );
		if ( '' === $value ) {
			return 0;
		}
		if ( ctype_digit( $value ) ) {
			$seconds = (int) $value;
		} else {
			$at      = strtotime( $value );
			$seconds = false === $at ? 0 : $at - $now;
		}
		return max( 0, min( $seconds, 604800 ) );
	}
}
