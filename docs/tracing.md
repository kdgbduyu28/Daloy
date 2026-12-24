# Tracing

Daloy can send [OpenTelemetry](https://opentelemetry.io) traces that follow one order across its
asynchronous steps. It is off by default; with it off, no SDK is loaded and messages carry no extra
headers.

## Turn it on

| Variable | Default | |
|---|---|---|
| `TRACING_ENABLED` | `false` | `true` turns tracing on |
| `TRACING_SAMPLE_RATIO` | `1` | Share of new traces to keep, 0–1 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | An OTLP/HTTP collector; `/v1/traces` is added |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | `key=value` pairs, e.g. a hosted collector's token. A secret: set it like one |

Any OTLP/HTTP backend works. If it cannot be reached, Daloy logs a warning and carries on.

## What a trace looks like

```
POST /v1/orders                      the brand's request
└─ send workflow.advance             the relay publishes the outbox row
   └─ process workflow.advance       the orchestrator picks the next step
      └─ send wms.submit
         └─ process wms.submit       the worker (outcome: consumed, retried, parked, skipped_duplicate)
            └─ wms POST /orders      the partner call
```

- `enqueue` stores the current span's `traceparent` in the outbox row's headers, in the same
  transaction as the message. The relay continues from it and puts its own in the RabbitMQ headers.
- A retry carries the failed attempt's `traceparent`, so all attempts are in one trace.
- Partners do not send trace headers back, so each webhook from one ("packed", "shipped") starts a
  new trace, and so do scheduled timeouts, polls and a dead letter's replay. Trace headers from
  outside callers are ignored, and none are sent to partners.
- Brand webhook deliveries, health checks, `/docs` and the simulators are not traced.

## Finding an order

Every message and partner call has `daloy.correlation_id`. From the order's first message on, it is
the **order id**: the same id in `message_events`, the dashboard's order page and the logs. Searching
for it finds all of an order's traces. The first HTTP request has its own correlation id (the
`x-correlation-id` response header). Log lines written inside a trace also have `traceId`.

## What is never recorded

Spans hold ids, message types, route patterns, partner names, status codes and error class names.
They never hold payloads, names, addresses, delivery notes, SKUs, order references, URLs, credentials or error
messages (which can quote a partner's answer). Tests check this; keep it so when adding attributes.
