<?php
/**
 * Plugin Name:          Daloy for WooCommerce
 * Plugin URI:           https://github.com/kdgbduyu28/Daloy
 * Description:          Sends WooCommerce orders to Daloy for fulfilment and brings tracking back.
 * Version:              1.1.0
 * Requires at least:    6.5
 * Requires PHP:         7.4
 * Requires Plugins:     woocommerce
 * WC requires at least: 8.2
 * Author:               Timothy Borja
 * License:              MIT
 * License URI:          https://opensource.org/license/mit
 * Text Domain:          daloy-for-woocommerce
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

define( 'DALOY_WC_VERSION', '1.1.0' );
define( 'DALOY_WC_FILE', __FILE__ );

require_once __DIR__ . '/includes/class-daloy-settings.php';
require_once __DIR__ . '/includes/class-daloy-api-client.php';
require_once __DIR__ . '/includes/class-daloy-order-data.php';
require_once __DIR__ . '/includes/class-daloy-order-payload.php';
require_once __DIR__ . '/includes/class-daloy-order-sender.php';
require_once __DIR__ . '/includes/class-daloy-order-canceller.php';
require_once __DIR__ . '/includes/class-daloy-event-log.php';
require_once __DIR__ . '/includes/class-daloy-webhook-controller.php';
require_once __DIR__ . '/includes/class-daloy-admin-settings.php';
require_once __DIR__ . '/includes/class-daloy-order-box.php';
require_once __DIR__ . '/includes/class-daloy-plugin.php';

register_activation_hook( __FILE__, array( 'Daloy_Event_Log', 'install' ) );
add_action( 'before_woocommerce_init', array( 'Daloy_Plugin', 'declare_compatibility' ) );
add_action( 'plugins_loaded', array( 'Daloy_Plugin', 'init' ) );
