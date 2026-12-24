import { XMLParser } from 'fast-xml-parser';
import type { Connection } from '../connections/store.js';
import { PartnerRejectedError, PartnerTransientError, partnerRequest } from './http.js';

/** Sari Retail Group SOAP 1.1 (docs/partners/sari-retail.md). */
export const SARI_NS = 'urn:sari:b2b:v1';

export const xmlEscape = (s: string | number) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export const soapEnvelope = (inner: string) =>
  `<?xml version="1.0" encoding="utf-8"?>\n<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sari="${SARI_NS}">\n  <soap:Body>\n${inner}\n  </soap:Body>\n</soap:Envelope>`;

const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, processEntities: false, parseTagValue: false });

export interface ShipNotice {
  poNumber: string;
  shipDate: string;
  trackingNumber: string;
  lines: { lineNo: string; qtyShipped: number }[];
}

export async function submitShipNotice(c: Connection, n: ShipNotice) {
  const lines = n.lines.map((l) => `<sari:Line><sari:LineNo>${xmlEscape(l.lineNo)}</sari:LineNo><sari:QtyShipped>${l.qtyShipped}</sari:QtyShipped></sari:Line>`).join('');
  const body = soapEnvelope(
    `    <sari:SubmitShipNotice><sari:PONumber>${xmlEscape(n.poNumber)}</sari:PONumber><sari:ShipDate>${xmlEscape(n.shipDate)}</sari:ShipDate>` +
      `<sari:Carrier>Bilis Express</sari:Carrier><sari:TrackingNumber>${xmlEscape(n.trackingNumber)}</sari:TrackingNumber><sari:Lines>${lines}</sari:Lines></sari:SubmitShipNotice>`,
  );
  const r = await partnerRequest<string>({
    partner: 'retailer',
    operation: 'SubmitShipNotice',
    label: 'Sari Retail SubmitShipNotice',
    url: c.baseUrl,
    as: 'text',
    accept: [500],
    headers: {
      'content-type': 'text/xml; charset=utf-8',
      accept: 'text/xml',
      soapaction: '"urn:sari:SubmitShipNotice"',
      authorization: `Basic ${Buffer.from(`${c.secrets.username}:${c.secrets.password}`).toString('base64')}`,
    },
    body,
  });
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(r.text) as Record<string, unknown>;
  } catch {
    throw new PartnerTransientError(`Sari Retail: unreadable answer (HTTP ${r.status})`, r.status);
  }
  const b = ((doc.Envelope as Record<string, unknown> | undefined)?.Body ?? {}) as Record<string, Record<string, string> | undefined>;
  if (b.Fault) {
    // soap:Client faults are mistakes in our request: fix it, never resend it as is.
    if (String(b.Fault.faultcode).endsWith('Client')) throw new PartnerRejectedError(`Sari Retail fault: ${b.Fault.faultstring}`, r.status, b.Fault);
    throw new PartnerTransientError(`Sari Retail fault: ${b.Fault.faultstring}`, r.status);
  }
  if (r.status >= 500) throw new PartnerTransientError(`Sari Retail: HTTP ${r.status} ${r.text.slice(0, 200)}`, r.status);
  const res = b.SubmitShipNoticeResponse;
  if (!res || String(res.Accepted) !== 'true') throw new PartnerTransientError('Sari Retail: ship notice not accepted');
  return { noticeId: String(res.NoticeId) };
}
