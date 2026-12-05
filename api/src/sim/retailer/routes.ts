import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { accountByCredential, type SimAccount } from '../accounts.js';
import { registerChaos } from '../chaos.js';
import { safeEqual } from '../signing.js';
import type { SimPluginOptions } from '../index.js';
import { DtdNotAllowedError, parseSoap, sariXml, soapEnvelope, soapFault } from '../xml.js';
import { SHIP_NOTICE_ACTION, type PoPayload } from './store.js';

function basicAuth(req: FastifyRequest): { username: string; password: string } | null {
  const h = req.headers.authorization;
  if (!h?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  return i < 0 ? null : { username: decoded.slice(0, i), password: decoded.slice(i + 1) };
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Sari Retail Group B2B SOAP 1.1 endpoint: accepts ship notices against its purchase orders. */
export const retailerRoutes: FastifyPluginAsync<SimPluginOptions> = async (app, opts) => {
  const { db } = opts;
  const accountOf = new WeakMap<object, SimAccount | null>();

  app.addContentTypeParser(['text/xml', 'application/xml', 'application/soap+xml'], { parseAs: 'string', bodyLimit: 1_048_576 }, (_req, body, done) =>
    done(null, body),
  );

  registerChaos(app, db, 'retailer', async (req) => {
    const creds = basicAuth(req);
    const account = creds ? ((await accountByCredential(db, 'retailer', 'username', creds.username)) ?? null) : null;
    accountOf.set(req, account && creds && safeEqual(creds.password, account.credentials.password!) ? account : null);
    return account?.id ?? null;
  }, opts.chaos);

  const fault = (reply: FastifyReply, code: 'soap:Client' | 'soap:Server', message: string) =>
    reply.code(500).type('text/xml; charset=utf-8').send(soapFault(code, message));

  app.post('/soap', { schema: { hide: true } }, async (req, reply) => {
    const account = accountOf.get(req);
    if (!account) return fault(reply, 'soap:Client', 'Authentication failed');
    const action = String(req.headers.soapaction ?? '').replace(/^"|"$/g, '');
    if (action !== SHIP_NOTICE_ACTION) return fault(reply, 'soap:Client', `Unknown SOAPAction "${action}"`);
    let body: Record<string, unknown> | null;
    try {
      body = typeof req.body === 'string' ? parseSoap(req.body) : null;
    } catch (err) {
      if (err instanceof DtdNotAllowedError) return fault(reply, 'soap:Client', err.message);
      throw err;
    }
    if (!body) return fault(reply, 'soap:Client', 'Malformed XML');
    const notice = body.SubmitShipNotice as Record<string, unknown> | undefined;
    if (!notice) return fault(reply, 'soap:Client', 'Expected a SubmitShipNotice element in the SOAP body');

    const poNumber = str(notice.PONumber);
    const trackingNumber = str(notice.TrackingNumber);
    const carrier = str(notice.Carrier);
    const shipDate = str(notice.ShipDate);
    const rawLines = ((notice.Lines as { Line?: unknown[] } | undefined)?.Line ?? []) as Record<string, unknown>[];
    const lines = rawLines.map((l) => ({ lineNo: Number(str(l.LineNo)), qtyShipped: Number(str(l.QtyShipped)) }));
    if (!poNumber || !trackingNumber || !shipDate || lines.length === 0) {
      return fault(reply, 'soap:Client', 'PONumber, ShipDate, TrackingNumber and at least one Line are required');
    }
    if (lines.some((l) => !Number.isInteger(l.lineNo) || !Number.isInteger(l.qtyShipped) || l.qtyShipped < 1)) {
      return fault(reply, 'soap:Client', 'LineNo and QtyShipped must be positive integers');
    }

    const now = new Date();
    const result = await db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('sim.orders')
        .selectAll()
        .where('account_id', '=', account.id)
        .where('external_id', '=', poNumber)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return { fault: `Unknown PONumber ${poNumber}` };
      const po = row.payload as unknown as PoPayload;
      const shipped = { ...po.shipped };
      for (const l of lines) {
        const ordered = po.lines.find((x) => x.lineNo === l.lineNo);
        if (!ordered) return { fault: `Unknown LineNo ${l.lineNo} on ${poNumber}` };
        const total = (shipped[l.lineNo] ?? 0) + l.qtyShipped;
        if (total > ordered.qty) return { fault: `QtyShipped exceeds ordered quantity on line ${l.lineNo}` };
        shipped[l.lineNo] = total;
      }
      const complete = po.lines.every((x) => (shipped[x.lineNo] ?? 0) >= x.qty);
      const next: PoPayload = { ...po, shipped, shipNotices: [...po.shipNotices, { trackingNumber, carrier, shipDate, lines }] };
      await tx
        .updateTable('sim.orders')
        .set({ status: complete ? 'shipped' : 'partially_shipped', payload: JSON.stringify(next), updated_at: now })
        .where('id', '=', row.id)
        .execute();
      return { fault: null };
    });
    if (result.fault) return fault(reply, 'soap:Client', result.fault);

    return reply
      .type('text/xml; charset=utf-8')
      .send(
        soapEnvelope(
          `    <sari:SubmitShipNoticeResponse>\n${sariXml({ Accepted: 'true', NoticeId: randomUUID() }, '      ')}\n    </sari:SubmitShipNoticeResponse>`,
        ),
      );
  });
};
