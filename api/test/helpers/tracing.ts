import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { startTracing } from '../../src/tracing-sdk.js';

/** Tracing switched on, with the spans kept in memory. Stop it after each test: it is global. */
export function recordSpans(sampleRatio = 1) {
  const exporter = new InMemorySpanExporter();
  const sdk = startTracing({ sampleRatio, commit: 'test', processor: new SimpleSpanProcessor({ exporter }) });
  const spans = (): ReadableSpan[] => exporter.getFinishedSpans();
  return {
    spans,
    named: (name: string) => spans().filter((s) => s.name === name),
    /** Names from a span up to its root: child first. */
    path(span: ReadableSpan | undefined): string[] {
      const names: string[] = [];
      for (let s = span; s; s = spans().find((p) => p.spanContext().spanId === s!.parentSpanContext?.spanId)) names.push(s.name);
      return names;
    },
    stop: () => sdk.stop(),
  };
}
