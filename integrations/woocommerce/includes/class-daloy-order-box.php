<?php
/**
 * Box on the order screen.
 *
 * @package Daloy_For_WooCommerce
 */

defined( 'ABSPATH' ) || exit;

/**
 * Shows where an order is in Daloy, with a button to send, cancel or refresh it.
 */
class Daloy_Order_Box {

	const RESEND     = 'daloy_resend_order';
	const CAPABILITY = 'edit_shop_orders';

	/**
	 * Sender.
	 *
	 * @var Daloy_Order_Sender
	 */
	private $sender;

	/**
	 * Canceller.
	 *
	 * @var Daloy_Order_Canceller
	 */
	private $canceller;

	/**
	 * Constructor.
	 *
	 * @param Daloy_Order_Sender    $sender    Sender.
	 * @param Daloy_Order_Canceller $canceller Canceller.
	 */
	public function __construct( Daloy_Order_Sender $sender, Daloy_Order_Canceller $canceller ) {
		$this->sender    = $sender;
		$this->canceller = $canceller;
	}

	/**
	 * Register hooks.
	 *
	 * @return void
	 */
	public function register() {
		add_action( 'add_meta_boxes', array( $this, 'add_box' ) );
		add_action( 'admin_post_' . self::RESEND, array( $this, 'resend' ) );
	}

	/**
	 * Add the box to the order screen, with either order storage.
	 *
	 * @return void
	 */
	public function add_box() {
		add_meta_box( 'daloy-order', __( 'Daloy', 'daloy-for-woocommerce' ), array( $this, 'render' ), wc_get_page_screen_id( 'shop-order' ), 'side' );
	}

	/**
	 * Show the box.
	 *
	 * @param WP_Post|WC_Order $post_or_order Post with the old storage, order with HPOS.
	 * @return void
	 */
	public function render( $post_or_order ) {
		$order = $post_or_order instanceof WP_Post ? Daloy_Order_Data::load( $post_or_order->ID ) : $post_or_order;
		if ( ! $order instanceof WC_Order || ! current_user_can( self::CAPABILITY ) ) {
			return;
		}
		$daloy_id = (string) $order->get_meta( Daloy_Order_Data::ID );
		$status   = (string) $order->get_meta( Daloy_Order_Data::STATUS );
		$error    = (string) $order->get_meta( Daloy_Order_Data::LAST_ERROR );
		$next     = (int) $order->get_meta( Daloy_Order_Data::NEXT_ATTEMPT );
		if ( Daloy_Order_Canceller::gave_up( $order ) ) {
			$button = __( 'Try to cancel again', 'daloy-for-woocommerce' );
		} elseif ( '' === $daloy_id ) {
			$button = __( 'Resend to Daloy', 'daloy-for-woocommerce' );
		} else {
			$button = __( 'Refresh from Daloy', 'daloy-for-woocommerce' );
		}
		$link = wp_nonce_url(
			add_query_arg(
				array(
					'action'   => self::RESEND,
					'order_id' => $order->get_id(),
				),
				admin_url( 'admin-post.php' )
			),
			self::RESEND . '_' . $order->get_id()
		);
		?>
		<p><strong><?php esc_html_e( 'Status:', 'daloy-for-woocommerce' ); ?></strong> <?php echo esc_html( self::label( '' === $daloy_id ? (string) $order->get_meta( Daloy_Order_Data::STATE ) : $status ) ); ?></p>
		<?php if ( '' !== $daloy_id ) : ?>
			<p><strong><?php esc_html_e( 'Daloy order:', 'daloy-for-woocommerce' ); ?></strong> <code><?php echo esc_html( $daloy_id ); ?></code></p>
		<?php endif; ?>
		<?php foreach ( Daloy_Order_Data::shipments( $order ) as $number => $parcel ) : ?>
			<p>
				<?php
				/* translators: %d: parcel number. */
				echo esc_html( sprintf( __( 'Parcel %d:', 'daloy-for-woocommerce' ), $number ) );
				?>
				<code><?php echo esc_html( isset( $parcel['tracking'] ) ? $parcel['tracking'] : '' ); ?></code>
				<?php echo esc_html( isset( $parcel['status'] ) ? str_replace( '_', ' ', $parcel['status'] ) : '' ); ?>
			</p>
		<?php endforeach; ?>
		<?php if ( '' !== $error ) : ?>
			<p><strong><?php esc_html_e( 'Last error:', 'daloy-for-woocommerce' ); ?></strong> <?php echo esc_html( $error ); ?></p>
		<?php endif; ?>
		<?php if ( $next > 0 ) : ?>
			<p>
				<?php
				/* translators: %s: date and time. */
				echo esc_html( sprintf( __( 'Next try: %s', 'daloy-for-woocommerce' ), wp_date( get_option( 'date_format' ) . ' ' . get_option( 'time_format' ), $next ) ) );
				?>
			</p>
		<?php endif; ?>
		<p><a class="button" href="<?php echo esc_url( $link ); ?>"><?php echo esc_html( $button ); ?></a></p>
		<?php
	}

	/**
	 * Handle the button.
	 *
	 * @return void
	 */
	public function resend() {
		$order_id = isset( $_GET['order_id'] ) ? absint( wp_unslash( $_GET['order_id'] ) ) : 0;
		check_admin_referer( self::RESEND . '_' . $order_id );
		if ( ! current_user_can( self::CAPABILITY ) ) {
			wp_die( esc_html__( 'You are not allowed to edit orders.', 'daloy-for-woocommerce' ), '', array( 'response' => 403 ) );
		}
		$order = Daloy_Order_Data::load( $order_id );
		if ( ! $order ) {
			wp_die( esc_html__( 'Order not found.', 'daloy-for-woocommerce' ), '', array( 'response' => 404 ) );
		}
		if ( Daloy_Order_Canceller::gave_up( $order ) ) {
			$this->canceller->enqueue( $order );
		} else {
			$this->sender->resend( $order );
		}
		wp_safe_redirect( $order->get_edit_order_url() );
		exit;
	}

	/**
	 * Words for a state or Daloy status.
	 *
	 * @param string $status State or status.
	 * @return string
	 */
	private static function label( $status ) {
		$labels = array(
			''                  => __( 'Not sent', 'daloy-for-woocommerce' ),
			'queued'            => __( 'Waiting to be sent', 'daloy-for-woocommerce' ),
			'retrying'          => __( 'Will be tried again', 'daloy-for-woocommerce' ),
			'failed'            => __( 'Could not be sent', 'daloy-for-woocommerce' ),
			'skipped'           => __( 'Not needed', 'daloy-for-woocommerce' ),
			'received'          => __( 'Received by Daloy', 'daloy-for-woocommerce' ),
			'on_hold'           => __( 'On hold in Daloy', 'daloy-for-woocommerce' ),
			'processing'        => __( 'In the warehouse', 'daloy-for-woocommerce' ),
			'partially_shipped' => __( 'Partly shipped', 'daloy-for-woocommerce' ),
			'shipped'           => __( 'Shipped', 'daloy-for-woocommerce' ),
			'cancelling'        => __( 'Being cancelled', 'daloy-for-woocommerce' ),
			'cancelled'         => __( 'Cancelled', 'daloy-for-woocommerce' ),
			'return_expected'   => __( 'Return expected', 'daloy-for-woocommerce' ),
			'needs_attention'   => __( 'Needs attention at the warehouse', 'daloy-for-woocommerce' ),
		);
		return isset( $labels[ $status ] ) ? $labels[ $status ] : str_replace( '_', ' ', $status );
	}
}
