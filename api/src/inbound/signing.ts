import { createHmac, timingSafeEqual } from 'node:crypto';

// Daloy's own copy: the simulators are other companies' systems, so Daloy shares no code with them.
export const hmacBase64 = (secret: string, body: string) => createHmac('sha256', secret).update(body, 'utf8').digest('base64');
export const hmacHex = (secret: string, data: string) => createHmac('sha256', secret).update(data, 'utf8').digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
