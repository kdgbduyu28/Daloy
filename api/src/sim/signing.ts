import { createHmac, timingSafeEqual } from 'node:crypto';

export function hmacBase64(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('base64');
}

export function hmacHex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data, 'utf8').digest('hex');
}

/** Signature headers every simulator except Shopify puts on its webhooks. */
export function simSignatureHeaders(
  secret: string,
  body: string,
  now = new Date(),
): Record<'x-sim-signature' | 'x-sim-timestamp', string> {
  const ts = String(Math.floor(now.getTime() / 1000));
  return { 'x-sim-signature': hmacHex(secret, `${ts}.${body}`), 'x-sim-timestamp': ts };
}

/** Constant-time string comparison (false for different lengths). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
