<?php
/**
 * Loads the plugin's classes on small stand-ins for WordPress and WooCommerce.
 *
 * @package Daloy_For_WooCommerce
 */

define( 'ABSPATH', __DIR__ . '/' );
define( 'MINUTE_IN_SECONDS', 60 );
define( 'DAY_IN_SECONDS', 86400 );
define( 'DALOY_WC_VERSION', 'test' );

require __DIR__ . '/stubs.php';
foreach ( array( 'settings', 'api-client', 'order-data', 'order-payload', 'order-sender', 'order-canceller', 'event-log', 'webhook-controller', 'admin-settings' ) as $daloy_file ) {
	require dirname( __DIR__ ) . '/includes/class-daloy-' . $daloy_file . '.php';
}
require __DIR__ . '/DaloyTestCase.php';
