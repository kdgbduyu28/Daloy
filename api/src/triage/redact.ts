/**
 * A partner's error text can quote anything: a customer's address, a key, or text written to steer
 * a model. So nothing is searched for and removed; instead only the words below are kept, and
 * everything else becomes "…". A name or a number that is not listed cannot get through.
 * Verbs that could read as an instruction ("replay", "cancel", "ignore") are left out on purpose.
 */
const WORDS = new Set(
  `access account address already answer authentication authorization bad bearer body canonical characters city client closed code
  conflict connect connection country credentials currency customer data date denied does duplicate empty enabled envelope error
  exceeded exceeds exist exists expected expired expires failed fault fetch field fields fit found fulfilled fulfillment gateway
  header http id inbound insufficient integer internal invalid inventory item json key label length limit line lineno lines locked
  long malformed mapping match message method missing must name network no not notice number object order ordered page param parameter
  parcel partner path pattern payload permission phone picked ponumber positive postal product properties property province purchase
  qty quantity qtyshipped rate rates read refresh refused rejected request requests required reset run saved schema scope secret
  server service shape ship shipment shipped shipping shipto shop short sign signature size sku skus soap soapaction state status
  stock store street string supported temporarily tenant throttled time timeout timestamp token tokens too tracking type unauthorized
  unavailable undefined unknown unparseable unreadable unsupported up user valid validation value version warehouse webhook weight
  xml zip`.split(/\s+/),
);

const MAX_WORDS = 40;

/** The known technical words of an error, in order, with "…" where something was left out. */
export function errorWords(error: string): string {
  const out: string[] = [];
  const parts = error
    .slice(0, 1000)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const p of parts) {
    // The only numbers kept are HTTP statuses.
    const keep = WORDS.has(p) || (out.at(-1) === 'http' && /^[1-5]\d\d$/.test(p));
    if (keep) out.push(p);
    else if (out.at(-1) !== '…') out.push('…');
    if (out.length >= MAX_WORDS) break;
  }
  return out.join(' ');
}
