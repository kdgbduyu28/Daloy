<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class TestConnectionTest extends DaloyTestCase {

	/** Press the button; returns how the request ended. */
	private function press() {
		$page = new Daloy_Admin_Settings( $this->settings, new Daloy_Api_Client( $this->settings ) );
		try {
			$page->test();
		} catch ( Fake_Exit $e ) {
			return $e->getMessage();
		}
		return '';
	}

	public function test_names_the_brand_and_never_shows_the_key() {
		Fake::$nonce = Daloy_Admin_Settings::TEST;
		$this->answer( 200, array( 'brand' => array( 'id' => self::DALOY_ID, 'slug' => 'kape-tayo', 'name' => 'Kape Tayo' ), 'apiKey' => array( 'id' => self::DALOY_ID, 'name' => 'Shop' ) ) );
		$this->assertSame( 'redirect', $this->press() );
		$this->assertSame( 'https://api.example.test/v1/me', Fake::$requests[0]['url'] );
		$this->assertSame( 'success', Fake::$notices[0]['type'] );
		$this->assertStringContainsString( 'Kape Tayo', Fake::$notices[0]['text'] );
		$this->assertStringNotContainsString( 'test-api-key', Fake::$notices[0]['text'] );
	}

	public function test_a_refused_key_and_a_strange_server_are_errors() {
		Fake::$nonce = Daloy_Admin_Settings::TEST;
		$this->answer( 401, array( 'error' => 'unauthorized', 'message' => 'No' ) );
		$this->answer( 200, array( 'hello' => 'world' ) );
		$this->press();
		$this->press();
		$this->assertSame( array( 'error', 'error' ), array_column( Fake::$notices, 'type' ) );
		$this->assertStringNotContainsString( 'test-api-key', implode( ' ', array_column( Fake::$notices, 'text' ) ) );
	}

	public function test_needs_the_capability_and_the_nonce() {
		$this->assertSame( 'bad nonce', $this->press() );
		Fake::$nonce = Daloy_Admin_Settings::TEST;
		Fake::$can   = false;
		$this->press();
		$this->assertCount( 0, Fake::$requests );
		$this->assertCount( 0, Fake::$notices );
	}
}
