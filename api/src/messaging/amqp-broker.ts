import { randomUUID } from 'node:crypto';
import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage, type Message } from 'amqplib';
import type { Broker, PublishTarget, RawMessage } from './broker.js';
import type { Envelope } from './envelope.js';
import { BrokerUnavailableError, UnroutableError } from './errors.js';

interface Subscription {
  queue: string;
  onMessage: (raw: RawMessage) => Promise<void>;
  prefetch: number;
  channel: Channel | null;
  tag: string | null;
  stopped: boolean;
}

export interface AmqpBrokerOptions {
  onReconnect?: () => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
  /** How long a publish waits for a lost connection to come back. Default 10 s. */
  publishTimeoutMs?: number;
}

const PUB_ID = 'x-daloy-pub-id';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * RabbitMQ adapter: one connection, one confirm channel for publishing,
 * one channel per consumer.
 *
 * - Every publish is `mandatory`: if no queue would receive it, the broker
 *   returns it and the publish rejects with UnroutableError instead of the
 *   message vanishing.
 * - A dropped connection reconnects with backoff (1 s doubling to 30 s),
 *   re-runs onReconnect (topology) and resumes consumers. A channel the
 *   broker closes on its own (a 404, an ack timeout) is reopened.
 * - A publish made while disconnected waits up to publishTimeoutMs, then
 *   rejects with BrokerUnavailableError, so callers never hold a database
 *   transaction open for the whole outage.
 */
export class AmqpBroker implements Broker {
  private conn: ChannelModel | null = null;
  private pub: ConfirmChannel | null = null;
  private pubOpening: Promise<ConfirmChannel> | null = null;
  private ready!: Promise<void>;
  private closing = false;
  /** True while reconnect() runs onReconnect: setup() must not wait for `ready` then, or it deadlocks. */
  private reconnecting = false;
  private readonly subs = new Set<Subscription>();
  private readonly returned = new Set<string>();
  private readonly live = new Set<ChannelModel>();

  private constructor(
    private readonly url: string,
    private readonly opts: AmqpBrokerOptions,
  ) {}

  static async connect(url: string, opts: AmqpBrokerOptions = {}): Promise<AmqpBroker> {
    const b = new AmqpBroker(url, opts);
    b.ready = b.open();
    await b.ready;
    return b;
  }

