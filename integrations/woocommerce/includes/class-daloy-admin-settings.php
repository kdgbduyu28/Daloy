<?php
/**
 * Settings page.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * WooCommerce > Daloy.
 */
class Daloy_Admin_Settings {

	const PAGE       = 'daloy-settings';
	const CAPABILITY = 'manage_woocommerce';
	const SAVE       = 'daloy_save_settings';
	const TEST       = 'daloy_test_connection';

	/**
	 * Settings.
	 *
	 * @var Daloy_Settings
	 */
	private $settings;

	/**
	 * API client.
	 *
	 * @var Daloy_Api_Client
	 */
	private $client;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Settings   $settings Settings.
	 * @param Daloy_Api_Client $client   API client.
	 */
	public function __construct( Daloy_Settings $settings, Daloy_Api_Client $client ) {
		$this->settings = $settings;
		$this->client   = $client;
	}

	/**
	 * Register hooks.
	 *
	 * @return void
	 */
	public function register() {
		add_action( 'admin_menu', array( $this, 'add_page' ), 60 );
		add_action( 'admin_post_' . self::SAVE, array( $this, 'save' ) );
		add_action( 'admin_post_' . self::TEST, array( $this, 'test' ) );
	}

	/**
	 * Add the page to the WooCommerce menu.
	 *
	 * @return void
	 */
	public function add_page() {
		add_submenu_page( 'woocommerce', __( 'Daloy', 'daloy-for-woocommerce' ), __( 'Daloy', 'daloy-for-woocommerce' ), self::CAPABILITY, self::PAGE, array( $this, 'render' ) );
	}

	/**
	 * Save the form.
	 *
	 * @return void
	 */
	public function save() {
		$this->require_capability();
		check_admin_referer( self::SAVE );

		$url      = isset( $_POST['daloy_url'] ) ? sanitize_text_field( wp_unslash( $_POST['daloy_url'] ) ) : '';
		$key      = isset( $_POST['daloy_key'] ) ? sanitize_text_field( wp_unslash( $_POST['daloy_key'] ) ) : '';
		$secret   = isset( $_POST['daloy_secret'] ) ? sanitize_text_field( wp_unslash( $_POST['daloy_secret'] ) ) : '';
		$statuses = isset( $_POST['daloy_statuses'] ) ? array_map( 'sanitize_key', (array) wp_unslash( $_POST['daloy_statuses'] ) ) : array();
		$result   = $this->settings->save( $url, $key, $secret, array_intersect( $statuses, array_keys( self::status_choices() ) ) );

		if ( is_wp_error( $result ) ) {
			$this->finish( 'error', $result->get_error_message() );
		}
		$this->finish( 'success', __( 'Settings saved.', 'daloy-for-woocommerce' ) );
	}

	/**
	 * Try the saved URL and key.
	 *
	 * @return void
	 */
	public function test() {
		$this->require_capability();
		check_admin_referer( self::TEST );

		$result = $this->client->test();
		if ( $result['ok'] ) {
			/* translators: %s: brand name in Daloy. */
			$this->finish( 'success', sprintf( __( 'Connected. This API key belongs to %s.', 'daloy-for-woocommerce' ), sanitize_text_field( $result['body']['brand']['name'] ) ) );
		}
		if ( 401 === $result['status'] ) {
			$this->finish( 'error', __( 'Daloy answered, but refused the API key.', 'daloy-for-woocommerce' ) );
		}
		/* translators: 1: error message, 2: error code. */
		$this->finish( 'error', sprintf( __( 'Could not connect: %1$s (%2$s)', 'daloy-for-woocommerce' ), $result['message'], $result['code'] ) );
	}

