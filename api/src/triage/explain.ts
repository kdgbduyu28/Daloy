import type { Cause } from './causes.js';
import type { Verdict } from './classify.js';
import type { Facts } from './facts.js';

export interface Step {
  text: string;
  /** A dashboard page that helps. */
  to?: string;
}
export interface Suggestion extends Verdict {
  summary: string;
  evidence: string[];
  steps: Step[];
}

const NAMES = { shopify: 'Shopify', palengke: 'Palengke Marketplace', retailer: 'Sari Retail', wms: 'the warehouse system', carrier: 'the courier' } as const;
export const partnerName = (f: Facts) => (f.partner ? NAMES[f.partner] : 'the partner');

const SUMMARIES: Record<Cause, (who: string) => string> = {
  auth_expired: (who) => `Daloy's credentials for ${who} were refused. They have probably expired or been changed.`,
  rate_limited: (who) => `Daloy sent requests faster than ${who} allows, and the retries ran into the limit too.`,
  partner_down: (who) => `The trouble is on the other side: ${who} was down, too slow, or answered with something unreadable.`,
  bad_mapping: () => 'A SKU or field does not match what the partner expects. A mapping is probably missing or wrong.',
  bad_address: () => 'The delivery address is incomplete or in a form that was refused.',
  duplicate: (who) => `It looks as if this was already done and ${who} refused to do it twice.`,
  order_state: (who) => `The order is no longer in a state where ${who} can do this, for example because it was cancelled.`,
  bad_message: () => 'The message is missing something or cannot be read, so sending it again as it is will not help.',
  setup_missing: () => 'A connection, brand or client code this message needs is not set up.',
  daloy_bug: () => 'Daloy probably sent or handled this wrongly. An engineer should look at it.',
  unknown: () => 'The rules do not recognise this failure.',
};

const CONNECTIONS = '/connections';
const STEPS: Record<Cause, Step[]> = {
  auth_expired: [
    { text: 'Ask an engineer to test the connection.', to: CONNECTIONS },
    { text: 'If the test fails too, get new credentials from the partner and save them there.', to: CONNECTIONS },
    { text: 'Replay once the test passes.' },
  ],
  rate_limited: [{ text: 'Wait a few minutes for the limit to pass.' }, { text: 'Replay once other calls to this partner are getting through.', to: CONNECTIONS }],
  partner_down: [
    { text: 'Check whether the partner answers again.', to: CONNECTIONS },
    { text: 'If it stays down, tell the partner. Nothing needs changing in the message.' },
    { text: 'Replay once it answers. Many can be replayed together from the list.', to: '/dead-letters' },
  ],
  bad_mapping: [
    { text: 'Compare the SKU in the message with the SKU mappings.', to: '/mappings' },
    { text: 'For orders coming in, check the connection’s field mapping or XSLT.', to: CONNECTIONS },
    { text: 'Fix the mapping. If the message itself holds the wrong value, an engineer can edit it before replaying.' },
  ],
  bad_address: [
    { text: 'Compare the address with what the customer gave: street, city and a 4-digit postal code.' },
    { text: 'Ask the brand for the right address, then have an engineer edit the message and replay it.' },
    { text: 'If a whole shop’s addresses fail, its field mapping may be filling the wrong field.', to: CONNECTIONS },
  ],
  duplicate: [
    { text: 'Check on the order’s timeline, and with the partner, that it was really done.' },
    { text: 'If it was, discard this message with that as the reason. Do not replay it.' },
  ],
  order_state: [
    { text: 'Look at the order’s timeline: was it cancelled or already shipped?' },
    { text: 'If the message is no longer needed, discard it with the reason.' },
    { text: 'If the order should go ahead, sort out its state with the partner before replaying.' },
  ],
  bad_message: [
    { text: 'Look at the message below for what is missing or cut off.' },
    { text: 'If it came from a partner, ask them to send it again, then discard this one.' },
    { text: 'If one value is wrong, an engineer can edit it and replay.' },
  ],
  setup_missing: [
    { text: 'Check that the connection exists and is enabled for this brand.', to: CONNECTIONS },
    { text: 'Check the brand’s warehouse client code with an engineer.' },
    { text: 'Replay once it is set up.' },
  ],
  daloy_bug: [
    { text: 'Give an engineer the dead letter’s number. Replaying will probably fail the same way.' },
    { text: 'Check whether the message lacks a field that others like it have, such as a delivery address.' },
  ],
  unknown: [
    { text: 'Read the error and the attempts, then check whether the partner is answering other calls.', to: CONNECTIONS },
    { text: 'Ask an engineer if it is not clear.' },
    { text: 'Record the real cause below, so it is recognised next time.' },
  ],
};

const times = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

function evidence(f: Facts): string[] {
  const who = partnerName(f);
  const out: string[] = [];
  if (f.status !== null) out.push(`The last answer from ${who} was HTTP ${f.status}.`);
  if (f.code) out.push(`Error code: ${f.code}.`);
  if (f.earlierStatuses.length) out.push(`Earlier attempts got HTTP ${f.earlierStatuses.join(', ')}.`);
  if (f.subject === 'dead_letter') {
    out.push(f.permanent ? 'Daloy did not retry it, because the same request would fail again.' : `It failed ${times(f.attempts, 'time')} before Daloy stopped trying.`);
  }
  if (f.recent?.attempts) out.push(`${f.recent.failures} of ${times(f.recent.attempts, 'call')} to ${who} failed in the last 30 minutes.`);
  if (f.answeredSince) out.push(`A call to ${who} has worked since.`);
  if (f.othersOpen) out.push(`${times(f.othersOpen, 'other dead letter')} for ${who} ${f.othersOpen === 1 ? 'is' : 'are'} open.`);
  return out;
}

/** What staff read: the verdict in words, what it rests on, and what to do. */
export function explain(verdict: Verdict, f: Facts): Suggestion {
  const summary = SUMMARIES[verdict.cause](partnerName(f));
  const steps = [...STEPS[verdict.cause]];
  const passing = verdict.cause === 'partner_down' || verdict.cause === 'rate_limited';
  if (passing && f.answeredSince && f.subject === 'dead_letter') steps.unshift({ text: 'The partner has answered since, so a replay is likely to work now.' });
  return { ...verdict, summary, evidence: evidence(f), steps };
}
