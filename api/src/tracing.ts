import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Span } from '@opentelemetry/api';
import { currentContext } from './context.js';
import type { Envelope } from './messaging/envelope.js';
import { partnerOf } from './messaging/partner.js';
import type { PublishTarget } from './messaging/broker.js';

/**
 * Spans for one order's journey: HTTP request → outbox → relay → consumer → partner call. This file
 * uses only the OpenTelemetry API, which does nothing until tracing-sdk.ts registers an SDK, so
 * with tracing off these calls cost next to nothing and add no message headers.
 *
 * Attributes are ids, message types, route patterns, status codes and error class names. Never put
 * payloads, URLs, header values or error messages in them: those can hold customers' details.
 */
const tracer = () => trace.getTracer('daloy');

/** The current span as W3C trace headers, to travel with a message. Empty when tracing is off. */
export function traceHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);
  return headers;
}

/** Mark a span failed with the error's class only: messages quote partner answers. */
export function failSpan(span: Span, err: unknown): void {
  span.setAttribute('error.type', err instanceof Error ? err.name : 'unknown');
  span.setStatus({ code: SpanStatusCode.ERROR });
}

interface SpanInput {
  kind: SpanKind;
  attributes: Attributes;
  /** Message headers to continue the trace from. Omitted: the current span is the parent. */
  from?: Record<string, unknown>;
}

async function inSpan<T>(name: string, o: SpanInput, fn: (span: Span) => Promise<T>): Promise<T> {
  const parent = o.from ? propagation.extract(ROOT_CONTEXT, o.from) : context.active();
  return tracer().startActiveSpan(name, { kind: o.kind, attributes: o.attributes }, parent, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      failSpan(span, err);
      throw err;
    } finally {
      span.end();
    }
  });
}

const messageAttributes = (env: Envelope): Attributes => {
  const partner = partnerOf(env);
  return {
    'messaging.system': 'rabbitmq',
    'messaging.message.id': env.messageId,
    'daloy.message_type': env.type,
    'daloy.correlation_id': env.correlationId,
    'daloy.attempt': env.attempt,
    ...(env.tenantId ? { 'daloy.tenant_id': env.tenantId } : {}),
    ...(env.replayOf ? { 'daloy.replay_of': env.replayOf } : {}),
    ...(partner ? { 'daloy.partner': partner } : {}),
  };
};

/** The relay publishing one outbox row, as a child of whatever queued it. */
export function publishSpan<T>(target: PublishTarget, env: Envelope, stored: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  // The default exchange routes by queue name.
  const attributes = { ...messageAttributes(env), 'messaging.operation.type': 'send', 'messaging.destination.name': target.exchange || target.routingKey };
  return inSpan(`send ${env.type}`, { kind: SpanKind.PRODUCER, attributes, from: stored }, fn);
}

/** A consumer handling one delivery, as a child of the publish that sent it. */
export function consumeSpan<T>(queue: string, env: Envelope, headers: Record<string, unknown>, fn: (span: Span) => Promise<T>): Promise<T> {
  const attributes = { ...messageAttributes(env), 'messaging.operation.type': 'process', 'messaging.destination.name': queue };
  return inSpan(`process ${env.type}`, { kind: SpanKind.CONSUMER, attributes, from: headers }, fn);
}

/** One call to a partner. `operation` must be a fixed name or path pattern, without ids. */
export function partnerSpan<T>(partner: string, operation: string, method: string, fn: (span: Span) => Promise<T>): Promise<T> {
  const correlationId = currentContext()?.correlationId;
  const attributes = { 'daloy.partner': partner, 'daloy.operation': operation, 'http.request.method': method, ...(correlationId ? { 'daloy.correlation_id': correlationId } : {}) };
  return inSpan(`${partner} ${operation}`, { kind: SpanKind.CLIENT, attributes }, fn);
}

/** Not part of any order's journey: health checks, API docs, the simulated partners and their controls. */
const UNTRACED = /^\/(health|docs|sim|api\/sim)(\/|$)/;

/**
 * Start the span of an HTTP request, named by its route pattern. A caller's own trace headers are
 * ignored: strangers must not choose what gets sampled.
 */
export function startRequestSpan(method: string, route: string | undefined, correlationId: string): Span | null {
  if (!route || UNTRACED.test(route)) return null;
  return tracer().startSpan(
    `${method} ${route}`,
    { kind: SpanKind.SERVER, attributes: { 'http.request.method': method, 'http.route': route, 'daloy.correlation_id': correlationId } },
    ROOT_CONTEXT,
  );
}

export function endRequestSpan(span: Span, status: number): void {
  span.setAttribute('http.response.status_code', status);
  if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
}

/** Run fn with span as the current one. */
export function withSpan<T>(span: Span | null, fn: () => T): T {
  return span ? context.with(trace.setSpan(context.active(), span), fn) : fn();
}

/** The current trace's id, for log lines. */
export const currentTraceId = (): string | undefined => trace.getActiveSpan()?.spanContext().traceId;
