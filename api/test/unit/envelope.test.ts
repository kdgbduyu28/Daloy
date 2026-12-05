import { runWithContext } from '../../src/context.js';
import { newEnvelope, parseEnvelope } from '../../src/messaging/envelope.js';
import { PermanentError, UnparseableMessageError } from '../../src/messaging/errors.js';

test('newEnvelope inherits correlation id from context', () => {
  runWithContext({ correlationId: 'c-1' }, () => {
    expect(newEnvelope('x', {}).correlationId).toBe('c-1');
  });
});

test('newEnvelope starts at attempt 1 with no failures and a fresh id', () => {
  const a = newEnvelope('order.received', { n: 1 }, { tenantId: 't-1' });
  const b = newEnvelope('order.received', { n: 1 });
  expect(a.attempt).toBe(1);
  expect(a.failures).toEqual([]);
  expect(a.tenantId).toBe('t-1');
  expect(b.tenantId).toBeNull();
  expect(a.messageId).not.toBe(b.messageId);
  expect(a.correlationId).toMatch(/^[0-9a-f-]{36}$/);
});

test('explicit correlation id and replayOf are kept', () => {
  const e = newEnvelope('x', {}, { correlationId: 'c-9', replayOf: 'm-1' });
  expect(e.correlationId).toBe('c-9');
  expect(e.replayOf).toBe('m-1');
});

test('parseEnvelope round-trips', () => {
  const e = newEnvelope('x', { a: [1, 2] });
  expect(parseEnvelope(Buffer.from(JSON.stringify(e)))).toEqual(e);
});

test('parseEnvelope rejects non-JSON and non-envelopes', () => {
  expect(() => parseEnvelope(Buffer.from('nope'))).toThrow(UnparseableMessageError);
  expect(() => parseEnvelope(Buffer.from('{"a":1}'))).toThrow(UnparseableMessageError);
  expect(() => parseEnvelope(Buffer.from('null'))).toThrow(UnparseableMessageError);
});

test('UnparseableMessageError is a PermanentError', () => {
  expect(new UnparseableMessageError('x')).toBeInstanceOf(PermanentError);
});

test('parseEnvelope rejects a non-uuid messageId or tenantId', () => {
  const good = newEnvelope('x', {});
  expect(() => parseEnvelope(Buffer.from(JSON.stringify({ ...good, messageId: 'abc' })))).toThrow(UnparseableMessageError);
  expect(() => parseEnvelope(Buffer.from(JSON.stringify({ ...good, tenantId: 'not-a-uuid' })))).toThrow(UnparseableMessageError);
  expect(parseEnvelope(Buffer.from(JSON.stringify({ ...good, tenantId: null }))).tenantId).toBeNull();
});
