import type { Envelope } from './envelope.js';

/** `exchange: ''` is the default exchange: the message goes straight to the queue named by routingKey. */
export interface PublishTarget {
  exchange: string;
  routingKey: string;
}

export interface RawMessage {
  body: Buffer;
  headers: Record<string, unknown>;
  ack(): void;
}

/**
 * The only broker surface the rest of Daloy uses. RabbitMQ implements it today;
 * an Azure Service Bus adapter could implement it later (spec §4.3).
 */
export interface Broker {
  /** Resolves only after the broker confirms the message. */
  publish(target: PublishTarget, env: Envelope, headers?: Record<string, string>): Promise<void>;
  /** Publish a body that is not an envelope (used only to park unparseable messages). */
  publishRaw(target: PublishTarget, body: Buffer, headers?: Record<string, string>): Promise<void>;
  /** Returns a function that stops the consumer. */
  consume(
    queue: string,
    onMessage: (raw: RawMessage) => Promise<void>,
    opts?: { prefetch?: number },
  ): Promise<() => Promise<void>>;
  close(): Promise<void>;
}