  private async open(): Promise<void> {
    const conn = await amqp.connect(this.url);
    this.live.add(conn);
    conn.on('error', (err) => this.log('amqp connection error', err));
    conn.on('close', () => {
      this.live.delete(conn);
      // Ignore closes of connections we already replaced (or are shutting down).
      if (this.closing || conn !== this.conn) return;
      this.conn = null;
      this.pub = null;
      this.log('amqp connection lost; reconnecting');
      this.ready = this.reconnect();
      this.ready.catch(() => undefined);
    });
    this.conn = conn;
    this.pub = null;
    await this.publishChannel();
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
        // Close the half-set-up connection so retries never pile up connections.
        const stale = this.conn;
        this.conn = null;
        this.pub = null;
        if (stale) await stale.close().catch(() => undefined);
        await sleep(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private log(msg: string, err?: unknown): void {
    if (this.opts.log) this.opts.log(msg, err);
    else if (!process.env.VITEST) console.warn(msg, err ?? '');
  }

  /** Wait for the connection, but no longer than the publish timeout. */
  private async whenReady(): Promise<ChannelModel> {
    if (!this.reconnecting) {
      const ms = this.opts.publishTimeoutMs ?? 10_000;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BrokerUnavailableError(`broker unavailable for ${ms} ms`)), ms);
      });
      try {
        await Promise.race([this.ready, timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!this.conn) throw new BrokerUnavailableError('broker unavailable');
    return this.conn;
  }

  /** The confirm channel, reopened if the broker closed it (e.g. after a 404 on a missing exchange). */
  private async publishChannel(): Promise<ConfirmChannel> {
    if (this.pub) return this.pub;
    this.pubOpening ??= (async () => {
      const conn = this.conn;
      if (!conn) throw new BrokerUnavailableError('broker unavailable');
      const ch = await conn.createConfirmChannel();
      ch.on('error', (err) => this.log('amqp publish channel error', err));
      ch.on('close', () => {
        if (this.pub === ch) this.pub = null;
      });
      ch.on('return', (msg: Message) => {
        const id = msg.properties.headers?.[PUB_ID];
        if (typeof id === 'string') this.returned.add(id);
      });
      this.pub = ch;
      return ch;
    })().finally(() => {
      this.pubOpening = null;
    });
    return this.pubOpening;
  }

  /** Run admin work (topology) on a short-lived channel. */
  async setup(fn: (ch: Channel) => Promise<void>): Promise<void> {
    const conn = await this.whenReady();
    const ch = await conn.createChannel();
    ch.on('error', (err) => this.log('amqp setup channel error', err));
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
    await this.whenReady();
    const ch = await this.publishChannel();
    const pubId = randomUUID();
    try {
      await new Promise<void>((resolve, reject) => {
        try {
          ch.publish(
            target.exchange,
            target.routingKey,
            body,
            {
              ...props,
              headers: { ...headers, [PUB_ID]: pubId },
              persistent: true,
              mandatory: true,
              contentType: 'application/json',
            },
            (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()),
          );
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      // RabbitMQ sends basic.return before the confirm, so the flag is set by now.
      if (this.returned.has(pubId)) {
        throw new UnroutableError(`no queue receives ${target.exchange || '(default)'} / ${target.routingKey}`);
      }
    } finally {
      this.returned.delete(pubId);
    }
  }

  async consume(
    queue: string,
    onMessage: (raw: RawMessage) => Promise<void>,
    opts: { prefetch?: number } = {},
  ): Promise<() => Promise<void>> {
    const sub: Subscription = { queue, onMessage, prefetch: opts.prefetch ?? 10, channel: null, tag: null, stopped: false };
    this.subs.add(sub);
    await this.whenReady();
    await this.subscribe(sub);
    return async () => {
      sub.stopped = true;
      this.subs.delete(sub);
      if (sub.channel && sub.tag) await sub.channel.cancel(sub.tag).catch(() => undefined);
      await sub.channel?.close().catch(() => undefined);
    };
  }

  private async subscribe(sub: Subscription): Promise<void> {
    const conn = this.conn;
    if (!conn) throw new BrokerUnavailableError('broker unavailable');
    const ch = await conn.createChannel();
    ch.on('error', (err) => this.log(`amqp consumer channel error (${sub.queue})`, err));
    ch.on('close', () => {
      // A channel closed on its own while the connection is still up: reopen it.
      // (If the whole connection went, reconnect() resubscribes everyone.)
      if (sub.stopped || this.closing || sub.channel !== ch || this.conn !== conn) return;
      sub.channel = null;
      void (async () => {
        for (let delay = 500; !sub.stopped && !this.closing && this.conn === conn; delay = Math.min(delay * 2, 30_000)) {
          try {
            await this.subscribe(sub);
            return;
          } catch (err) {
            this.log(`resubscribe to ${sub.queue} failed; retrying`, err);
            await sleep(delay);
          }
        }
      })();
    });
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
      // The handler could not even reroute the message (e.g. the broker went away mid-way).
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
    await this.conn?.close();
    await sleep(50);
    await this.ready;
  }

  /** Test hook: close every consumer channel, as a broker-side channel error would. */
  async __closeConsumerChannels(): Promise<void> {
    for (const s of this.subs) await s.channel?.close().catch(() => undefined);
  }

  /** Test hook: behave as if the connection were down and not coming back. */
  __simulateOutage(): void {
    this.ready = new Promise<void>(() => undefined);
  }

  /** Test hook: connections opened and not yet closed. */
  __liveConnections(): number {
    return this.live.size;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const s of this.subs) {
      s.stopped = true;
      await s.channel?.close().catch(() => undefined);
    }
    this.subs.clear();
    for (const c of [...this.live]) await c.close().catch(() => undefined);
  }
}
