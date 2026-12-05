import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
export const SARI_NS = 'urn:sari:b2b:v1';

export function esc(s: string | number): string {
  return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

/** One element per key; arrays repeat the element; objects nest. Keys are prefixed with sari:. */
export function sariXml(obj: Record<string, unknown>, indent = ''): string {
  return Object.entries(obj)
    .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x] as const) : [[k, v] as const]))
    .map(([k, v]) =>
      v !== null && typeof v === 'object'
        ? `${indent}<sari:${k}>\n${sariXml(v as Record<string, unknown>, indent + '  ')}\n${indent}</sari:${k}>`
        : `${indent}<sari:${k}>${esc(v as string | number)}</sari:${k}>`,
    )
    .join('\n');
}

export function soapEnvelope(bodyXml: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:sari="${SARI_NS}">
  <soap:Body>
${bodyXml}
  </soap:Body>
</soap:Envelope>`;
}

export function soapFault(code: 'soap:Client' | 'soap:Server', message: string): string {
  return soapEnvelope(`    <soap:Fault>
      <faultcode>${code}</faultcode>
      <faultstring>${esc(message)}</faultstring>
    </soap:Fault>`);
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  processEntities: false,
  trimValues: true,
  isArray: (name) => name === 'Line',
});

/** Parse a SOAP document; null when it is not well-formed XML. */
export class DtdNotAllowedError extends Error {
  constructor() {
    super('DTDs are not allowed');
  }
}

export function parseSoap(xml: string): Record<string, unknown> | null {
  if (!xml.trim() || XMLValidator.validate(xml) !== true) return null;
  // SOAP forbids DTDs; refusing them also rules out entity-expansion attacks.
  if (/<!DOCTYPE/i.test(xml)) throw new DtdNotAllowedError();
  const doc = parser.parse(xml) as { Envelope?: { Body?: Record<string, unknown> } };
  return doc.Envelope?.Body ?? null;
}
