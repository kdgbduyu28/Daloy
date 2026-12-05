import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/** 32-byte AES key from any secret string. */
const keyFrom = (secret: string) => createHash('sha256').update(`daloy-connections:${secret}`).digest();

/** AES-256-GCM: base64url of iv(12) | tag(16) | ciphertext. */
export function sealSecrets(secret: string, value: Record<string, string>): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

/** Throws if the value was tampered with or sealed with another key. */
export function openSecrets(secret: string, sealed: string): Record<string, string> {
  const buf = Buffer.from(sealed, 'base64url');
  if (buf.length < 29) throw new Error('sealed secrets are too short');
  const d = createDecipheriv('aes-256-gcm', keyFrom(secret), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')) as Record<string, string>;
}
