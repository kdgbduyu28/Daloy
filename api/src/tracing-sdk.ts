import { context, diag, DiagLogLevel, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace';

export interface TracingOptions {
  /** Share of new traces to keep, 0–1. Messages follow the decision made for the request that caused them. */
  sampleRatio: number;
  commit: string;
  log?: (msg: string) => void;
  /** Tests collect spans in memory instead of sending them. */
  processor?: SpanProcessor;
}

/**
 * Register the OpenTelemetry SDK behind tracing.ts. main.ts imports this file only when tracing is
 * on. The exporter reads the standard OTEL_EXPORTER_OTLP_* variables (endpoint, headers).
 */
export function startTracing(o: TracingOptions): { stop(): Promise<void> } {
  const log = o.log ?? (() => undefined);
  // An unreachable collector is worth a log line, never a failed request.
  const warn = (msg: string) => log(`tracing: ${msg.slice(0, 500)}`);
  const quiet = () => undefined;
  diag.setLogger({ error: warn, warn, info: quiet, debug: quiet, verbose: quiet }, { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true });

  const provider = new TracerProvider({
    resource: defaultResource().merge(resourceFromAttributes({ 'service.name': 'daloy-api', 'service.version': o.commit })),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(o.sampleRatio) }),
    spanProcessors: [o.processor ?? new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);

  return {
    /** Send what is still buffered, then go back to doing nothing. */
    async stop() {
      await provider.shutdown().catch((err: unknown) => warn(`last spans were not sent (${err instanceof Error ? err.name : 'unknown'})`));
      trace.disable();
      context.disable();
      propagation.disable();
      diag.disable();
    },
  };
}
