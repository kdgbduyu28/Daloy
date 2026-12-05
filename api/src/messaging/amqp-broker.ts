import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import type { Broker, PublishTarget, RawMessage } from './broker.js';
import type { Envelope } from './envelope.js';

interface Subscription {
  queue: string;
  onMessage: (raw: RawMessage) => Promise<void>;
  prefetch: number;
  channel: Channel | null;
  tag: string | null;
  stopped: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * RabbitMQ adapter: one connection, one confirm channel for publishing,
 * one channel per consumer. Reconnects on its own after a drop (backoff 1 s
 * doubling to 30 s), re-runs onReconnect (topology), and resumes consumers.
 * Publishes made while disconnected wait for the reconnect.
 */
export class AmqpBroker implements Broker {
  private conn!: ChannelModel;
  private pub!: ConfirmChannel;
  private ready!: Promise<void>;
  private closing = false;
  /** True while reconnect() runs onReconnect: setup() must not wait for `ready` then, or it deadlocks. */
  private reconnecting = false;
  private readonly subs = new Set<Subscription>();

  private constructor(
    private readonly url: string,
    private readonly opts: { onReconnect?: () => Promise<void>; log?: (msg: string, err?: unknown) => void },
  ) {}

  static async connect(
    url: string,
    opts: { onReconnect?: () => Promise<void>; log?: (msg: string, err?: unknown) => void } = {},
  ): Promise<AmqpBroker> {
    const b = new AmqpBroker(url, opts);
    b.ready = b.open();
    await b.ready;
    return b;
  }

  private async open(): Promise<void> {
    this.conn = await amqp.connect(this.url);
    this.conn.on('error', (err) => this.log('amqp connection error', err));
    this.conn.on('close', () => {
      if (this.closing) return;
      this.log('amqp connection lost; reconnecting');
      this.ready = this.reconnect();
      this.ready.catch(() => undefined);
    });
    this.pub = await this.conn.createConfirmChannel();
    this.pub.on('error', (err) => this.log('amqp publish channel error', err));
  }

  private async reconnect(): Promise<void> {
    let delay = 1000;
    for (;;) {
      if (this.closing) return;
      try {
        await this.open();
        this.reconnecting = true;
        try {
          if (this.opts.onReconnect) await this.opts.onReconnect();
        } finally {
          this.reconnecting = false;
        }
        for (const s of this.subs) if (!s.stopped) await this.subscribe(s);
        this.log('amqp reconnected');
        return;
      } catch (err) {
        this.log(`amqp reconnect failed; retrying in ${delay} ms`, err);
        await sleep(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private log(msg: string, err?: unknown): void {
    if (this.opts.log) this.opts.log(msg, err);
    else if (!process.env.VITEST) console.warn(msg, err ?? '');
  }

  /** Run admin work (topology) on a short-lived channel. */
  async setup(fn: (ch: Channel) => Promise<void>): Promise<void> {
    if (!this.reconnecting) await this.ready;
    const ch = await this.conn.createChannel();
    try {
      await fn(ch);
    } finally {
      await ch.close().catch(() => undefined);
    }
  }

  publish(target: PublishTarget, env: Envelope, headers: Record<string, string> = {}): Promise<void> {
    return this.send(target, Buffer.from(JSON.stringify(env)), headers, {
      messageId: env.messageId,
      correlationId: env.correlationId,
      type: env.type,
    });
  }

  publishRaw(target: PublishTarget, body: Buffer, headers: Record<string, string> = {}): Promise<void> {
    return this.send(target, body, headers, {});
  }

  private async send(
    target: PublishTarget,
    body: Buffer,
    headers: Record<string, string>,
    props: { messageId?: string; correlationId?: string; type?: string },
  ): Promise<void> {
    await this.ready;
    await new Promise<void>((resolve, reject) => {
      this.pub.publish(
        target.exchange,
        target.routingKey,
        body,
        { ...props, headers, persistent: true, contentType: 'application/json' },
        (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()),
      );
    });
  }

  async consume(
    queue: string,
    onMessage: (raw: RawMessage) => Promise<void>,
    opts: { prefetch?: number } = {},
  ): Promise<() => Promise<void>> {
    const sub: Subscription = { queue, onMessage, prefetch: opts.prefetch ?? 10, channel: null, tag: null, stopped: false };
    this.subs.add(sub);
    await this.ready;
    await this.subscribe(sub);
    return async () => {
      sub.stopped = true;
      this.subs.delete(sub);
      if (sub.channel && sub.tag) await sub.channel.cancel(sub.tag).catch(() => undefined);
      await sub.channel?.close().catch(() => undefined);
    };
  }

  private async subscribe(sub: Subscription): Promise<void> {
    const ch = await this.conn.createChannel();
    ch.on('error', (err) => this.log(`amqp consumer channel error (${sub.queue})`, err));
    await ch.prefetch(sub.prefetch);
    sub.channel = ch;
    const { consumerTag } = await ch.consume(sub.queue, (msg) => {
      if (msg) void this.deliver(ch, sub, msg);
    });
    sub.tag = consumerTag;
  }

  private async deliver(ch: Channel, sub: Subscription, msg: ConsumeMessage): Promise<void> {
    let settled = false;
    const raw: RawMessage = {
      body: msg.content,
      headers: (msg.properties.headers ?? {}) as Record<string, unknown>,
      ack: () => {
        if (settled) return;
        settled = true;
        ch.ack(msg);
      },
    };
    try {
      await sub.onMessage(raw);
    } catch (err) {
      // The handler could not even reroute the message (e.g. the retry publish failed).
      // Put it back after a pause rather than lose it or spin on it.
      this.log(`consumer for ${sub.queue} failed; requeueing`, err);
      if (!settled) {
        settled = true;
        await sleep(1000);
        try {
          ch.nack(msg, false, true);
        } catch {
          /* channel already closed: the broker redelivers unacked messages anyway */
        }
      }
    }
  }

  /** Test hook: drop the connection as a network failure would. */
  async __dropConnection(): Promise<void> {
    await this.conn.close();
    await sleep(50);
    await this.ready;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const s of this.subs) {
      s.stopped = true;
      await s.channel?.close().catch(() => undefined);
    }
    this.subs.clear();
    await this.conn.close().catch(() => undefined);
  }
}
