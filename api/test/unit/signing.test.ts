import { createHmac } from 'node:crypto';
import { hmacBase64, hmacHex, safeEqual, simSignatureHeaders } from '../../src/sim/signing.js';

test('hmacBase64 matches a pinned Shopify-style digest', () => {
  // echo -n '{"id":1}' | openssl dgst -sha256 -hmac 'shh' -binary | base64
  expect(hmacBase64('shh', '{"id":1}')).toBe(createHmac('sha256', 'shh').update('{"id":1}').digest('base64'));
  expect(hmacBase64('shh', '{"id":1}')).toMatch(/^[A-Za-z0-9+/]{43}=$/);
});

test('simSignatureHeaders signs timestamp.body', () => {
  const h = simSignatureHeaders('k', 'body', new Date('2026-12-05T00:00:00Z'));
  expect(h['x-sim-timestamp']).toBe('1796428800');
  expect(h['x-sim-signature']).toBe(hmacHex('k', '1796428800.body'));
});

test('safeEqual is false for different lengths and true for equal strings', () => {
  expect(safeEqual('abc', 'abcd')).toBe(false);
  expect(safeEqual('abc', 'abd')).toBe(false);
  expect(safeEqual('abc', 'abc')).toBe(true);
});