	/**
	 * Show the page.
	 *
	 * @return void
	 */
	public function render() {
		$this->require_capability();
		$notice = get_transient( self::notice_name() );
		delete_transient( self::notice_name() );
		$chosen = $this->settings->statuses();
		?>
		<div class="wrap">
			<h1><?php esc_html_e( 'Daloy', 'daloy-for-woocommerce' ); ?></h1>
			<?php if ( is_array( $notice ) ) : ?>
				<div class="notice notice-<?php echo esc_attr( $notice['type'] ); ?>" role="status"><p><?php echo esc_html( $notice['text'] ); ?></p></div>
			<?php endif; ?>

			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
				<input type="hidden" name="action" value="<?php echo esc_attr( self::SAVE ); ?>">
				<?php wp_nonce_field( self::SAVE ); ?>
				<table class="form-table" role="presentation">
					<tr>
						<th scope="row"><label for="daloy_url"><?php esc_html_e( 'API URL', 'daloy-for-woocommerce' ); ?></label></th>
						<td>
							<?php $url_fixed = $this->settings->has_constant( Daloy_Settings::CONSTANT_URL ); ?>
							<input type="url" class="regular-text" id="daloy_url" name="daloy_url" value="<?php echo esc_attr( $this->settings->api_url() ); ?>" placeholder="https://" <?php disabled( $url_fixed ); ?>>
							<p class="description">
								<?php
								if ( $url_fixed ) {
									self::constant_text( Daloy_Settings::CONSTANT_URL );
								} else {
									esc_html_e( 'Must start with https://, except on localhost. If you change it, enter the API key again.', 'daloy-for-woocommerce' );
								}
								?>
							</p>
						</td>
					</tr>
					<?php
					$this->secret_row( 'daloy_key', __( 'API key', 'daloy-for-woocommerce' ), Daloy_Settings::CONSTANT_KEY, '' !== $this->settings->api_key() );
					$this->secret_row( 'daloy_secret', __( 'Webhook secret', 'daloy-for-woocommerce' ), Daloy_Settings::CONSTANT_SECRET, '' !== $this->settings->webhook_secret() );
					?>
					<tr>
						<th scope="row"><?php esc_html_e( 'Send orders that become', 'daloy-for-woocommerce' ); ?></th>
						<td>
							<fieldset>
								<legend class="screen-reader-text"><?php esc_html_e( 'Send orders that become', 'daloy-for-woocommerce' ); ?></legend>
								<?php foreach ( self::status_choices() as $status => $label ) : ?>
									<label><input type="checkbox" name="daloy_statuses[]" value="<?php echo esc_attr( $status ); ?>" <?php checked( in_array( $status, $chosen, true ) ); ?>> <?php echo esc_html( $label ); ?></label><br>
								<?php endforeach; ?>
							</fieldset>
						</td>
					</tr>
					<tr>
						<th scope="row"><?php esc_html_e( 'Webhook URL', 'daloy-for-woocommerce' ); ?></th>
						<td>
							<code><?php echo esc_html( rest_url( Daloy_Webhook_Controller::REST_NAMESPACE . Daloy_Webhook_Controller::ROUTE ) ); ?></code>
							<p class="description"><?php esc_html_e( 'Subscribe this address in Daloy to order.received, order.shipped, order.cancelled and tracking.updated, then save the secret Daloy returns above.', 'daloy-for-woocommerce' ); ?></p>
						</td>
					</tr>
				</table>
				<?php submit_button(); ?>
			</form>

			<h2><?php esc_html_e( 'Test connection', 'daloy-for-woocommerce' ); ?></h2>
			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>">
				<input type="hidden" name="action" value="<?php echo esc_attr( self::TEST ); ?>">
				<?php wp_nonce_field( self::TEST ); ?>
				<p><?php esc_html_e( 'Uses the saved settings, so save your changes first. No order is created.', 'daloy-for-woocommerce' ); ?></p>
				<?php submit_button( __( 'Test connection', 'daloy-for-woocommerce' ), 'secondary', 'daloy_test', false ); ?>
			</form>
		</div>
		<?php
	}

	/**
	 * Show a write-only field. The saved value is never sent to the browser.
	 *
	 * @param string $id       Field id and name.
	 * @param string $label    Label.
	 * @param string $constant Constant that can supply it.
	 * @param bool   $is_set   Whether a value is saved.
	 * @return void
	 */
	private function secret_row( $id, $label, $constant, $is_set ) {
		$fixed = $this->settings->has_constant( $constant );
		?>
		<tr>
			<th scope="row"><label for="<?php echo esc_attr( $id ); ?>"><?php echo esc_html( $label ); ?></label></th>
			<td>
				<input type="password" class="regular-text" id="<?php echo esc_attr( $id ); ?>" name="<?php echo esc_attr( $id ); ?>" value="" autocomplete="new-password" <?php disabled( $fixed ); ?>>
				<p class="description">
					<?php
					if ( $fixed ) {
						self::constant_text( $constant );
					} elseif ( $is_set ) {
						esc_html_e( 'Saved, and not shown again. Leave empty to keep it.', 'daloy-for-woocommerce' );
					} else {
						esc_html_e( 'Not set.', 'daloy-for-woocommerce' );
					}
					?>
				</p>
			</td>
		</tr>
		<?php
	}

	/**
	 * Say that a constant supplies a value.
	 *
	 * @param string $constant Constant name.
	 * @return void
	 */
	private static function constant_text( $constant ) {
		/* translators: %s: constant name. */
		echo esc_html( sprintf( __( 'Set by %s in wp-config.php.', 'daloy-for-woocommerce' ), $constant ) );
	}

	/**
	 * Statuses that make sense for sending an order.
	 *
	 * @return array Label by status, without the "wc-" prefix.
	 */
	private static function status_choices() {
		$choices = array();
		foreach ( wc_get_order_statuses() as $status => $label ) {
			$status = 0 === strpos( $status, 'wc-' ) ? substr( $status, 3 ) : $status;
			if ( ! in_array( $status, array( 'pending', 'cancelled', 'refunded', 'failed', 'checkout-draft' ), true ) ) {
				$choices[ $status ] = $label;
			}
		}
		return $choices;
	}

	/**
	 * Stop users who may not manage the shop.
	 *
	 * @return void
	 */
	private function require_capability() {
		if ( ! current_user_can( self::CAPABILITY ) ) {
			wp_die( esc_html__( 'You are not allowed to change these settings.', 'daloy-for-woocommerce' ), '', array( 'response' => 403 ) );
		}
	}

	/**
	 * Go back to the page with a message.
	 *
	 * @param string $type "success" or "error".
	 * @param string $text Message.
	 * @return void
	 */
	private function finish( $type, $text ) {
		set_transient(
			self::notice_name(),
			array(
				'type' => $type,
				'text' => $text,
			),
			MINUTE_IN_SECONDS
		);
		wp_safe_redirect( admin_url( 'admin.php?page=' . self::PAGE ) );
		exit;
	}

	/**
	 * Transient that carries the message for the current user.
	 *
	 * @return string
	 */
	private static function notice_name() {
		return 'daloy_notice_' . get_current_user_id();
	}
}
