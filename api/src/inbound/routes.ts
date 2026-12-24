import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { connectionById } from '../connections/store.js';
import { hmacBase64, hmacHex, safeEqual } from './signing.js';
import { withScope } from '../db/scope.js';
import type { SimSystem } from '../db/schema.js';
import { newEnvelope } from '../messaging/envelope.js';
import { enqueue } from '../messaging/outbox.js';
import { topologyNames } from '../messaging/topology.js';
import { soapEnvelope } from '../connectors/retailer.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SKEW_S = 300;
const SYSTEMS: SimSystem[] = ['shopify', 'retailer', 'wms', 'carrier'];

const soapFault = (msg: string) =>
  soapEnvelope(`    <soap:Fault><faultcode>soap:Client</faultcode><faultstring>${msg.replace(/[<>&]/g, '')}</faultstring></soap:Fault>`);

/**
 * Inbound partner webhooks (spec §5.1): verify the signature on the raw bytes, store the raw
 * message (dedupe by the partner's delivery id, else a hash of the body), answer at once, and
 * process later through the partner.webhook worker.
 */
export const hookRoutes: FastifyPluginAsync<{ now?: () => Date }> = async (app, opts) => {
  const now = opts.now ?? (() => new Date());
  const names = topologyNames(app.config.amqpPrefix, app.config.retryDelaysMs.length);
  // Signatures cover the exact bytes: keep the body as a string, whatever the content type.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1_000_000 }, (_req, body, done) => done(null, body));

  app.post<{ Params: { system: string; id: string } }>('/hooks/:system/:id', { schema: { hide: true } }, async (req, reply) => {
    const { system, id } = req.params;
    const isSoap = system === 'retailer';
    const deny = (code: number, error: string) =>
      isSoap ? reply.code(code).type('text/xml; charset=utf-8').send(soapFault(error)) : reply.code(code).send({ error });
    if (!SYSTEMS.includes(system as SimSystem) || !UUID.test(id)) return deny(404, 'not_found');
    const body = typeof req.body === 'string' ? req.body : '';
    const h = req.headers;

    const conn = await withScope(app.db, { kind: 'system' }, (tx) => connectionById(tx, app.config.secretsKey, id));
    if (!conn || conn.system !== system) return deny(404, 'not_found');
    const secret = conn.secrets.webhookSecret ?? '';

    let topic: string;
    let providerId: string;
    if (system === 'shopify') {
      const sig = String(h['x-shopify-hmac-sha256'] ?? '');
      if (!secret || !safeEqual(sig, hmacBase64(secret, body))) return deny(401, 'bad_signature');
      topic = String(h['x-shopify-topic'] ?? '');
      providerId = String(h['x-shopify-webhook-id'] ?? '') || createHash('sha256').update(body).digest('hex');
    } else {
      const ts = Number(h['x-sim-timestamp']);
      const sig = String(h['x-sim-signature'] ?? '');
      if (!secret || !Number.isInteger(ts) || !safeEqual(sig, hmacHex(secret, `${ts}.${body}`))) return deny(401, 'bad_signature');
      if (Math.abs(now().getTime() / 1000 - ts) > MAX_SKEW_S) return deny(401, 'stale_timestamp');
      providerId = createHash('sha256').update(body).digest('hex');
      if (isSoap) {
        topic = String(h.soapaction ?? '').replaceAll('"', '').replace('urn:sari:', '');
        if (topic !== 'SubmitPurchaseOrder') return deny(500, `Unknown SOAPAction "${topic}"`);
      } else {
        try {
          topic = String((JSON.parse(body) as { event?: unknown }).event ?? '');
        } catch {
          return deny(400, 'malformed_json');
        }
      }
    }
    if (!topic) return deny(400, 'missing_topic');

    const headers = Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('x-') || k === 'content-type' || k === 'soapaction').map(([k, v]) => [k, String(v)]));
    const fresh = await withScope(app.db, { kind: 'system' }, async (tx) => {
      const row = await tx
        .insertInto('inbound_messages')
        .values({ connection_id: conn.id, tenant_id: conn.tenantId, system: conn.system, topic, provider_id: providerId, headers: JSON.stringify(headers), body })
        .onConflict((oc) => oc.columns(['connection_id', 'provider_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!row) return false;
      await enqueue(tx, { exchange: names.commands, routingKey: 'partner.webhook' }, newEnvelope('partner.webhook', { inboundId: row.id, system: conn.system }, { tenantId: conn.tenantId }));
      return true;
    });
    req.log.info({ system, topic, duplicate: !fresh }, 'webhook received');
    if (isSoap) {
      return reply
        .type('text/xml; charset=utf-8')
        .send(soapEnvelope('    <sari:SubmitPurchaseOrderResponse><sari:Accepted>true</sari:Accepted></sari:SubmitPurchaseOrderResponse>'));
    }
    return { ok: true, duplicate: !fresh };
  });
};
