<?php
/**
 * Stored settings.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Reads and saves the settings. A constant in wp-config.php always wins over the saved value.
 */
class Daloy_Settings {

	const OPTION_URL      = 'daloy_api_url';
	const OPTION_KEY      = 'daloy_api_key';
	const OPTION_SECRET   = 'daloy_webhook_secret';
	const OPTION_STATUSES = 'daloy_order_statuses';

	const CONSTANT_URL    = 'DALOY_API_URL';
	const CONSTANT_KEY    = 'DALOY_API_KEY';
	const CONSTANT_SECRET = 'DALOY_WEBHOOK_SECRET';

	/**
	 * The value of a wp-config constant.
	 *
	 * @param string $name Constant name.
	 * @return string Empty when the constant is not set.
	 */
	protected function constant( $name ) {
		return defined( $name ) ? trim( (string) constant( $name ) ) : '';
	}

	/**
	 * Whether a wp-config constant supplies a setting.
	 *
	 * @param string $name Constant name.
	 * @return bool
	 */
	public function has_constant( $name ) {
		return '' !== $this->constant( $name );
	}

	/**
	 * API base URL without a trailing slash.
	 *
	 * @return string Empty when unset or not allowed.
	 */
	public function api_url() {
		$raw = $this->constant( self::CONSTANT_URL );
		if ( '' === $raw ) {
			$raw = (string) get_option( self::OPTION_URL, '' );
		}
		$url = self::normalise_url( $raw );
		return is_wp_error( $url ) ? '' : $url;
	}

	/**
	 * API key. Never print or log it.
	 *
	 * @return string
	 */
	public function api_key() {
		$key = $this->constant( self::CONSTANT_KEY );
		if ( '' === $key ) {
			$key = (string) get_option( self::OPTION_KEY, '' );
		}
		return self::is_token( $key ) ? $key : '';
	}

	/**
	 * Webhook signing secret. Never print or log it.
	 *
	 * @return string
	 */
	public function webhook_secret() {
		$secret = $this->constant( self::CONSTANT_SECRET );
		return '' === $secret ? (string) get_option( self::OPTION_SECRET, '' ) : $secret;
	}

	/**
	 * Order statuses that send an order, without the "wc-" prefix.
	 *
	 * @return string[]
	 */
	public function statuses() {
		return array_values( array_filter( (array) get_option( self::OPTION_STATUSES, array( 'processing' ) ), 'is_string' ) );
	}

	/**
	 * Whether orders can be sent.
	 *
	 * @return bool
	 */
	public function is_configured() {
		return '' !== $this->api_url() && '' !== $this->api_key();
	}

	/**
	 * Save the settings form. An empty key or secret keeps the saved one.
	 *
	 * @param string   $url      API URL as typed.
	 * @param string   $key      New API key, or empty.
	 * @param string   $secret   New webhook secret, or empty.
	 * @param string[] $statuses Chosen order statuses.
	 * @return true|WP_Error
	 */
	public function save( $url, $key, $secret, array $statuses ) {
		if ( ( '' !== $key && ! self::is_token( $key ) ) || ( '' !== $secret && ! self::is_token( $secret ) ) ) {
			return new WP_Error( 'daloy_invalid_token', __( 'The API key or webhook secret has characters that are not allowed. Nothing was saved.', 'daloy-for-woocommerce' ) );
		}

		$key_removed = false;
		if ( ! $this->has_constant( self::CONSTANT_URL ) ) {
			$clean = '' === trim( $url ) ? '' : self::normalise_url( $url );
			if ( is_wp_error( $clean ) ) {
				return $clean;
			}
			// A saved key only ever goes to the server it was entered for, so changing the URL cannot leak it.
			$old = (string) get_option( self::OPTION_URL, '' );
			if ( $old !== $clean && '' === $key && '' !== (string) get_option( self::OPTION_KEY, '' ) ) {
				delete_option( self::OPTION_KEY );
				$key_removed = true;
			}
			update_option( self::OPTION_URL, $clean, false );
		}
		if ( '' !== $key && ! $this->has_constant( self::CONSTANT_KEY ) ) {
			update_option( self::OPTION_KEY, $key, false );
		}
		if ( '' !== $secret && ! $this->has_constant( self::CONSTANT_SECRET ) ) {
			update_option( self::OPTION_SECRET, $secret, false );
		}
		update_option( self::OPTION_STATUSES, array_values( array_unique( $statuses ) ), false );

		if ( $key_removed ) {
			return new WP_Error( 'daloy_key_removed', __( 'Settings saved. The API URL changed, so the saved API key was removed. Enter the key for the new server.', 'daloy-for-woocommerce' ) );
		}
		return true;
	}

	/**
	 * Check and tidy an API URL: https only, except on localhost.
	 *
	 * @param string $url URL as typed.
	 * @return string|WP_Error URL without a trailing slash or "/v1".
	 */
	public static function normalise_url( $url ) {
		$error = new WP_Error( 'daloy_invalid_url', __( 'Enter an https:// API URL. Plain http:// is allowed only for localhost.', 'daloy-for-woocommerce' ) );
		$parts = wp_parse_url( trim( (string) $url ) );
		if ( ! is_array( $parts ) || empty( $parts['scheme'] ) || empty( $parts['host'] ) ) {
			return $error;
		}
		if ( isset( $parts['user'] ) || isset( $parts['pass'] ) || isset( $parts['query'] ) || isset( $parts['fragment'] ) ) {
			return $error;
		}
		$scheme = strtolower( $parts['scheme'] );
		$host   = strtolower( $parts['host'] );
		$local  = in_array( $host, array( 'localhost', '127.0.0.1', '[::1]' ), true );
		if ( 'https' !== $scheme && ! ( 'http' === $scheme && $local ) ) {
			return $error;
		}
		$path = isset( $parts['path'] ) ? rtrim( $parts['path'], '/' ) : '';
		$path = (string) preg_replace( '#/v1$#', '', $path );
		$port = isset( $parts['port'] ) ? ':' . (int) $parts['port'] : '';
		return $scheme . '://' . $host . $port . $path;
	}

	/**
	 * Whether a value is safe to use as a key or secret (printable ASCII, no spaces).
	 *
	 * @param string $value Value to check.
	 * @return bool
	 */
	private static function is_token( $value ) {
		return 1 === preg_match( '/\A[\x21-\x7e]{1,255}\z/', $value );
	}
}
