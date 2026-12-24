import { SpanStatusCode } from '@opentelemetry/api';
import { buildApp } from '../../src/app.js';
import { partnerRequest, pathPattern } from '../../src/connectors/http.js';
import { runWithContext } from '../../src/context.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { consumeSpan, publishSpan, traceHeaders } from '../../src/tracing.js';
import { testConfig } from '../helpers/config.js';
import { recordSpans } from '../helpers/tracing.js';

let rec: ReturnType<typeof recordSpans> | null = null;
afterEach(async () => {
  await rec?.stop();
  rec = null;
});

const env = () => newEnvelope('wms.submit', { shipTo: { name: 'Maria Santos' } }, { correlationId: 'order-1' });
const target = { exchange: 'daloy.commands', routingKey: 'wms.submit' };
const answering = (status: number, body: string) => (async () => new Response(body, { status })) as typeof fetch;

test('switched off, the work still runs and messages gain no headers', async () => {
  const seen = await publishSpan(target, env(), {}, async () => traceHeaders());
  expect(seen).toEqual({});
});

test('a consumer continues the trace its message carries', async () => {
  rec = recordSpans();
  const headers = await publishSpan(target, env(), {}, async () => traceHeaders());
  expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  await consumeSpan('daloy.wms.submit', env(), headers, async () => undefined);
  const [consumed] = rec.named('process wms.submit');
  expect(rec.path(consumed)).toEqual(['process wms.submit', 'send wms.submit']);
  expect(consumed!.attributes).toMatchObject({ 'daloy.correlation_id': 'order-1', 'daloy.partner': 'wms', 'messaging.destination.name': 'daloy.wms.submit' });
});

test('a failed partner call records its status and error class, not what the partner said', async () => {
  rec = recordSpans();
  const call = () => partnerRequest({
    partner: 'carrier',
    operation: 'POST /rates',
    label: 'Bilis Express POST /rates',
    url: 'http://carrier.test/rates?token=s3cret',
    headers: { authorization: 'Bearer s3cret' },
    json: { shipTo: { name: 'Maria Santos' } },
    fetchImpl: answering(503, 'no route to Maria Santos'),
  });
  await expect(runWithContext({ correlationId: 'order-1' }, call)).rejects.toThrow('HTTP 503');
  const [span] = rec.named('carrier POST /rates');
  expect(span!.status.code).toBe(SpanStatusCode.ERROR);
  expect(span!.status.message).toBeUndefined();
  expect(span!.attributes).toMatchObject({ 'daloy.correlation_id': 'order-1', 'http.response.status_code': 503, 'error.type': 'PartnerTransientError' });
  expect(span!.events).toEqual([]);
  expect(JSON.stringify([span!.name, span!.attributes])).not.toMatch(/Maria|s3cret/);
});

test('partner paths lose their ids', () => {
  expect(pathPattern('/orders')).toBe('/orders');
  expect(pathPattern('/orders/3f2a/label')).toBe('/orders/:id/label');
  expect(pathPattern('/shipments/BX0000000001/void')).toBe('/shipments/:id/void');
  expect(pathPattern('/inventory?clientCode=KAPE')).toBe('/inventory');
});

test('health checks and unknown addresses are not traced, and a sample ratio of 0 keeps nothing', async () => {
  rec = recordSpans();
  const app = await buildApp({ config: testConfig() });
  await app.inject({ url: '/health' });
  await app.inject({ url: '/no/such/maria.santos' });
  await app.close();
  expect(rec.spans()).toEqual([]);
  await rec.stop();

  rec = recordSpans(0);
  await publishSpan(target, env(), {}, async () => undefined);
  expect(rec.spans()).toEqual([]);
});
