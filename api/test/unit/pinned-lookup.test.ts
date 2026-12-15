import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { pinnedDispatcher } from '../../src/webhooks/deliver.js';
import { guardedLookup } from '../../src/webhooks/url-guard.js';

function lookupOnce(lookup: ReturnType<typeof guardedLookup>, host: string, all: boolean) {
  return new Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }>((resolve) =>
    lookup(host, { all }, (err, address, family) => resolve({ err, address, family })),
  );
}

test('guardedLookup refuses a host that resolves to a private address at connect time', async () => {
  const lookup = guardedLookup({ allowPrivate: false, resolve: async () => ['93.184.216.34', '10.0.0.5'] });
  const r = await lookupOnce(lookup, 'hooks.example.com', true);
  expect(r.err?.code).toBe('EPRIVATEADDR');
});

test('guardedLookup returns the checked address in both callback forms', async () => {
  const lookup = guardedLookup({ allowPrivate: false, resolve: async () => ['93.184.216.34'] });
  expect(await lookupOnce(lookup, 'hooks.example.com', true)).toEqual({ err: null, address: [{ address: '93.184.216.34', family: 4 }], family: undefined });
  expect(await lookupOnce(lookup, 'hooks.example.com', false)).toEqual({ err: null, address: '93.184.216.34', family: 4 });
});

describe('pinned dispatcher (DNS rebinding)', () => {
  let got: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    got.push(req.headers);
    res.end('ok');
  });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    got = [];
  });

  test('a host that re-resolves to an internal address after the check is never dialled', async () => {
    // First answer (the URL check) is public; every later answer points inside.
    let calls = 0;
    const resolve = async () => (calls++ === 0 ? ['93.184.216.34'] : ['127.0.0.1']);
    await resolve(); // the earlier checkWebhookUrl call
    const dispatcher = pinnedDispatcher({ allowPrivate: false, resolve });
    try {
      const err = await undiciFetch(`http://rebind.example:${port}/hook`, { method: 'POST', body: '{}', dispatcher }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(((err as Error).cause as NodeJS.ErrnoException).code).toBe('EPRIVATEADDR');
      expect(got).toHaveLength(0);
    } finally {
      await dispatcher.close();
    }
  });

  test('connects to the resolved address while keeping the original Host header', async () => {
    const dispatcher = pinnedDispatcher({ allowPrivate: true, resolve: async () => ['127.0.0.1'] });
    try {
      const res = await undiciFetch(`http://hooks.example:${port}/hook`, { method: 'POST', body: '{}', dispatcher });
      expect(res.status).toBe(200);
      expect(got[0]!.host).toBe(`hooks.example:${port}`);
    } finally {
      await dispatcher.close();
    }
  });
});
