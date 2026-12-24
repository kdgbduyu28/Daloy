<?php
/**
 * @package Daloy_For_WooCommerce
 */

final class SettingsTest extends DaloyTestCase {

	/** @dataProvider urls */
	public function test_api_url_rules( $typed, $expected ) {
		$url = Daloy_Settings::normalise_url( $typed );
		$this->assertSame( $expected, is_wp_error( $url ) ? null : $url );
	}

	public function urls() {
		return array(
			array( 'https://api.example.test/', 'https://api.example.test' ),
			array( 'https://api.example.test/v1/', 'https://api.example.test' ),
			array( 'http://localhost:8030', 'http://localhost:8030' ),
			array( 'http://127.0.0.1:8030', 'http://127.0.0.1:8030' ),
			array( 'http://api.example.test', null ),
			array( 'http://localhost.example.test', null ),
			array( 'https://user:pass@api.example.test', null ),
			array( 'https://api.example.test/?a=b', null ),
			array( 'ftp://localhost', null ),
			array( 'nonsense', null ),
		);
	}

	public function test_empty_key_keeps_the_saved_one() {
		$this->assertTrue( $this->settings->save( 'https://api.example.test', '', '', array( 'processing' ) ) );
		$this->assertSame( 'test-api-key', $this->settings->api_key() );
	}

	public function test_a_new_url_drops_the_saved_key() {
		$result = $this->settings->save( 'https://other.example.test', '', '', array( 'processing' ) );
		$this->assertSame( 'daloy_key_removed', $result->get_error_code() );
		$this->assertSame( '', $this->settings->api_key() );
	}

	public function test_a_key_with_a_line_break_is_refused() {
		$this->assertTrue( is_wp_error( $this->settings->save( 'https://api.example.test', "a\nb", '', array() ) ) );
		$this->assertSame( 'test-api-key', $this->settings->api_key() );
	}

	public function test_a_constant_wins() {
		$settings = new class() extends Daloy_Settings {
			protected function constant( $name ) {
				return self::CONSTANT_KEY === $name ? 'constant-key' : '';
			}
		};
		$settings->save( 'https://api.example.test', 'typed-key', '', array() );
		$this->assertSame( 'constant-key', $settings->api_key() );
		$this->assertSame( 'test-api-key', Fake::$options[ Daloy_Settings::OPTION_KEY ] );
	}
}
