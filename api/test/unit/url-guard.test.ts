import { checkWebhookUrl } from '../../src/webhooks/url-guard.js';

const resolveTo = (addr: string) => async () => [addr];
const pub = resolveTo('93.184.216.34');

test.each([
  ['https://hooks.example.com/x', pub, true],
  ['https://hooks.example.com:8443/x', pub, true],
  ['http://hooks.example.com/x', pub, false],
  ['https://user:pw@hooks.example.com/x', pub, false],
  ['https://hooks.example.com:6379/x', pub, false],
  ['https://localhost/x', pub, false],
  ['https://metadata.google.internal/x', pub, false],
  ['https://a.example.com', resolveTo('127.0.0.1'), false],
  ['https://a.example.com', resolveTo('10.1.2.3'), false],
  ['https://a.example.com', resolveTo('172.20.0.1'), false],
  ['https://a.example.com', resolveTo('192.168.1.1'), false],
  ['https://a.example.com', resolveTo('169.254.169.254'), false],
  ['https://a.example.com', resolveTo('100.64.0.1'), false],
  ['https://a.example.com', resolveTo('0.0.0.0'), false],
  ['https://a.example.com', resolveTo('::1'), false],
  ['https://a.example.com', resolveTo('::ffff:192.168.1.1'), false],
  ['https://a.example.com', resolveTo('fd00::1'), false],
  ['https://a.example.com', resolveTo('fe80::1'), false],
  ['https://a.example.com', resolveTo('2606:2800:220:1::1'), true],
  ['https://169.254.169.254/latest', pub, false],
  ['https://[::1]/x', pub, false],
  ['not a url', pub, false],
])('%s (allowPrivate false) → %s', async (url, resolve, ok) => {
  expect((await checkWebhookUrl(url, { allowPrivate: false, resolve })).ok).toBe(ok);
});

test('a host that does not resolve is refused', async () => {
  const r = await checkWebhookUrl('https://nope.example.com', { allowPrivate: false, resolve: async () => Promise.reject(new Error('ENOTFOUND')) });
  expect(r).toEqual({ ok: false, reason: 'host does not resolve' });
});

test('dev and tests may use the local demo receiver over http', async () => {
  expect((await checkWebhookUrl('http://localhost:8030/sim/brand-hooks/kape-tayo', { allowPrivate: true })).ok).toBe(true);
});
