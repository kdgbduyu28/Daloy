<?php
/**
 * Removes the plugin's settings, table and queued actions.
 *
 * What was saved on orders (Daloy ids, tracking) stays, as WooCommerce keeps orders too. Define
 * WC_REMOVE_ALL_DATA as true in wp-config.php to remove it as well.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

/**
 * Clean the current site.
 *
 * @return void
 */
function daloy_wc_uninstall_site() {
	global $wpdb;

	foreach ( array( 'daloy_api_url', 'daloy_api_key', 'daloy_webhook_secret', 'daloy_order_statuses', 'daloy_db_version' ) as $option ) {
		delete_option( $option );
	}
	if ( function_exists( 'as_unschedule_all_actions' ) ) {
		as_unschedule_all_actions( 'daloy_send_order' );
		as_unschedule_all_actions( 'daloy_cancel_order' );
	}

	// phpcs:disable WordPress.DB.DirectDatabaseQuery -- One-time removal of the plugin's own data.
	$wpdb->query( $wpdb->prepare( 'DROP TABLE IF EXISTS %i', $wpdb->prefix . 'daloy_events' ) );

	if ( defined( 'WC_REMOVE_ALL_DATA' ) && true === WC_REMOVE_ALL_DATA ) {
		$like  = $wpdb->esc_like( '_daloy_' ) . '%';
		$table = $wpdb->prefix . 'wc_orders_meta';
		$wpdb->query( $wpdb->prepare( 'DELETE FROM %i WHERE meta_key LIKE %s', $wpdb->postmeta, $like ) );
		if ( $table === $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $wpdb->esc_like( $table ) ) ) ) {
			$wpdb->query( $wpdb->prepare( 'DELETE FROM %i WHERE meta_key LIKE %s', $table, $like ) );
		}
	}
	// phpcs:enable WordPress.DB.DirectDatabaseQuery
}

if ( is_multisite() ) {
	$daloy_wc_sites = get_sites(
		array(
			'fields' => 'ids',
			'number' => 0,
		)
	);
	foreach ( $daloy_wc_sites as $daloy_wc_site ) {
		switch_to_blog( $daloy_wc_site );
		daloy_wc_uninstall_site();
		restore_current_blog();
	}
} else {
	daloy_wc_uninstall_site();
}
