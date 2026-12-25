<?php
/**
 * Webhook event ids already handled.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * A small table whose primary key makes "handle this event once" atomic.
 */
class Daloy_Event_Log {

	const DB_VERSION = '1';
	const OPTION     = 'daloy_db_version';

	/** Daloy keeps events for 30 days, so none can come back later than that. */
	const KEEP_DAYS = 45;

	/**
	 * Table name.
	 *
	 * @return string
	 */
	public static function table() {
		global $wpdb;
		return $wpdb->prefix . 'daloy_events';
	}

	/**
	 * Create the table when this version has not done so yet.
	 *
	 * @return void
	 */
	public static function maybe_install() {
		if ( self::DB_VERSION !== get_option( self::OPTION ) ) {
			self::install();
		}
	}

	/**
	 * Create the table.
	 *
	 * @return void
	 */
	public static function install() {
		global $wpdb;
		require_once ABSPATH . 'wp-admin/includes/upgrade.php';
		$table   = self::table();
		$collate = $wpdb->get_charset_collate();
		dbDelta(
			"CREATE TABLE {$table} (
  event_id char(36) NOT NULL,
  received_at datetime NOT NULL,
  PRIMARY KEY  (event_id),
  KEY received_at (received_at)
) {$collate};"
		);
		update_option( self::OPTION, self::DB_VERSION, true );
	}

	/**
	 * Claim an event.
	 *
	 * @param string $event_id Event id.
	 * @return bool|null True when it is new, false when it was handled before, null on a database error.
	 */
	public function claim( $event_id ) {
		global $wpdb;
		// phpcs:disable WordPress.DB.DirectDatabaseQuery -- The plugin's own table.
		$wpdb->query( $wpdb->prepare( 'DELETE FROM %i WHERE received_at < %s LIMIT 100', self::table(), gmdate( 'Y-m-d H:i:s', time() - self::KEEP_DAYS * DAY_IN_SECONDS ) ) );
		$rows = $wpdb->query( $wpdb->prepare( 'INSERT IGNORE INTO %i (event_id, received_at) VALUES (%s, %s)', self::table(), $event_id, gmdate( 'Y-m-d H:i:s' ) ) );
		// phpcs:enable WordPress.DB.DirectDatabaseQuery
		return false === $rows ? null : 1 === (int) $rows;
	}

	/**
	 * Give an event back after a failure, so Daloy's next delivery is handled.
	 *
	 * @param string $event_id Event id.
	 * @return void
	 */
	public function release( $event_id ) {
		global $wpdb;
		$wpdb->delete( self::table(), array( 'event_id' => $event_id ), array( '%s' ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- The plugin's own table.
	}
}
