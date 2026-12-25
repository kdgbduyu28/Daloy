<?php
/**
 * Plugin wiring.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Creates the plugin's objects and registers their hooks.
 */
class Daloy_Plugin {

	/**
	 * Tell WooCommerce the plugin works with High-Performance Order Storage.
	 *
	 * @return void
	 */
	public static function declare_compatibility() {
		if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', DALOY_WC_FILE, true );
		}
	}

	/**
	 * Start the plugin once WooCommerce is loaded.
	 *
	 * @return void
	 */
	public static function init() {
		if ( ! class_exists( 'WooCommerce' ) ) {
			return;
		}

		$settings  = new Daloy_Settings();
		$sender    = new Daloy_Order_Sender( $settings, new Daloy_Api_Client( $settings ) );
		$canceller = new Daloy_Order_Canceller( new Daloy_Api_Client( $settings ) );
		$webhooks  = new Daloy_Webhook_Controller( $settings, new Daloy_Event_Log() );

		// Also creates the table after an update or on a new multisite blog, where activation does not run.
		add_action( 'init', array( 'Daloy_Event_Log', 'maybe_install' ) );
		add_action( 'woocommerce_order_status_changed', array( $sender, 'on_status_changed' ), 10, 3 );
		add_action( Daloy_Order_Sender::HOOK, array( $sender, 'process' ) );
		add_action( 'woocommerce_order_status_changed', array( $canceller, 'on_status_changed' ), 10, 3 );
		add_action( Daloy_Order_Canceller::HOOK, array( $canceller, 'process' ) );
		add_action( 'rest_api_init', array( $webhooks, 'register_routes' ) );

		if ( is_admin() ) {
			( new Daloy_Admin_Settings( $settings, new Daloy_Api_Client( $settings ) ) )->register();
			( new Daloy_Order_Box( $sender, $canceller ) )->register();
		}
	}
}
