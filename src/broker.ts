import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { InvalidEvent, parse, type Delivery, type Event } from "./handler.ts";

export const QUEUE = "notification.events";
export const RETRY = "notification.events.retry";
export const DEAD = "notification.events.dead";
export const DELIVERY_CHANNELS = ["email", "sms", "push"] as const;

const TYPES = ["approval.assigned", "approval.decided"];
const ATTEMPTS = 10;

export interface Options {
  url: string;
  retryMs: number;
  handle: (event: Event, deliver: (delivery: Delivery) => Promise<void>) => Promise<void>;
  /** The connection is gone for good: the process should end and be started again. */
  onLost?: () => void;
  log?: (message: string) => void;
}

/** Reads events from its own queue; a failure waits in the retry queue and, after ten tries, in the dead letters. */
export class Broker {
  private readonly options: Options;
  private connection: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;

  constructor(options: Options) {
    this.options = options;
  }

  get connected(): boolean {
    return this.channel !== null;
  }

  async start(): Promise<void> {
    const connection = await amqp.connect(this.options.url, { timeout: 5000 });
    this.connection = connection;
    connection.on("error", () => {});
    connection.on("close", () => this.lost());

    const channel = await connection.createConfirmChannel();
    channel.on("error", (error: Error) => this.options.log?.(`Broker channel: ${error.message}`));
    channel.on("close", () => this.lost());

    // As core-api declares it; the broker refuses one of us otherwise.
    await channel.assertExchange("events", "topic", {
      durable: true,
      alternateExchange: "events.unrouted",
    });
    await channel.assertQueue(QUEUE, { durable: true });
    for (const type of TYPES) await channel.bindQueue(QUEUE, "events", type);
    await channel.assertQueue(RETRY, {
      durable: true,
      messageTtl: this.options.retryMs,
      deadLetterExchange: "",
      deadLetterRoutingKey: QUEUE,
    });
    await channel.assertQueue(DEAD, { durable: true });

    // Declared here so nothing is lost before the consumer exists.
    await channel.assertExchange("deliveries", "direct", { durable: true });
    for (const name of DELIVERY_CHANNELS) {
      await channel.assertQueue(`deliveries.${name}`, { durable: true });
      await channel.bindQueue(`deliveries.${name}`, "deliveries", name);
    }

    await channel.prefetch(10);
    this.channel = channel;
    await channel.consume(QUEUE, (message) => {
      // Null means the broker cancelled us, such as when the queue is deleted.
      if (message === null) return this.lost();
      void this.receive(channel, message);
    });
  }

  async stop(): Promise<void> {
    const connection = this.connection;
    this.connection = this.channel = null;
    await connection?.close().catch(() => {});
  }

  private lost(): void {
    if (this.connection === null) return;
    void this.stop();
    this.options.onLost?.();
  }

  private async receive(channel: ConfirmChannel, message: ConsumeMessage): Promise<void> {
    let tenant = "unknown";
    try {
      try {
        const event = parse(message.content);
        tenant = event.tenant_id;
        await this.options.handle(event, (delivery) =>
          this.publish(
            channel,
            "deliveries",
            delivery.channel,
            Buffer.from(JSON.stringify(delivery)),
            {
              messageId: delivery.notification_id,
            },
          ),
        );
      } catch (error) {
        const attempts = Number(message.properties.headers?.["x-attempts"] ?? 0) + 1;
        const queue = error instanceof InvalidEvent || attempts >= ATTEMPTS ? DEAD : RETRY;
        // The id and the reason only: the body can name people.
        this.options.log?.(
          `Event ${String(message.properties.messageId)} of company ${tenant} failed ` +
            `(attempt ${attempts}, to ${queue}): ` +
            (error instanceof Error ? error.message : String(error)),
        );
        await this.publish(channel, "", queue, message.content, {
          messageId: message.properties.messageId as string | undefined,
          headers: { "x-attempts": attempts },
        });
      }
      channel.ack(message);
    } catch (error) {
      // Could not even put it aside: the broker keeps it, if the channel still lives.
      this.options.log?.(`Event left on the queue: ${(error as Error).message}`);
      try {
        channel.nack(message, false, true);
      } catch {
        // Closed: unacknowledged messages return to the queue by themselves.
      }
    }
  }

  private publish(
    channel: ConfirmChannel,
    exchange: string,
    key: string,
    content: Buffer,
    options: amqp.Options.Publish,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The broker did not confirm.")), 5000);
      channel.publish(
        exchange,
        key,
        content,
        { persistent: true, contentType: "application/json", ...options },
        (error) => {
          clearTimeout(timer);
          error ? reject(new Error("The broker refused a message.")) : resolve();
        },
      );
    });
  }
}
